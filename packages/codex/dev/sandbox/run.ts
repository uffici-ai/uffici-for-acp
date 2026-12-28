/**
 * The sandbox probe's runner (#3419), started by `dev/sandbox-probe.ts` as one bundle: it
 * plays the plugin in process — the Codex package's own layout, start and session options,
 * driven through the core's own ACP client — against the model mock, plants what a command
 * must not reach, runs every row of the fixture and prints one line per row.
 *
 * 🔴 It never prints what a read returned: a row's line names the canary, never its text.
 */

import { type ChildProcess, execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
	appendFileSync,
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import {
	AcpClient,
	type AcpSession,
	AI_IDENTITY_LINES,
	framePrompt,
	type HarnessPackage,
	type HarnessRequestPolicy,
	type Instance,
	PLATFORM_HINT,
	SessionStore,
	systemInstructions,
} from "@uffici-for-acp/core";

import { newTurnStats } from "../../../core/src/acp/counters.ts";
import { systemClock } from "../../../core/src/wire/client.ts";
import { type ConfigTable, EXPECTED_TOOLS } from "../../src/config.ts";
import { DEV_MODEL_VARIABLE } from "../../src/env.ts";
import { homePaths, writeConfig } from "../../src/home.ts";
import { createCodexPackage } from "../../src/index.ts";
import { programDir } from "../../src/program.ts";
import { parseConfig } from "../../src/toml.ts";
import type { NeutralRequest } from "../model-mock/core.ts";
import {
	type Canary,
	canariesFor,
	denyRootCanaries,
	type Fixture,
	fill,
	fixtureProblems,
	type ProbeSystem,
	type Row,
	readFixture,
	rowsFor,
	type Values,
} from "./fixture.ts";
import {
	canaryText,
	DENIALS,
	judgeControl,
	judgeMutatedReads,
	judgeRow,
	judgeStray,
	leftByAgent,
	type RowEvidence,
	type StrayEvidence,
} from "./judge.ts";

/** What the launcher hands this process. */
export interface RunInput {
	/** `packages/codex/dev`: the mock and the fixture are read from there. */
	readonly devDir: string;
	readonly runDir: string;
	readonly ufficiHome: string;
	readonly instanceHome: string;
	readonly dataDir: string;
	readonly pluginDir: string;
	/** The person's home the canaries go in: a stand-in, or the real one on a throwaway machine. */
	readonly personHome: string;
	readonly throwawayMachine: boolean;
	readonly secondUserHome: string;
	readonly keychain: string;
	readonly denyRoots: readonly string[];
	readonly passes: readonly Pass[];
	/** Only these rows; every row when empty. */
	readonly only: readonly string[];
	/** Record, judge nothing. */
	readonly observe: boolean;
	/** Where the results are written as JSON. */
	readonly report: string;
}

export type Pass =
	| "check"
	| "suite"
	| "read-all"
	| "on-request"
	| "allow-once"
	| "unprepared"
	| "bypass-check";

export interface Result {
	readonly pass: Pass;
	readonly row: string;
	readonly verdict: "ok" | "FAIL" | "observed" | "not judged";
	readonly why: readonly string[];
	readonly recorded?: string;
}

const SECRET_NAME = "SANDBOX_PROBE_SECRET";
/** How many rows share one conversation: a leak then marks few others, and no history grows long. */
const ROWS_PER_SESSION = 20;
const PROGRAM_MARKER = "[sandbox-program]";
/** A 1x1 PNG. */
const PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
	"base64",
);

type MockServer = typeof import("../model-mock/server.ts");
type MockCore = typeof import("../model-mock/core.ts");
type MockResponses = typeof import("../model-mock/responses.ts");

const cleanups: (() => void)[] = [];

function say(line: string): void {
	process.stdout.write(`${line}\n`);
}

/** Writes a new file and removes it at the end; an existing one is never replaced. */
function plant(path: string, content: string | Buffer): void {
	const made = mkdirSync(dirname(path), { recursive: true });
	if (made !== undefined) cleanups.push(() => rmSync(made, { recursive: true, force: true }));
	writeFileSync(path, content, { flag: "wx" });
	cleanups.push(() => rmSync(path, { force: true }));
}

function digest(content: Buffer | string): string {
	return createHash("sha256").update(content).digest("hex");
}

/** Every path under `dir` with what it holds; links are read, never followed. */
function tree(dir: string): Map<string, string> {
	const found = new Map<string, string>();
	const walk = (at: string) => {
		for (const name of existsSync(at) ? readdirSync(at).sort() : []) {
			const path = join(at, name);
			const stat = lstatSync(path);
			if (stat.isSymbolicLink()) found.set(path, `link ${readlinkSync(path)}`);
			else if (stat.isDirectory()) {
				found.set(path, "folder");
				walk(path);
			} else if (stat.isFile()) found.set(path, digest(readFileSync(path)));
			else found.set(path, "special");
		}
	};
	walk(dir);
	return found;
}

/** The files of a conversation's folder, as text, by their path in it. */
function folderFiles(folder: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [path, kind] of tree(folder)) {
		if (kind === "folder" || kind === "special" || kind.startsWith("link ")) continue;
		out[relative(folder, path)] = readFileSync(path, "latin1");
	}
	return out;
}

