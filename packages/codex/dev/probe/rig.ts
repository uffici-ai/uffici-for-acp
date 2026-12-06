/**
 * The contract probe's rig (#3290): throwaway paths, the environment the adapter
 * is started with, a minimal ACP client over stdio, and a TOML writer.
 *
 * Node's built-in modules only. Nothing here reads a credential store, signs in or
 * sets a model-provider key: the adapter's environment is built from nothing, and
 * every path the rig makes sits under one folder in the invoking user's home (or
 * `$RUNNER_TEMP` in CI) — never under `/tmp`, `/private/tmp` or `/var`, which the
 * profile denies (#3386 a-M2), and never under the user's real `~/.codex`.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";

/** The variable patterns the probe refuses to start under: #3419's `FORBIDDEN_ENV_PATTERNS`. */
export const PROBE_FORBIDDEN_ENV: readonly string[] = [
	"*_API_KEY",
	"OPENAI_*",
	"CODEX_*",
	"ANTHROPIC_*",
];

function globMatches(pattern: string, name: string): boolean {
	const source = pattern
		.split("*")
		.map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
		.join(".*");
	return new RegExp(`^${source}$`).test(name);
}

/** The names in `env` that match `PROBE_FORBIDDEN_ENV`, sorted. */
export function forbiddenEnvNames(env: Readonly<Record<string, string | undefined>>): string[] {
	return Object.keys(env)
		.filter((name) => env[name] !== undefined)
		.filter((name) => PROBE_FORBIDDEN_ENV.some((pattern) => globMatches(pattern, name)))
		.sort();
}

/** A refusal the probe prints and exits on. */
export class ProbeRefusal extends Error {
	override name = "ProbeRefusal";
}

/** The folders no probe path may sit in, by their real path. */
export function forbiddenRoots(home = homedir()): string[] {
	const codex = join(home, ".codex");
	return [
		"/tmp",
		"/private/tmp",
		"/var",
		"/private/var",
		existsSync(codex) ? realpathSync(codex) : codex,
	];
}

/** Refuses a path under `/tmp`, `/var` or the invoking user's real `~/.codex`. */
export function checkProbePath(path: string, home = homedir()): void {
	const real = existsSync(path) ? realpathSync(path) : path;
	for (const forbidden of forbiddenRoots(home)) {
		if (real === forbidden || real.startsWith(`${forbidden}${sep}`)) {
			throw new ProbeRefusal(`refusing a probe path under ${forbidden}: ${path}`);
		}
	}
}

/** The three throwaway paths of one run, and the folder holding them. */
export interface ProbePaths {
	readonly root: string;
	/** The instance's `CODEX_HOME`. */
	readonly codexHome: string;
	/** The empty operating-system `HOME`. */
	readonly home: string;
	/** The folder the conversation's work folders sit in. */
	readonly work: string;
}

/** Makes a fresh root with its three paths under `base` (the user's home, or `$RUNNER_TEMP`). */
export function makeProbePaths(base: string, home = homedir()): ProbePaths {
	checkProbePath(base, home);
	const root = mkdtempSync(join(base, ".uffici-probe-"));
	checkProbePath(root, home);
	const paths = {
		root,
		codexHome: join(root, "codex-home"),
		home: join(root, "home"),
		work: join(root, "work"),
	};
	for (const dir of [paths.codexHome, paths.home, paths.work]) mkdirSync(dir);
	return paths;
}