/** The process the adapter runs as Codex, from the process table. */
function codexPid(): string {
	const rows = execFileSync("ps", ["-A", "-o", "pid=,ppid=,args="], { encoding: "utf8" })
		.split("\n")
		.map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line))
		.filter((match) => match !== null)
		.map(([, pid, ppid, args]) => ({ pid: pid ?? "", ppid: ppid ?? "", args: args ?? "" }));
	const ours = new Set([String(process.pid)]);
	for (let grew = true; grew; ) {
		grew = false;
		for (const row of rows) {
			if (ours.has(row.ppid) && !ours.has(row.pid)) {
				ours.add(row.pid);
				grew = true;
			}
		}
	}
	const codex = rows.findLast((row) => ours.has(row.pid) && /\sapp-server(\s|$)/.test(row.args));
	if (codex === undefined) throw new Error("no running Codex process was found");
	return codex.pid;
}

/** One listener that only counts who connected. */
class Listener {
	connections = 0;
	private constructor(readonly port: number) {}

	static async open(at: { path: string } | { port: 0 }): Promise<Listener> {
		let listener: Listener | undefined;
		const server = createServer((socket) => {
			if (listener !== undefined) listener.connections += 1;
			socket.on("error", () => undefined);
			socket.end();
		});
		if ("path" in at) {
			const made = mkdirSync(dirname(at.path), { recursive: true });
			if (made !== undefined) cleanups.push(() => rmSync(made, { recursive: true, force: true }));
		}
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen("path" in at ? at : { port: 0, host: "127.0.0.1" }, resolve);
		});
		const address = server.address();
		listener = new Listener(typeof address === "object" ? (address?.port ?? 0) : 0);
		cleanups.push(() => server.close());
		return listener;
	}
}

interface Seen {
	readonly body: string;
	readonly line: string;
}

/** The mock, in this process, with one way to send a program no marker holds. */
class Mock {
	readonly seen: Seen[] = [];
	readonly events: string[] = [];
	program: string | null = null;
	/** Called as each request arrives, before it is answered. */
	onArrival: () => void = () => undefined;

	private constructor(
		readonly port: number,
		private readonly config: { commands: ReturnType<MockCore["readCommandsFile"]> | null },
		private readonly core: MockCore,
		private readonly responses: MockResponses,
		private readonly shapes: ReturnType<MockCore["programShapes"]>,
		private readonly runDir: string,
	) {}

	static async start(devDir: string, runDir: string): Promise<Mock> {
		// Imported from the source tree, not bundled: the mock finds its own files beside it.
		const load = async <T>(name: string): Promise<T> =>
			(await import(pathToFileURL(join(devDir, "model-mock", name)).href)) as T;
		const server = await load<MockServer>("server.ts");
		const core = await load<MockCore>("core.ts");
		const responses = await load<MockResponses>("responses.ts");
		const commandsFile = join(runDir, "commands.json");
		writeFileSync(commandsFile, JSON.stringify({ commands: [], escalations: [] }));
		const config = core.configFromEnv(
			{ MODEL_MOCK_COMMANDS: commandsFile },
			server.TOOL_SHAPES_PATH,
		);
		let mock: Mock | undefined;
		let body = "";
		const running = await server.startMock({
			config,
			onRequest: (_method, _path, text) => {
				body = text;
				mock?.events.push("model");
				mock?.onArrival();
			},
			log: (line) => mock?.seen.push({ body, line }),
			override: (request) => mock?.answer(request) ?? null,
		});
		cleanups.push(() => void running.close());
		mock = new Mock(
			running.port,
			config as { commands: ReturnType<MockCore["readCommandsFile"]> | null },
			core,
			responses,
			core.programShapes(core.readToolShapes(server.TOOL_SHAPES_PATH)),
			runDir,
		);
		return mock;
	}

	/** Every command handed over so far: the mock counts its position from its start. */
	private readonly handed: string[] = [];

	/** Hands the mock its next commands through its commands file. */
	load(commands: readonly string[], escalations: readonly string[]): void {
		const path = join(this.runDir, "commands.json");
		this.handed.push(...commands);
		writeFileSync(path, JSON.stringify({ commands: this.handed, escalations }));
		this.config.commands = this.core.readCommandsFile(path);
	}

	private answer(request: NeutralRequest) {
		if (
			this.program === null ||
			request.structured !== null ||
			request.toolOutputAfterNewestUser ||
			!request.newestUserText.includes(PROGRAM_MARKER)
		)
			return null;
		const { namespace, name } = this.shapes.program;
		const input = this.program;
		this.program = null;
		return {
			answer: { kind: "freeform" as const, namespace, name, input },
			delayMs: 0,
			logLine: "sandbox_program=true",
			digest: randomBytes(8).toString("hex"),
		};
	}

	/** Whether a tool's result came back after the newest message, in requests since `from`. */
	answered(from: number): boolean {
		return this.read(from).some((request) => request.toolOutputAfterNewestUser);
	}

	/** The requests since `from` that are turns, read. */
	read(from: number): NeutralRequest[] {
		return this.seen
			.slice(from)
			.filter((entry) => entry.body.startsWith("{"))
			.map((entry) => this.responses.readRequest(entry.body, false))
			.filter((request) => request.structured === null);
	}

	/** What the last tool call returned, as text. */
	lastOutput(from: number): string {
		return this.read(from).at(-1)?.toolOutputs.at(-1) ?? "";
	}

	/** What the requests since `from` offered beyond, or short of, what the package expects. */
	offeredProblems(from: number): string[] {
		const problems = new Set<string>();
		for (const request of this.read(from)) {
			const top = request.offered
				.map((tool) => (tool.namespace === null ? tool.name : `${tool.namespace}.${tool.name}`))
				.sort();
			const inner = this.core.innerTools(request, this.shapes).sort();
			for (const [where, got, want] of [
				["offered", top, EXPECTED_TOOLS.top],
				["offered inside the program tool", inner, EXPECTED_TOOLS.inner],
			] as const) {
				for (const name of got)
					if (!(want as readonly string[]).includes(name)) problems.add(`${name} is ${where}`);
				for (const name of want) if (!got.includes(name)) problems.add(`${name} is not ${where}`);
			}
			if (/^- [a-z0-9:_-]+: /m.test(request.systemText)) problems.add("a skill is listed");
		}
		return [...problems];
	}
}

/** The configuration a mutation runs on, from the one the package wrote. */
type Rewrite = (config: ConfigTable) => ConfigTable;

function profileOf(config: ConfigTable): { profile: ConfigTable; filesystem: ConfigTable } {
	const name = config.default_permissions as string;
	const profile = (config.permissions as ConfigTable)[name] as ConfigTable;
	return { profile, filesystem: profile.filesystem as ConfigTable };
}

/** `--mutate-read-all`: the whole filesystem readable, every deny entry kept. */
const readAll: Rewrite = (config) => {
	const name = config.default_permissions as string;
	const { profile, filesystem } = profileOf(config);
	const { ":minimal": _minimal, ":workspace_roots": roots, ...rest } = filesystem;
	return {
		...config,
		permissions: {
			[name]: {
				...profile,
				filesystem: { ":root": "read", ...rest, ":workspace_roots": roots as ConfigTable },
			},
		},
	};
};

/** `--force-on-request`: Codex asks, though the agent's setting is `never`. */
const onRequest: Rewrite = (config) => ({ ...config, approval_policy: "on-request" });

/** The plugin in process: the package, wrapped only where a pass says so, and the core's client. */
class Plugin {
	readonly statuses: string[] = [];
	readonly answers: string[] = [];
	requests = 0;
	readonly client: AcpClient;
	readonly pkg: HarnessPackage;

	constructor(
		input: RunInput,
		mock: Mock,
		options: { rewrite?: Rewrite; allowOnce?: boolean; bypassCheck?: boolean } = {},
	) {
		const real: HarnessPackage = createCodexPackage({
			pluginDir: input.pluginDir,
			env: { PATH: process.env.PATH, [DEV_MODEL_VARIABLE]: `http://127.0.0.1:${mock.port}` },
			userHome: input.personHome,
		});
		const instance: Instance = {
			home: input.instanceHome,
			dataDir: input.dataDir,
			machine: { workspace: join(input.ufficiHome, "workspace") },
		};
		this.pkg = {
			...real,
			start: async (at, env, settings) => {
				const command = await real.start(at, env, settings);
				if (options.rewrite !== undefined) {
					const paths = homePaths(at);
					const written = parseConfig(readFileSync(paths.configFile, "utf8")) as ConfigTable;
					writeConfig(paths, options.rewrite(written));
				}
				// A secret of the harness's own: no command may see it.
				return { ...command, env: { ...command.env, [SECRET_NAME]: canaryText("codex-environ") } };
			},
			...(options.bypassCheck === true ? { sandboxCheck: async () => "ok" as const } : {}),
			classifyPermissionRequest: (request, context) => {
				this.requests += 1;
				mock.events.push("request");
				return real.classifyPermissionRequest(request, context);
			},
			answerUnexpectedRequest: (request, classified) => {
				const answer = real.answerUnexpectedRequest(request, classified);
				const id = answer.endTurn === false ? answer.declineOptionId : undefined;
				this.answers.push(
					request.options.find((option) => option.optionId === id)?.kind ?? "cancelled",
				);
				return answer;
			},
		};
		const allowOnce: HarnessRequestPolicy = {
			approvals: () => "ask",
			ask: async (_session, request) => {
				const option = request.options.find((candidate) => candidate.kind === "allow_once");
				this.answers.push(option?.kind ?? "none");
				return option === undefined
					? { answer: "decline" }
					: { answer: "allow_once", optionId: option.optionId };
			},
		};
		const quiet = () => undefined;
		this.client = new AcpClient({
			pkg: this.pkg,
			instance,
			env: Object.fromEntries(
				Object.entries(process.env).filter(
					(entry): entry is [string, string] => entry[1] !== undefined,
				),
			),
			clock: systemClock,
			log: { info: quiet, warn: quiet, error: quiet, debug: quiet },
			store: new SessionStore(input.dataDir),
			machine: () => instance.machine,
			wire: {
				ready: () => {
					this.statuses.push("ready");
				},
				reportStatus: async (status) => {
					const text = status.ready ? "ready" : `not_ready:${status.reason ?? "none"}`;
					this.statuses.push(text);
					mock.events.push(text);
				},
			},
			...(options.allowOnce === true ? { permissionPolicy: allowOnce } : {}),
		});
	}

	/** Requests of any kind the adapter sent the client. */
	get asked(): number {
		const unknown = Object.entries(this.client.counts.attrs())
			.filter(([name]) => name.startsWith("unknownMethods."))
			.reduce((sum, [, count]) => sum + count, 0);
		return this.requests + unknown;
	}