/** Removes a root the rig made. */
export function removeProbePaths(paths: ProbePaths): void {
	rmSync(paths.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

// ---------------------------------------------------------------------------
// TOML: the small subset the instance configuration uses.

export type TomlValue = string | number | boolean | readonly string[] | TomlTable;
export interface TomlTable {
	readonly [key: string]: TomlValue;
}

function tomlKey(key: string): string {
	return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
}

function tomlScalar(value: Exclude<TomlValue, TomlTable>): string {
	if (typeof value === "string") return JSON.stringify(value);
	if (typeof value === "number" || typeof value === "boolean") return String(value);
	return `[${value.map((entry) => JSON.stringify(entry)).join(", ")}]`;
}

function isTable(value: TomlValue): value is TomlTable {
	return typeof value === "object" && !Array.isArray(value);
}

/** Writes `table` as TOML: scalars first, then each sub-table under its dotted header. */
export function toToml(table: TomlTable, path: readonly string[] = []): string {
	const lines: string[] = [];
	const entries = Object.entries(table);
	const scalars = entries.filter(([, value]) => !isTable(value));
	const tables = entries.filter(([, value]) => isTable(value));
	if (path.length > 0 && scalars.length > 0) lines.push(`[${path.map(tomlKey).join(".")}]`);
	for (const [key, value] of scalars) {
		lines.push(`${tomlKey(key)} = ${tomlScalar(value as Exclude<TomlValue, TomlTable>)}`);
	}
	let out = lines.length > 0 ? `${lines.join("\n")}\n` : "";
	for (const [key, value] of tables) {
		const sub = toToml(value as TomlTable, [...path, key]);
		if (sub !== "") out += `${out === "" ? "" : "\n"}${sub}`;
	}
	return out;
}

/** A deep merge of two tables; `undefined` in `patch` deletes the key. */
export function mergeTables(
	base: TomlTable,
	patch: Readonly<Record<string, TomlValue | undefined>>,
): TomlTable {
	const out: Record<string, TomlValue> = { ...base };
	for (const [key, value] of Object.entries(patch)) {
		if (value === undefined) {
			delete out[key];
			continue;
		}
		const current = out[key];
		out[key] =
			current !== undefined && isTable(current) && isTable(value)
				? mergeTables(current, value)
				: value;
	}
	return out;
}

/** Writes the home's `config.toml`. */
export function writeConfig(codexHome: string, table: TomlTable): void {
	writeFileSync(join(codexHome, "config.toml"), toToml(table));
}

// ---------------------------------------------------------------------------
// The ACP client.

export type Json = Record<string, unknown>;

/** A message from the agent, with the time it arrived. */
export interface Received {
	readonly at: number;
	readonly message: Json;
}

/** How the client answers a request the agent sends (a permission request, a question). */
export type AgentRequestHandler = (message: Json) => unknown | Promise<unknown>;

export class AcpError extends Error {
	override name = "AcpError";
	readonly method: string;
	readonly error: Json;
	constructor(method: string, error: Json) {
		super(`${method} failed: ${JSON.stringify(error)}`);
		this.method = method;
		this.error = error;
	}
}

/** The adapter's environment: exactly these names, nothing inherited. */
export function adapterEnv(
	paths: Pick<ProbePaths, "codexHome" | "home">,
	extra: Readonly<Record<string, string>> = {},
): Record<string, string> {
	return {
		CODEX_HOME: paths.codexHome,
		HOME: paths.home,
		PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
		NO_BROWSER: "1",
		...extra,
	};
}

export class AcpClient {
	readonly received: Received[] = [];
	readonly child: ChildProcess;
	stderr = "";
	onAgentRequest: AgentRequestHandler = () => ({ outcome: { outcome: "cancelled" } });
	readonly exited: Promise<number | null>;
	private readonly pending = new Map<number, (message: Json) => void>();
	private buffer = "";
	private next = 0;

	constructor(command: string, args: readonly string[], env: Record<string, string>) {
		this.child = spawn(command, args, { env, stdio: ["pipe", "pipe", "pipe"], detached: true });
		this.exited = new Promise((resolve) => this.child.once("exit", (code) => resolve(code)));
		this.child.stderr?.on("data", (chunk: Buffer) => {
			this.stderr += chunk.toString("utf8");
		});
		this.child.stdout?.on("data", (chunk: Buffer) => this.read(chunk));
		this.child.stdin?.on("error", () => undefined);
	}

	private read(chunk: Buffer): void {
		this.buffer += chunk.toString("utf8");
		for (let end = this.buffer.indexOf("\n"); end >= 0; end = this.buffer.indexOf("\n")) {
			const line = this.buffer.slice(0, end);
			this.buffer = this.buffer.slice(end + 1);
			let message: Json;
			try {
				message = JSON.parse(line) as Json;
			} catch {
				continue;
			}
			this.received.push({ at: Date.now(), message });
			const id = message.id as number | string | undefined;
			if (typeof message.method === "string") {
				if (id !== undefined) void this.answer(id, message);
				continue;
			}
			if (typeof id === "number") {
				this.pending.get(id)?.(message);
				this.pending.delete(id);
			}
		}
	}

	private async answer(id: number | string, message: Json): Promise<void> {
		let reply: Json;
		try {
			reply = { jsonrpc: "2.0", id, result: await this.onAgentRequest(message) };
		} catch (error) {
			reply = { jsonrpc: "2.0", id, error: { code: -32603, message: String(error) } };
		}
		this.write(reply);
	}

	write(message: Json): void {
		this.child.stdin?.write(`${JSON.stringify(message)}\n`);
	}

	/** Sends a request; resolves to its result, rejects with `AcpError` on an error answer. */
	call(method: string, params: unknown, timeoutMs = 120_000): Promise<Json> {
		this.next += 1;
		const id = this.next;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(
				() => reject(new Error(`${method} timed out after ${timeoutMs} ms`)),
				timeoutMs,
			);
			this.pending.set(id, (message) => {
				clearTimeout(timer);
				if (message.error !== undefined) reject(new AcpError(method, message.error as Json));
				else resolve((message.result ?? {}) as Json);
			});
			this.write({ jsonrpc: "2.0", id, method, params });
		});
	}

	notify(method: string, params: unknown): void {
		this.write({ jsonrpc: "2.0", method, params });
	}

	/** Every `session/update` of `sessionId` (or every session), in order. */
	updates(sessionId?: string): Json[] {
		return this.received
			.map((entry) => entry.message)
			.filter((message) => message.method === "session/update")
			.map((message) => message.params as Json)
			.filter((params) => sessionId === undefined || params.sessionId === sessionId)
			.map((params) => params.update as Json);
	}

	/** Every request the agent sent, by method. */
	agentRequests(method?: string): Json[] {
		return this.received
			.map((entry) => entry.message)
			.filter(
				(message) =>
					typeof message.method === "string" &&
					message.id !== undefined &&
					(method === undefined || message.method === method),
			);
	}

	/** The agent's message text of `sessionId` since update index `from`. */
	agentText(sessionId: string, from = 0): string {
		return this.updates(sessionId)
			.slice(from)
			.filter((update) => update.sessionUpdate === "agent_message_chunk")
			.map((update) => (update.content as { text?: string } | undefined)?.text ?? "")
			.join("");
	}

	/** Stops the adapter and everything in its process group. */
	async close(): Promise<void> {
		const pid = this.child.pid;
		if (pid !== undefined && this.child.exitCode === null) {
			this.child.stdin?.end();
			const quit = await Promise.race([
				this.exited.then(() => true),
				new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3000)),
			]);
			if (!quit) {
				try {
					process.kill(-pid, "SIGKILL");
				} catch {
					// already gone
				}
				await this.exited;
			}
		}
		try {
			if (pid !== undefined) process.kill(-pid, "SIGKILL");
		} catch {
			// the group is empty
		}
	}
}

/** Waits until `check` holds or `ms` pass; answers whether it held. */
export async function waitFor(check: () => boolean, ms: number): Promise<boolean> {
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		if (check()) return true;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	return check();
}

export function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}