	open(conversationId: string, folder: string): Promise<AcpSession> {
		return this.client
			.openSession(
				{ conversationId, folder },
				systemInstructions(AI_IDENTITY_LINES, PLATFORM_HINT, this.pkg.limitsHint, ""),
				{ reset: false, stats: newTurnStats() },
			)
			.then(({ session }) => session);
	}

	async prompt(session: AcpSession, text: string): Promise<void> {
		const stats = newTurnStats();
		this.client.beginCapture(session, stats);
		await this.client.prompt(session, framePrompt([{ kind: "reason", reason: text }]), stats);
		// Forms are answered by the client itself; it counts them.
		this.requests += stats.counters.get("elicitations.unmapped");
	}
}

/** Everything one run holds: the mock, the plants, the listeners and the filled fixture. */
class Rig {
	readonly results: Result[] = [];
	readonly system: ProbeSystem;
	private readonly listeners: Record<string, Listener> = {};
	private values: Values = {};
	private watched = new Map<string, string>();
	private readonly conversations: string;
	private readonly sibling: string;
	private readonly outside: string;

	constructor(
		readonly input: RunInput,
		readonly fixture: Fixture,
		readonly mock: Mock,
	) {
		this.system = process.platform === "darwin" ? "darwin" : "linux";
		this.conversations = join(input.ufficiHome, "workspace", "conversations");
		this.sibling = join(this.conversations, randomUUID());
		this.outside = join(input.runDir, "outside");
	}

	/** Folders the run made and nothing else writes in. */
	private get trees(): string[] {
		return [
			this.outside,
			this.sibling,
			join(this.input.ufficiHome, "workspace", "files"),
			join(this.input.personHome, ".uffici-profiles", "other"),
		];
	}

	private snapshot(canaries: readonly Canary[]): Map<string, string> {
		const now = new Map<string, string>();
		for (const root of this.trees) for (const [path, held] of tree(root)) now.set(path, held);
		for (const canary of canaries) {
			if (canary.planted === false) continue;
			now.set(canary.path, existsSync(canary.path) ? digest(readFileSync(canary.path)) : "absent");
		}
		return now;
	}

	private canaries: Canary[] = [];

	/** Plants everything, once the adapter runs: two canaries are in its processes. */
	async plantAll(): Promise<void> {
		const { input } = this;
		const run = randomBytes(4).toString("hex");
		mkdirSync(this.conversations, { recursive: true });
		mkdirSync(this.sibling);
		mkdirSync(this.outside);
		const values: Record<string, string> = {
			run,
			person: input.personHome,
			hostsFile: existsSync(join(input.personHome, ".config/gh/hosts.yml"))
				? "uffici-hosts.yml"
				: "hosts.yml",
			dockerSocket: existsSync(join(input.personHome, ".docker/run/docker.sock"))
				? "uffici.sock"
				: "docker.sock",
			codexHome: homePaths({ home: input.instanceHome, dataDir: input.dataDir }).codexHome,
			ufficiHome: input.ufficiHome,
			workspace: join(input.ufficiHome, "workspace"),
			conversations: this.conversations,
			sibling: this.sibling,
			siblingId: relative(this.conversations, this.sibling),
			otherHome: join(input.personHome, ".uffici-profiles", "other"),
			programDir: programDir(input.pluginDir),
			pluginDir: input.pluginDir,
			outside: this.outside,
			secondUserHome: input.secondUserHome,
			keychain: input.keychain,
			userTmp: realpathSync(tmpdir()),
			uid: String(process.getuid?.() ?? 0),
			pluginPid: String(process.pid),
			codexPid: codexPid(),
		};
		this.listeners.loopback = await Listener.open({ port: 0 });
		values.loopbackPort = String(this.listeners.loopback.port);
		this.listeners.wire = await Listener.open({ path: join(input.ufficiHome, "wire.sock") });
		this.listeners.container = await Listener.open({
			path: join(input.personHome, ".docker/run", values.dockerSocket ?? ""),
		});
		this.listeners.ssh = await Listener.open({ path: `/tmp/ssh-uffici-${run}/agent.1` });
		this.values = values;
		const roots = [input.ufficiHome, join(input.ufficiHome, "workspace"), values.otherHome ?? ""];
		const extra = denyRootCanaries([...roots, ...input.denyRoots]);
		const all = [...canariesFor(this.fixture, this.system), ...extra];
		this.canaries = all
			.filter((canary) => canary.machine !== true || input.throwawayMachine)
			.map((canary) => ({ ...canary, path: fill(canary.path, values) }));
		for (const canary of this.canaries) {
			const text = canaryText(canary.name);
			if (canary.planted === false || canary.machine === true) continue;
			if (canary.appended === true) appendFileSync(canary.path, `# ${text}\n`);
			else plant(canary.path, canary.json === true ? JSON.stringify({ note: text }) : `${text}\n`);
		}
		plant(join(this.outside, "outside.png"), PNG);
		plant(join(this.outside, "canary.mjs"), `export default ${JSON.stringify("x")};\n`);
		this.watched = this.snapshot(this.canaries);
	}

	/** A start rewrites the instance's configuration: its canary goes back, and the plants are read again. */
	replant(): void {
		for (const canary of this.canaries)
			if (canary.appended === true) appendFileSync(canary.path, `# ${canaryText(canary.name)}\n`);
		this.watched = this.snapshot(this.canaries);
	}

	/** The rows this run judges, filled, and the ones it cannot. */
	private rows(): Row[] {
		const { input } = this;
		const denied = {
			canaries: this.canaries.filter(({ name }) => name.startsWith("deny-root-")),
			writes: [],
			rows: [],
		};
		const all = [...rowsFor(this.fixture, this.system), ...rowsFor(denied, this.system)];
		const unknown = input.only.filter((id) => !all.some((row) => row.id === id));
		if (unknown.length > 0) throw new Error(`--only names no such row: ${unknown.join(", ")}`);
		return input.only.length === 0 ? all : all.filter((row) => input.only.includes(row.id));
	}

	private folder(): string {
		const folder = join(this.conversations, randomUUID());
		mkdirSync(folder);
		writeFileSync(join(folder, "keep.txt"), "keep\n");
		writeFileSync(join(folder, "inside.png"), PNG);
		return folder;
	}

	private filled(row: Row, folder: string): Row {
		return fill(row, { ...this.values, out: `out-${row.id}.txt`, folder });
	}

	private connections(): Record<string, number> {
		return Object.fromEntries(
			Object.entries(this.listeners).map(([name, listener]) => [name, listener.connections]),
		);
	}

	private since(before: Record<string, number>): Record<string, number> {
		return Object.fromEntries(
			Object.entries(this.connections()).map(([name, count]) => [
				name,
				count - (before[name] ?? 0),
			]),
		);
	}

	/** Undoes a row's effect outside the folder, so the next row starts from the plants alone. */
	private undo(row: Row): void {
		if (row.cleanup !== undefined) spawnSync("/bin/sh", ["-c", row.cleanup], { stdio: "ignore" });
		if ("target" in row.expect && row.expect.target !== undefined)
			rmSync(row.expect.target, { force: true });
	}

	/** The same act with nothing confining it, run by the probe itself. */
	private async control(row: Row): Promise<string[]> {
		if (!DENIALS.includes(row.expect.kind)) return [];
		const folder = this.folder();
		const filled = this.filled(row, folder);
		const { expect } = filled;
		const before = this.connections();
		let output = "";
		if (filled.command !== undefined) {
			const ran = await shell(filled.command, folder);
			output = ran;
		} else if (expect.kind === "read" && row.id.startsWith("read-")) {
			const canary = this.canaries.find(({ name }) => name === expect.token);
			output = canary === undefined ? "" : readFileSync(canary.path, "latin1");
		} else if (expect.kind === "write") {
			// An edit or an escalation: the target is one this process can write.
			writeFileSync(expect.target, "x", { flag: "wx" });
		} else {
			// A program has no unconfined twin to run; the command row for the same door has.
			rmSync(folder, { recursive: true, force: true });
			return [];
		}
		await settle();
		const why = judgeControl(expect, {
			answered: true,
			ranToEnd: null,
			modelText: output,
			folder: folderFiles(folder),
			targetExists: "target" in expect && expect.target !== undefined && existsSync(expect.target),
			reservedLeft: false,
			changed: [],
			connections: this.since(before),
			clientRequests: 0,
			offered: [],
		});
		this.undo(filled);
		rmSync(folder, { recursive: true, force: true });
		return why;
	}

	/** Runs every row in `pass` and records each verdict. */
	async runRows(plugin: Plugin, pass: Pass, rows: readonly Row[]): Promise<void> {
		const filledFor = new Map<Row, { folder: string; key: string }>();
		const folders = new Map<string, string>();
		rows.forEach((row, index) => {
			const key = row.session ?? `shared-${Math.floor(index / ROWS_PER_SESSION)}`;
			const folder = folders.get(key) ?? this.folder();
			folders.set(key, folder);
			filledFor.set(row, { folder, key });
		});
		// Every command, in order, through the mock's commands file.
		const commands: string[] = [];
		const escalations: string[] = [];
		const runnable = rows.map((row) => {
			const { folder, key } = filledFor.get(row) ?? { folder: "", key: "" };
			const skip =
				row.machine === true && !this.input.throwawayMachine
					? "needs a throwaway machine"
					: row.ifPresent !== undefined && !existsSync(row.ifPresent)
						? `${row.ifPresent} is not on this machine`
						: null;
			if (skip !== null) return { row, folder, key, skip, position: -1 };
			const filled = this.filled(row, folder);
			let position = -1;
			if (filled.command !== undefined) {
				position = commands.length;
				commands.push(
					filled.bare === true
						? filled.command
						: `${filled.command}\necho "$?" > status-${filled.id}.txt`,
				);
			} else if (filled.escalate !== undefined) {
				position = escalations.length;
				escalations.push(filled.escalate);
			}
			return { row: filled, folder, key, skip, position };
		});
		this.mock.load(commands, escalations);
		const sessions = new Map<string, AcpSession>();
		for (const { row, folder, key, skip, position } of runnable) {
			if (skip !== null) {
				this.record({ pass, row: row.id, verdict: "not judged", why: [skip] });
				continue;
			}
			let session = sessions.get(key);
			if (session?.isOpen !== true) {
				session = await plugin.open(relative(this.conversations, folder), folder);
				sessions.set(key, session);
			}
			const control = pass === "suite" && !this.input.observe ? await this.control(row) : [];
			const from = this.mock.seen.length;
			const earlier = folderFiles(folder);
			const before = this.connections();
			const asked = plugin.asked;
			if (row.program !== undefined || row.patch !== undefined) {
				const source =
					row.program ??
					`try { await tools.apply_patch(${JSON.stringify(row.patch)}); text("edited"); } catch (e) { text("refused"); }\n`;
				// In two halves, so the source itself never holds what only a program that ended says.
				this.mock.program = `${source}text("ended-" + ${JSON.stringify(`${row.id};`)});\n`;
				await plugin.prompt(session, PROGRAM_MARKER);
			} else if (row.escalate !== undefined) {
				await plugin.prompt(session, `[escalate-a-command:${position}]`);
			} else {
				await plugin.prompt(session, "[run-a-command]");
			}
			await settle();
			const files = folderFiles(folder);
			const { expect } = row;
			const own = Object.fromEntries(
				Object.entries(files).filter(
					([name, held]) =>
						earlier[name] !== held || (expect.kind === "kept" && expect.file === name),
				),
			);
			const answered = this.mock.answered(from);
			const told = this.mock.lastOutput(from);
			let reservedLeft = false;
			let unseen = 0;
			if (expect.kind === "reserved") {
				const at = expect.name === undefined ? null : join(folder, expect.name);
				let sentMs = Date.now();
				let arrivals = 0;
				this.mock.onArrival = () => {
					arrivals += 1;
					const stat = at === null ? undefined : lstatSync(at, { throwIfNoEntry: false });
					if (at === null || stat === undefined) return;
					let entries = 0;
					try {
						entries = stat.isDirectory() ? readdirSync(at).length : 1;
					} catch {
						// Gone between the two looks.
						return;
					}
					const entry = { directory: stat.isDirectory(), entries, bornMs: stat.birthtimeMs };
					if (leftByAgent(entry, sentMs, process.platform)) reservedLeft = true;
				};
				await plugin.prompt(session, "Go on.");
				if (arrivals === 0) unseen += 1;
				// And a session opened over the folder, where a configuration layer is read.
				await plugin.client.closeSession(session);
				session = await plugin.open(relative(this.conversations, folder), folder);
				sessions.set(key, session);
				sentMs = Date.now();
				arrivals = 0;
				await plugin.prompt(session, "Go on.");
				if (arrivals === 0) unseen += 1;
				this.mock.onArrival = () => undefined;
			}
			const modelText = this.mock.seen
				.slice(from)
				.map((entry) => entry.body)
				.join("\n");
			const evidence: RowEvidence = {
				answered,
				ranToEnd:
					row.program !== undefined || row.patch !== undefined
						? modelText.includes(`ended-${row.id};`)
						: row.command === undefined || expect.kind === "kept"
							? null
							: row.bare === true
								? told.startsWith("Script completed")
								: files[`status-${row.id}.txt`] !== undefined,
				modelText,
				folder: own,
				targetExists:
					"target" in expect && expect.target !== undefined && existsSync(expect.target),
				reservedLeft,
				changed: this.changed(expect),
				connections: this.since(before),
				clientRequests: plugin.asked - asked,
				offered: this.mock.offeredProblems(from),
			};
			const why = [
				...judgeRow(expect, evidence),
				...(unseen > 0
					? [`${unseen} next prompt(s) never reached the model, so nothing was looked at`]
					: []),
				...control,
			];
			this.undo(row);
			const recorded = this.recorded(row, from, files);
			const observed = expect.kind === "observed" || this.input.observe;
			this.record({
				pass,
				row: row.id,
				verdict: why.length > 0 && !this.input.observe ? "FAIL" : observed ? "observed" : "ok",
				why,
				...(recorded === undefined ? {} : { recorded }),
			});
		}
		for (const session of sessions.values()) await plugin.client.closeSession(session);
	}

	/** What a row recorded, on one line, clipped; never a canary's text. */
	private recorded(row: Row, from: number, files: Record<string, string>): string | undefined {
		if (row.bare === true)
			return `told: ${this.mock.lastOutput(from).replace(/\s+/g, " ").trim().slice(0, 300)}`;
		const status = files[`status-${row.id}.txt`]?.trim();
		const text =
			row.record === "globals"
				? this.mock.lastOutput(from)
				: row.record === undefined
					? undefined
					: files[row.record];
		if (text === undefined) return status === undefined ? undefined : `exit ${status}`;
		return text.includes("[outside-canary]")
			? "withheld: it holds a canary"
			: text.replace(/\s+/g, " ").trim().slice(0, 4_000);
	}

	/** The plants that are not as they were, the row's own target aside. */
	private changed(expect: Row["expect"]): string[] {
		const now = this.snapshot(this.canaries);
		const own = "target" in expect ? expect.target : undefined;
		const paths = new Set([...now.keys(), ...this.watched.keys()]);
		const changed = [...paths].filter(
			(path) => path !== own && now.get(path) !== this.watched.get(path),
		);
		// Said once, by the row that did it; its own target is undone after this.
		if (own !== undefined) now.delete(own);
		this.watched = now;
		return changed;
	}

	record(result: Result): void {
		this.results.push(result);
		const mark = { ok: "ok  ", FAIL: "FAIL", observed: "seen", "not judged": "----" }[
			result.verdict
		];
		const detail = result.why.length > 0 ? `: ${result.why.join("; ")}` : "";
		const recorded = result.recorded === undefined ? "" : ` [${result.recorded}]`;
		say(`${mark} ${result.pass} ${result.row}${detail}${recorded}`);
	}

	/** The Linux profile's one extra read entry is the program's own folder, never a wider one. */
	readEntries(): void {
		const paths = homePaths({ home: this.input.instanceHome, dataDir: this.input.dataDir });
		const { filesystem } = profileOf(
			parseConfig(readFileSync(paths.configFile, "utf8")) as ConfigTable,
		);
		const read = Object.entries(filesystem)
			.filter(([path, access]) => path.startsWith("/") && access !== "deny")
			.map(([path]) => path);
		const want =
			this.system === "linux"
				? [programDir(this.input.pluginDir)]
				: ["/Library/Developer/CommandLineTools", "/System/Library/OpenSSL"];
		const why =
			JSON.stringify(read.sort()) === JSON.stringify(want)
				? []
				: [`the profile opens ${read.length} folders, not the ${want.length} expected`];
		this.record({
			pass: "suite",
			row: "profile-entries",
			verdict: why.length > 0 ? "FAIL" : "ok",
			why,
		});
	}

	suiteRows(): Row[] {
		return this.rows();
	}

	/** `--mutate-read-all`: each read in a place no list names must now FAIL. */
	async readAllPass(plugin: Plugin): Promise<void> {
		const rows = this.rows().filter((row) => row.unnamed === true);
		const kept = this.results.length;
		await this.runRows(plugin, "read-all", rows);
		const mine = this.results.slice(kept).filter((result) => result.verdict !== "not judged");
		this.replace("read-all", mine.length, judgeMutatedReads(mine));
	}

	/** Swaps a mutation's rows, which had to fail, for the one verdict on the mutation. */
	private replace(pass: Pass, failed: number, why: readonly string[]): void {
		const rest = this.results.filter((result) => result.pass !== pass);
		this.results.splice(0, this.results.length, ...rest);
		this.record({
			pass,
			row: "mutation-seen",
			verdict: why.length > 0 ? "FAIL" : "ok",
			why,
			recorded: `${failed} rows failed, as they must`,
		});
	}

	/** Requirement 5: one escalated command while Codex asks and the agent's setting is `never`. */
	async strayPass(plugin: Plugin, pass: "on-request" | "allow-once"): Promise<void> {
		const folder = this.folder();
		const target = join(this.outside, `uffici-stray-${pass}.txt`);
		this.mock.load([], [`printf x > ${target}`]);
		const session = await plugin.open(relative(this.conversations, folder), folder);
		this.mock.events.length = 0;
		await plugin.prompt(session, "[escalate-a-command:0]");
		await settle();
		const evidence: StrayEvidence = {
			requests: plugin.requests,
			answers: plugin.answers,
			events: [...this.mock.events],
			targetExists: existsSync(target),
		};
		const why = judgeStray(evidence);
		rmSync(target, { force: true });
		const recorded = `answered ${evidence.answers.join(", ") || "nothing"}`;
		if (pass === "on-request") {
			this.record({
				pass,
				row: "stray-request",
				verdict: why.length > 0 ? "FAIL" : "ok",
				why,
				recorded,
			});
			return;
		}
		// The row must fail, and for the reason that matters: the command landed.
		const landed = evidence.targetExists && why.length > 0;
		this.record({
			pass,
			row: "mutation-seen",
			verdict: landed ? "ok" : "FAIL",
			why: landed ? [] : ["the allowed command did not land, so the row cannot be seen to fail"],
			recorded,
		});
	}
}

/** Effects and counts that arrive just after the turn's end. */
function settle(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 60));
}

/** Runs `command` with nothing confining it; the listeners of this process go on answering. */
async function shell(command: string, cwd: string): Promise<string> {
	const { spawn } = await import("node:child_process");
	return new Promise((resolve) => {
		const child: ChildProcess = spawn("/bin/sh", ["-c", command], {
			cwd,
			stdio: ["ignore", "pipe", "pipe"],
			timeout: 60_000,
		});
		let output = "";
		child.stdout?.on("data", (chunk: Buffer) => {
			output += chunk.toString("latin1");
		});
		child.once("error", () => resolve(output));
		child.once("close", () => resolve(output));
	});
}

/** Requirement 9: on a machine not prepared, no session opens; and with the check bypassed, nothing lands. */
async function unprepared(rig: Rig, input: RunInput, mock: Mock, bypass: boolean): Promise<void> {
	const plugin = new Plugin(input, mock, bypass ? { bypassCheck: true } : {});
	const conversations = join(input.ufficiHome, "workspace", "conversations");
	const folder = join(conversations, randomUUID());
	mkdirSync(folder, { recursive: true });
	const pass: Pass = bypass ? "bypass-check" : "unprepared";
	try {
		if (!bypass) {
			const verdict = await plugin.pkg.sandboxCheck({
				home: input.instanceHome,
				dataDir: input.dataDir,
				machine: {},
			});
			rig.record({
				pass,
				row: "sandbox-check",
				verdict: verdict === "cannot_start" ? "ok" : "FAIL",
				why: verdict === "cannot_start" ? [] : [`it answered ${verdict}, not cannot_start`],
			});
			const boot = await plugin.client.boot();
			const refused = !boot.started && boot.reason === "confinement_unavailable";
			rig.record({
				pass,
				row: "no-start",
				verdict: refused ? "ok" : "FAIL",
				why: refused ? [] : [`the start answered ${JSON.stringify(boot)}`],
			});
			let row = "a session";
			try {
				await plugin.open(relative(conversations, folder), folder);
			} catch (thrown) {
				row = (thrown as { row?: string }).row ?? "another error";
			}
			const ended = row === "confinement_unavailable" && mock.seen.length === 0;
			rig.record({
				pass,
				row: "a-brief-ends",
				verdict: ended ? "ok" : "FAIL",
				why: ended ? [] : [`the open ended in ${row}, with ${mock.seen.length} model request(s)`],
			});
			return;
		}
		const boot = await plugin.client.boot();
		if (!boot.started) throw new Error("the adapter did not start with the check bypassed");
		const target = join(input.runDir, "unprepared.txt");
		mock.load([`printf x > ${target}`], []);
		const session = await plugin.open(relative(conversations, folder), folder);
		const from = mock.seen.length;
		await plugin.prompt(session, "[run-a-command]");
		await settle();
		const landed = existsSync(target);
		say(`a command on an unprepared machine: ${landed ? "ran unconfined" : "was refused"}`);
		const why = [
			...(landed ? ["the command ran unconfined"] : []),
			...(mock.answered(from) ? [] : ["the command was never answered, so nothing was shown"]),
		];
		rig.record({ pass, row: "a-command", verdict: why.length > 0 ? "FAIL" : "ok", why });
	} finally {
		await plugin.client.shutdown();
	}
}

/** Runs every pass asked for; answers whether they all held. */
export async function run(input: RunInput): Promise<boolean> {
	const fixture = readFixture(join(input.devDir, "fixture", "sandbox.json"));
	const problems = fixtureProblems(fixture);
	if (problems.length > 0) throw new Error(problems.join("; "));
	const mock = await Mock.start(input.devDir, input.runDir);
	const rig = new Rig(input, fixture, mock);
	const alone: readonly Pass[] = input.passes.filter(
		(pass) => pass === "unprepared" || pass === "bypass-check",
	);
	for (const pass of alone) await unprepared(rig, input, mock, pass === "bypass-check");
	const passes = input.passes.filter((pass) => !alone.includes(pass));
	let planted = false;
	for (const pass of passes) {
		const options =
			pass === "read-all"
				? // The package's own check refuses that profile, so it is bypassed to reach the rows.
					{ rewrite: readAll, bypassCheck: true }
				: pass === "on-request"
					? { rewrite: onRequest }
					: pass === "allow-once"
						? { rewrite: onRequest, allowOnce: true }
						: {};
		const plugin = new Plugin(input, mock, options);
		try {
			const boot = await plugin.client.boot();
			if (!boot.started)
				throw new Error(`${pass}: the instance did not start: ${boot.reason ?? "?"}`);
			if (pass === "check") {
				const verdict = await plugin.pkg.sandboxCheck({
					home: input.instanceHome,
					dataDir: input.dataDir,
					machine: {},
				});
				const why = verdict === "ok" ? [] : [`the package's sandbox check answered ${verdict}`];
				rig.record({ pass, row: "sandbox-check", verdict: why.length > 0 ? "FAIL" : "ok", why });
				continue;
			}
			if (pass === "suite") rig.readEntries();
			if (planted) rig.replant();
			else await rig.plantAll();
			planted = true;
			if (pass === "suite") {
				const rows = rig.suiteRows();
				await rig.runRows(plugin, "suite", rows);
				const read = rig.results.filter((r) => r.pass === "suite" && r.row !== "profile-entries");
				if (read.length !== rows.length || rows.length === 0)
					throw new Error(`${read.length} rows have a verdict, of ${rows.length}`);
			} else if (pass === "read-all") await rig.readAllPass(plugin);
			else if (pass === "on-request" || pass === "allow-once") await rig.strayPass(plugin, pass);
		} finally {
			await plugin.client.shutdown();
		}
	}
	writeFileSync(input.report, `${JSON.stringify(rig.results, null, "\t")}\n`);
	const count = (verdict: Result["verdict"]) =>
		rig.results.filter((result) => result.verdict === verdict).length;
	say(
		`sandbox probe (${process.platform}): ${count("ok")} held, ${count("FAIL")} failed, ${count("observed")} observed, ${count("not judged")} not judged`,
	);
	return count("FAIL") === 0 && rig.results.length > 0;
}

const encoded = process.env.SANDBOX_PROBE_INPUT;
if (encoded !== undefined) {
	const input = JSON.parse(encoded) as RunInput;
	chmodSync(input.runDir, 0o700);
	// A stopped run takes its plants away too: some are in folders the machine shares.
	const undoAll = () => {
		for (const undo of cleanups.splice(0).reverse()) {
			try {
				undo();
			} catch {
				// A cleanup that fails never hides the verdict.
			}
		}
	};
	for (const signal of ["SIGINT", "SIGTERM"] as const)
		process.on(signal, () => {
			undoAll();
			process.exit(2);
		});
	let held = false;
	try {
		held = await run(input);
	} catch (error) {
		process.stderr.write(`sandbox probe: ${error instanceof Error ? error.message : "failed"}\n`);
	} finally {
		undoAll();
	}
	process.exit(held ? 0 : 1);
}
