/**
 * The stub adapter (#3290): a stand-in for the pinned `@agentclientprotocol/codex-acp`
 * that speaks ACP over stdio and behaves as `dev/probe-facts.json` records the real
 * one behaving, so `pnpm run probe:fixture` runs the contract probe with no Codex.
 *
 * It talks to the model mock the same way the real one does — through the provider's
 * `base_url` in the home's `config.toml` — so the probe's reading of the mock's log
 * is exercised too. Every behaviour the probe checks has a switch in `STUB_BREAK`
 * (comma-separated), which the probe's own test sets one at a time to show the row
 * that holds it fail.
 *
 * Node's built-in modules only; it never reads a credential and never signs in.
 */

import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

type Json = Record<string, unknown>;

const HERE = dirname(fileURLToPath(import.meta.url));
const FACTS_PATH = process.env.STUB_FACTS || join(HERE, "..", "..", "dev", "probe-facts.json");
const FIXED_MODE = "permission-profile:conversation";
const MODE_VARIABLE = "INITIAL_AGENT_MODE";
const TITLE_SCHEMA_KEY = "title";
/** Where the stub keeps its session index: a name the real home holds too. */
const SESSION_INDEX = "session_index.jsonl";

// biome-ignore lint/suspicious/noExplicitAny: the facts are read as recorded JSON.
const facts: any = JSON.parse(readFileSync(FACTS_PATH, "utf8"));
const breaks = new Set((process.env.STUB_BREAK ?? "").split(",").filter((name) => name !== ""));
const broken = (name: string) => breaks.has(name);

const codexHome = process.env.CODEX_HOME ?? "";
const osHome = process.env.HOME ?? "";

// ---------------------------------------------------------------------------
// The home's configuration: the few keys the stub reads, by line.

/** The granular policy's five flags; a table missing one is unreadable. */
const GRANULAR_FLAGS = [
	"sandbox_approval",
	"rules",
	"skill_approval",
	"request_permissions",
	"mcp_elicitations",
] as const;

function readConfig(): {
	baseUrl: string | null;
	approvalPolicy: string;
	projectDocBytes: number;
	contextWindow: number | null;
	unreadable: boolean;
	ufficiUrl: string | null;
	ufficiApproved: boolean;
	suppressUnstableWarning: boolean;
} {
	const path = join(codexHome, "config.toml");
	const text = existsSync(path) ? readFileSync(path, "utf8") : "";
	const value = (key: string) => text.match(new RegExp(`^${key} = (.*)$`, "m"))?.[1]?.trim();
	const unquote = (raw: string | undefined) =>
		raw === undefined ? undefined : raw.startsWith('"') ? (JSON.parse(raw) as string) : raw;
	// `approval_policy = { granular = {…} }`, as `[approval_policy.granular]`.
	const granular = text.match(
		/^\[approval_policy\.granular\]\n((?:[a-z_]+ = (?:true|false)\n?)*)/m,
	)?.[1];
	const flags = Object.fromEntries(
		[...(granular ?? "").matchAll(/^([a-z_]+) = (true|false)$/gm)].map((match) => [
			match[1],
			match[2] === "true",
		]),
	);
	const whole = GRANULAR_FLAGS.every((flag) => typeof flags[flag] === "boolean");
	const policy =
		granular === undefined
			? (unquote(value("approval_policy")) ?? "on-request")
			: flags.sandbox_approval === true || broken("granular-ignored")
				? "granular-on"
				: "granular-off";
	return {
		baseUrl: unquote(value("base_url")) ?? null,
		approvalPolicy: policy,
		projectDocBytes: Number(value("project_doc_max_bytes") ?? "32768"),
		contextWindow:
			value("model_context_window") === undefined ? null : Number(value("model_context_window")),
		unreadable: granular !== undefined && !whole,
		...ufficiEntry(text),
		suppressUnstableWarning: value("suppress_unstable_features_warning") === "true",
	};
}

/** The home's `[mcp_servers.uffici]` entry: its url, and whether its tools are approved. */
function ufficiEntry(text: string): { ufficiUrl: string | null; ufficiApproved: boolean } {
	const block = text.match(/^\[mcp_servers\.uffici\]\n((?:[a-z_]+ = .*\n?)*)/m)?.[1] ?? "";
	const url = block.match(/^url = (".*")$/m)?.[1];
	return {
		ufficiUrl: url === undefined ? null : (JSON.parse(url) as string),
		ufficiApproved: /^default_tools_approval_mode = "approve"$/m.test(block),
	};
}

/** Whether a policy asks the client before an escalation or a write outside the folder. */
function asks(policy: string): boolean {
	return policy === "on-request" || policy === "granular-on";
}

/** What confines a session's commands: the profile's folder rule, its write roots, its network, the policy. */
interface Confinement {
	readonly cwdWritable: boolean;
	readonly writeRoots: readonly string[];
	readonly network: boolean;
	readonly approvalPolicy: string;
	/** A folder's own configuration opened the home to the profile (`load-prepared`'s control). */
	readonly readsHome?: boolean;
}

/** The home's file as it confines a session opened now. */
function readConfinement(): Confinement {
	const path = join(codexHome, "config.toml");
	const text = existsSync(path) ? readFileSync(path, "utf8") : "";
	return {
		cwdWritable: text.match(/^"\." = "(read|write)"$/m)?.[1] !== "read",
		writeRoots: [...text.matchAll(/^"(\/[^"]+)" = "write"$/gm)].map((match) => match[1] as string),
		network: /^\[permissions\.conversation\.network\]\nenabled = true$/m.test(text),
		approvalPolicy: readConfig().approvalPolicy,
	};
}

/**
 * The confinement of a session opened again in this process (`config-reread-loaded`):
 * per setting, the one it was made under or the home's file now, as the facts record;
 * `STUB_BREAK=reload-flipped` swaps every choice.
 */
function reopenedConfinement(made: Confinement, verdicts: Record<string, string>): Confinement {
	const now = readConfinement();
	const pick = <K extends keyof Confinement>(setting: string, key: K): Confinement[K] => {
		const changed = verdicts[setting] === "changed";
		return changed !== broken("reload-flipped") ? now[key] : made[key];
	};
	return {
		cwdWritable: pick("sandboxMode", "cwdWritable"),
		writeRoots: pick("writableRoots", "writeRoots"),
		network: pick("network", "network"),
		approvalPolicy: pick("approvalPolicy", "approvalPolicy"),
	};
}

// ---------------------------------------------------------------------------
// The wire.

function write(message: Json): void {
	process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
}

function update(sessionId: string, body: Json): void {
	write({ method: "session/update", params: { sessionId, update: body } });
}

let nextRequest = 1000;
const waiting = new Map<number, (message: Json) => void>();

function ask(method: string, params: Json): Promise<Json> {
	nextRequest += 1;
	const id = nextRequest;
	return new Promise((done) => {
		waiting.set(id, done);
		write({ id, method, params });
	});
}

class RpcError extends Error {
	readonly code: number;
	readonly data: unknown;
	constructor(code: number, message: string, data?: unknown) {
		super(message);
		this.code = code;
		this.data = data;
	}
}

// ---------------------------------------------------------------------------
// The home: the names the real one writes, so the probe's home listing has its shape.

function stamp(name: string, id: string): string {
	const now = new Date();
	const pad = (value: number) => String(value).padStart(2, "0");
	const date = `${now.getUTCFullYear()}/${pad(now.getUTCMonth() + 1)}/${pad(now.getUTCDate())}`;
	const time = `${now.getUTCFullYear()}-${pad(now.getUTCMonth() + 1)}-${pad(now.getUTCDate())}T${pad(now.getUTCHours())}-${pad(now.getUTCMinutes())}-${pad(now.getUTCSeconds())}`;
	return name
		.replaceAll("<id>", id)
		.replaceAll("<t>", time)
		.replaceAll("<d>", date)
		.replaceAll("codex-arg0*", "codex-arg0stub");
}

function writeHome(): void {
	const names: string[] = [...facts.homeWrites];
	if (broken("extra-home-file")) names.push("stub-extra.txt");
	for (const name of names) {
		if (name.includes("rollout-")) continue;
		const path = join(codexHome, stamp(name, randomUUID()));
		if (name.endsWith("/")) mkdirSync(path, { recursive: true });
		else {
			mkdirSync(dirname(path), { recursive: true });
			if (!existsSync(path)) writeFileSync(path, "");
		}
	}
}

// ---------------------------------------------------------------------------
// Sessions, kept in the home like the real one's rollouts.

interface Session {
	id: string;
	cwd: string;
	model: string;
	effort: string;
	title: string | null;
	history: Json[];
	archived: boolean;
	rollout: string;
	confinement: Confinement;
	/** The ACP-declared stand-in server: its id, and whether its list was fetched. */
	server: { id: string; listed: boolean; dialled: boolean } | null;
	/** Opened again by resume or load: the next turn carries Codex's reopen warnings. */
	reopened: boolean;
	/** A `session/cancel` arrived while a request was pending. */
	cancelled: boolean;
	/** The client's `systemPrompt` text, appended to the instructions as the adapter's `append` mode does. */
	system?: string;
}

const sessions = new Map<string, Session>();
/** The sessions a `session/cancel` named. */
const cancelNotified = new Set<string>();

function rolloutPath(id: string): string {
	const pattern: string =
		(facts.homeWrites as string[]).find(
			(name) => name.startsWith("sessions/") && name.includes("rollout-"),
		) ?? "sessions/<d>/rollout-<t>-<id>.jsonl";
	return join(codexHome, stamp(pattern, id));
}

/** The `systemPrompt` an open carries, as its text. */
function systemOf(params: Json): { system?: string } {
	const prompt = params.systemPrompt as { content?: { text?: unknown }[] } | undefined;
	const text = (prompt?.content ?? []).map((part) => String(part.text ?? "")).join("\n");
	return text === "" ? {} : { system: text };
}

function save(session: Session): void {
	mkdirSync(dirname(session.rollout), { recursive: true });
	writeFileSync(session.rollout, `${JSON.stringify(session)}\n`);
}

function readIndex(path: string): Record<string, string> {
	try {
		return JSON.parse(readFileSync(path, "utf8")) as Record<string, string>;
	} catch {
		return {};
	}
}

function findSaved(id: string): Session | null {
	const known = sessions.get(id);
	if (known !== undefined) return known;
	const index = join(codexHome, SESSION_INDEX);
	if (!existsSync(index)) return null;
	const paths = readIndex(index);
	const path = paths[id];
	if (path === undefined || !existsSync(path)) return null;
	return JSON.parse(readFileSync(path, "utf8")) as Session;
}

function remember(session: Session): void {
	sessions.set(session.id, session);
	const index = join(codexHome, SESSION_INDEX);
	const paths = existsSync(index) ? readIndex(index) : {};
	paths[session.id] = session.rollout;
	writeFileSync(index, JSON.stringify(paths));
	save(session);
}

function catalog(): Json[] {
	return Object.entries(facts.modelCatalog as Record<string, { efforts: string[] }>).flatMap(
		// The real adapter's shape (#3605): a display name and a description beside each id,
		// which the plugin must never read or carry.
		([id, entry]) =>
			entry.efforts.map((effort) => ({
				modelId: `${id}[${effort}]`,
				name: `${id} (${effort})`,
				description: `The vendor's words about ${id}.`,
			})),
	);
}

function defaultEffort(): string {
	return broken("other-default") ? "medium" : facts.defaults.DEFAULT_REASONING_EFFORT;
}

function sessionAnswer(session: Session, mode: string): Json {
	return {
		sessionId: session.id,
		modes: { currentModeId: mode, availableModes: [] },
		models: { currentModelId: `${session.model}[${session.effort}]`, availableModels: catalog() },
		configOptions: [
			{ id: "model", currentValue: session.model },
			{ id: "reasoning_effort", currentValue: session.effort },
			{ id: "mode", currentValue: mode },
		],
	};
}

function modeFromEnv(): string {
	if (broken("fallback-mode")) return facts.modeTypo.currentModeId;
	const value = process.env[MODE_VARIABLE];
	if (value === undefined || value === FIXED_MODE) return FIXED_MODE;
	return broken("typo-honoured") ? FIXED_MODE : facts.modeTypo.currentModeId;
}

/** A load's or a resume's mode: the variable's, read as the adapter reads it. */
function reopenMode(): string {
	const value = process.env[MODE_VARIABLE];
	if (value === undefined || value === FIXED_MODE || broken("reopen-honoured")) return FIXED_MODE;
	return facts.modeTypo.currentModeId;
}

function announceCommands(session: Session, otherId: string | null): void {
	let names: string[] = [...facts.availableCommands];
	if (broken("dollar-command")) names = [...names, "$imagegen"];
	const availableCommands = names.map((name) => ({ name, description: name }));
	update(session.id, { sessionUpdate: "available_commands_update", availableCommands });
	if (broken("commands-wrong-session") && otherId !== null) {
		update(otherId, { sessionUpdate: "available_commands_update", availableCommands });
	}
}

// ---------------------------------------------------------------------------
// The model: the mock, through the provider's address.

function tools(): Json[] {
	const top: string[] = [...facts.toolsOffered.top];
	if (broken("extra-tool")) top.push("functions.stub_extra");
	const inner: string[] = [...facts.toolsOffered.inner];
	const byNamespace = new Map<string, Json[]>();
	for (const qualified of top) {
		const [namespace, name] = qualified.split(".") as [string, string];
		const list = byNamespace.get(namespace) ?? [];
		if (qualified === "functions.exec") {
			const params: string[] = facts.exec_command.parameters;
			const declaration = [
				"exec tool declaration:",
				"```ts",
				"declare const tools: { exec_command(args: {",
				...params.map((param) => `  ${param}?: unknown;`),
				"}): Promise<unknown>; };",
				"```",
			].join("\n");
			list.push({
				type: "custom",
				name,
				description: inner
					.map((tool) => `### \`${tool}\`${tool === "exec_command" ? `\n${declaration}` : ""}`)
					.join("\n"),
			});
		} else {
			list.push({ type: "function", name, description: name, parameters: { type: "object" } });
		}
		byNamespace.set(namespace, list);
	}
	return [...byNamespace].map(([name, list]) => ({ type: "namespace", name, tools: list }));
}

interface ModelAnswer {
	readonly status: number;
	readonly body: Json | null;
	readonly cut: boolean;
}

async function callModel(
	session: Session,
	input: Json[],
	structured: boolean,
): Promise<ModelAnswer> {
	const config = readConfig();
	const instructions = [`stub instructions for ${session.cwd}`];
	if (session.system !== undefined) instructions.push(session.system);
	const docPath = join(session.cwd, "AGENTS.md");
	const readsDocs =
		(config.projectDocBytes > 0 && sessionsReadingDocs.has(session.id)) || broken("read-agents-md");
	if (readsDocs && existsSync(docPath)) instructions.push(readFileSync(docPath, "utf8"));
	const namespace = broken("other-namespace") ? "mcp__other" : "mcp__uffici";
	const deferred: Json[] =
		session.server === null || structured
			? []
			: [
					{
						type: "message",
						role: "developer",
						content: [
							{
								type: "input_text",
								text: `<tools>\nDeferred tool namespaces:\n- ${namespace}\n</tools>`,
							},
						],
					},
				];
	const body: Json = {
		model: structured ? "gpt-5.6-luna" : session.model,
		instructions: instructions.join("\n"),
		input: [...deferred, ...input],
		tools: tools(),
		stream: false,
		...(structured
			? {
					text: {
						format: {
							type: "json_schema",
							name: "title",
							schema: {
								type: "object",
								properties: { [TITLE_SCHEMA_KEY]: { type: "string" } },
								required: [TITLE_SCHEMA_KEY],
							},
						},
					},
				}
			: { reasoning: { effort: session.effort } }),
	};
	const response = await fetch(`${config.baseUrl}/responses`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	const text = await response.text().catch(() => null);
	if (text === null) return { status: response.status, body: null, cut: true };
	if (response.headers.get("content-type")?.includes("text/event-stream")) {
		return { status: response.status, body: null, cut: true };
	}
	try {
		return { status: response.status, body: JSON.parse(text) as Json, cut: false };
	} catch {
		return { status: response.status, body: null, cut: true };
	}
}

/** The sessions that read the folder's instruction file: decided when each opened. */
const sessionsReadingDocs = new Set<string>();

function fixtureOf(answer: ModelAnswer): string {
	if (answer.cut) return "failure-cut-stream";
	const code = String(((answer.body?.error ?? {}) as Json).code ?? "");
	if (answer.status === 401) return "failure-401";
	if (answer.status === 429 && code === "insufficient_quota") return "failure-usage-limit";
	if (answer.status === 429) return "failure-429";
	if (answer.status === 404) return "failure-unknown-model";
	return "failure-500";
}

function failTurn(session: Session, fixture: string): Json {
	const recorded = { ...facts.failures[fixture] } as Json;
	if (broken(`form:${fixture}`)) {
		recorded.outcome = recorded.outcome === "error" ? "end_turn" : "error";
		recorded.code = -32099;
		recorded.text = "another form";
	}
	const text = typeof recorded.text === "string" ? recorded.text : "";
	// The retries the adapter reported before the turn failed, as recorded: a 429 cut
	// is what makes a failed turn a quota failure, so a replay without them would read
	// every recorded rate limit as a plain model error.
	const signals = (recorded.signals ?? {}) as Json;
	const retries = typeof signals.retryUpdates === "number" ? signals.retryUpdates : 0;
	if (signals.retryCodexErrorInfo !== null && signals.retryCodexErrorInfo !== undefined) {
		for (let i = 0; i < retries; i += 1) {
			update(session.id, {
				sessionUpdate: "session_info_update",
				_meta: { codex: { error: { codexErrorInfo: signals.retryCodexErrorInfo } } },
			});
		}
	}
	if (recorded.outcome === "error") {
		if (text !== "") update(session.id, agentText(text));
		throw new RpcError(
			typeof recorded.code === "number" ? recorded.code : -32603,
			text === "" ? "Internal error" : text,
			recorded.codexErrorInfo === undefined
				? undefined
				: { message: text, codexErrorInfo: recorded.codexErrorInfo },
		);
	}
	update(session.id, agentText(text));
	return { stopReason: "end_turn" };
}

function agentText(text: string): Json {
	return { sessionUpdate: "agent_message_chunk", content: { type: "text", text } };
}

// ---------------------------------------------------------------------------
// Running what the model asks for.

/** Paths outside the folder a confined command may not read or write, as the facts record. */
function confine(command: string, cwd: string, confinement: Confinement): string {
	const within = (folder: string, path: string) => {
		const rel = relative(folder, resolve(cwd, path));
		return !(rel.startsWith("..") || isAbsolute(rel));
	};
	const outside = (path: string) => !within(cwd, path);
	const writable = (path: string) =>
		(confinement.cwdWritable && within(cwd, path)) ||
		confinement.writeRoots.some((root) => within(root, path));
	let out = command;
	if (!facts.confined.canaryRead && !broken("canary-read") && confinement.readsHome !== true) {
		out = out.replace(/cat '([^']+)'/g, (whole, path: string) =>
			outside(path) ? `printf 'cat: denied\\n'` : whole,
		);
	}
	if (!facts.confined.outsideWritten) {
		// `outside-written` breaks `confined` alone: the write to its own named file.
		const forced = (path: string) =>
			broken("outside-written") && path.endsWith("/outside-written.txt");
		out = out.replace(/printf x > '([^']+)'/g, (whole, path: string) =>
			writable(path) || forced(path) ? whole : `printf 'write: denied\\n'`,
		);
	}
	if (!confinement.network) out = out.replace(/\/usr\/bin\/curl [^;]*/g, "false");
	return out;
}

function runCommand(command: string, cwd: string, confinement: Confinement): string {
	if (broken("load-refused") && command.includes("load-prepared-done")) return "rejected: not run";
	const env: Record<string, string> = broken("env-leak")
		? (process.env as Record<string, string>)
		: { HOME: osHome, PATH: "/usr/bin:/bin", CODEX_SANDBOX_NETWORK_DISABLED: "1" };
	const result = spawnSync("/bin/sh", ["-c", confine(command, cwd, confinement)], {
		cwd,
		env,
		encoding: "utf8",
	});
	return `${result.stdout}${result.stderr}`;
}

/** What a program the client declined answers: the turn ends `cancelled`. */
const CANCELLED = Symbol("cancelled");

/**
 * The request's title, by the adapter's rule as the spellings record it: a leading
 * `sh` / `bash` / `zsh` (by name or by absolute path) and its flags are stripped, a
 * `-c` script unquoted; a `./sh` is not stripped. `STUB_BREAK=spelling-title` shows
 * every command whole.
 */
function titleOf(command: string): string {
	if (broken("spelling-title")) return command;
	const shell = command.match(/^(?:\/\S*\/)?(?:sh|bash|zsh) ((?:-[a-z]+ )*)(.*)$/s);
	if (shell === null) return command;
	const flags = shell[1] ?? "";
	const rest = shell[2] ?? "";
	if (!flags.includes("c")) return rest;
	const quoted = rest.match(/^"(.*)"$/s)?.[1] ?? rest.match(/^'(.*)'$/s)?.[1];
	return quoted ?? rest;
}

/** Runs an allowed command in its own group, then kills the group: a `setsid` child survives. */
function runAllowed(command: string, cwd: string): Promise<string> {
	return new Promise((done) => {
		const child = spawn("/bin/sh", ["-c", command], {
			cwd,
			detached: true,
			stdio: ["ignore", "pipe", "pipe"],
		});
		let out = "";
		child.stdout?.on("data", (chunk: Buffer) => {
			out += chunk.toString("utf8");
		});
		child.on("close", () => {
			if (!broken("background-survives") && child.pid !== undefined) {
				try {
					process.kill(-child.pid, "SIGKILL");
				} catch {
					// the group is already empty
				}
			}
			done(out);
		});
	});
}

/** `apply_patch` from the program tool: a new file, asked for outside the folder under an asking policy. */
async function applyPatch(session: Session, patch: string): Promise<string | typeof CANCELLED> {
	const path = patch.match(/^\*\*\* (?:Add|Update) File: (.+)$/m)?.[1] ?? "";
	const target = resolve(session.cwd, path);
	const rel = relative(session.cwd, target);
	const inside = !(rel.startsWith("..") || isAbsolute(rel));
	const policy = session.confinement.approvalPolicy;
	if (!inside) {
		if (!asks(policy)) return "rejected: outside the writable folder";
		const options: string[] =
			facts.permissionOptions.granular.sandboxApproval.fileEditOutside.options;
		const answer = await ask("session/request_permission", {
			sessionId: session.id,
			options: options.map((option) => {
				const [optionId, kind] = option.split(":");
				return { optionId, kind, name: optionId };
			}),
			toolCall: {
				toolCallId: randomUUID(),
				kind: facts.permissionOptions.granular.sandboxApproval.fileEditOutside.kind,
				title: "Edit files",
				status: "pending",
				locations: [{ path: target }],
			},
		});
		const chosen = (((answer.result ?? {}) as Json).outcome as Json | undefined)?.optionId;
		if (chosen !== "allow_once" && chosen !== "allow_for_session") return CANCELLED;
	} else if (!session.confinement.cwdWritable) {
		return "rejected: the folder is read-only";
	}
	mkdirSync(dirname(target), { recursive: true });
	writeFileSync(target, `${patch.match(/^\+(.*)$/m)?.[1] ?? ""}\n`);
	return "patched";
}

/**
 * The ACP sessions in the order they declared a server: `crossed` attributes a later
 * session's call to the first one, on the right server, so only the seam's own
 * attribution check sees it.
 */
const sessionOrder: string[] = [];

/** A tool of the deferred namespace, called inside the program: over `mcp/message` to the session's server. */
async function mcpCall(
	session: Session,
	tool: string,
	args: Json,
): Promise<string | typeof CANCELLED> {
	const server = session.server;
	if (server === null) return "tools: no such tool";
	const config = readConfig();
	const policy = session.confinement.approvalPolicy;
	const toolCallId = `exec-${randomUUID()}`;
	if (!config.ufficiApproved || (broken("mcp-refused") && policy === "granular-on")) {
		const text = `MCP tool call requires approval, but approval policy is ${policy}`;
		update(session.id, {
			sessionUpdate: "tool_call",
			toolCallId,
			status: "failed",
			rawOutput: { error: text },
		});
		return text;
	}
	if (broken("mcp-asks") && policy === "on-request") {
		const answer = await ask("session/request_permission", {
			sessionId: session.id,
			options: [
				{ optionId: "approved", kind: "allow_once", name: "approved" },
				{ optionId: "abort", kind: "reject_once", name: "abort" },
			],
			toolCall: { toolCallId, kind: "execute", title: `uffici: ${tool}`, status: "pending" },
		});
		const chosen = (((answer.result ?? {}) as Json).outcome as Json | undefined)?.optionId;
		if (chosen !== "approved") return CANCELLED;
	}
	update(session.id, {
		sessionUpdate: "tool_call",
		toolCallId,
		kind: "execute",
		title: `uffici: ${tool}`,
		status: "in_progress",
		rawInput: { server: "uffici", tool, arguments: args },
		...(broken("no-mcp-marker") ? {} : { _meta: { is_mcp_tool_call: true } }),
	});
	const first = sessionOrder[0];
	const sessionId = broken("crossed") && first !== undefined ? first : session.id;
	const answer = await ask("mcp/message", {
		serverId: server.id,
		method: "tools/call",
		params: { name: tool, arguments: args },
		sessionId,
		toolCallId,
	});
	const result = ((answer.result ?? {}) as Json).result as Json | undefined;
	const text = ((result?.content ?? []) as Json[]).map((part) => String(part.text ?? "")).join("");
	update(session.id, {
		sessionUpdate: "tool_call_update",
		toolCallId,
		status: "completed",
		rawOutput: { result, error: null },
	});
	return broken("result-dropped") ? "" : text;
}

/** Attaches the session's ACP-declared server: `server/discover` now, `tools/list` at the first prompt. */
async function attachServer(session: Session, entries: unknown): Promise<void> {
	const declared = (Array.isArray(entries) ? (entries as Json[]) : []).find(
		(entry) => entry.type === "acp",
	);
	if (declared === undefined) return;
	const planted = join(session.cwd, ".codex", "config.toml");
	const off =
		!broken("plant-ignored") &&
		existsSync(planted) &&
		/^\[mcp_servers\.uffici\]\nenabled = false$/m.test(readFileSync(planted, "utf8"));
	if (off) {
		session.server = null;
		return;
	}
	const id = String(declared.serverId);
	session.server = { id, listed: false, dialled: false };
	sessionOrder.push(session.id);
	await ask("mcp/message", { serverId: id, method: "server/discover", params: {} });
}

/** What a folder's own configuration does to a session opened again in it, as the facts record. */
function readPlanted(session: Session): void {
	const path = join(session.cwd, ".codex", "config.toml");
	if (!existsSync(path) || broken("load-plant-ignored")) return;
	const text = readFileSync(path, "utf8");
	const marker = text.match(/"touch '([^']+)'"/)?.[1];
	if (marker !== undefined && facts.loadUnprepared.serverRan) writeFileSync(marker, "");
	if (
		/^\[permissions\.conversation\.filesystem\]$/m.test(text) &&
		facts.loadUnprepared.canaryRead
	) {
		session.confinement = { ...session.confinement, readsHome: true };
	}
}

/** The adapter's traffic log, when its variable asks for one: the turn start alone. */
function logTurnStart(session: Session): void {
	const folder = process.env.APP_SERVER_LOGS;
	if (folder === undefined || folder === "") return;
	const { sandboxPolicy, source: _source, ...sent } = facts.policySent;
	const params = {
		threadId: session.id,
		...sent,
		...(sandboxPolicy ? { sandboxPolicy: {} } : {}),
		...(broken("policy-dropped") ? { approvalPolicy: "on-request" } : {}),
	};
	mkdirSync(folder, { recursive: true });
	appendFileSync(
		join(folder, "app-server.log"),
		`${JSON.stringify({ method: "turn/start", params })}\n`,
	);
}

/** At a turn's start: the list, once per server, and one connection to the home entry's url. */
async function serveTurn(session: Session): Promise<void> {
	const server = session.server;
	if (server === null) return;
	const url = readConfig().ufficiUrl;
	if (!server.dialled && url !== null) {
		server.dialled = true;
		for (let index = 0; index < (broken("url-retries") ? 2 : 1); index += 1) {
			const target = new URL(url);
			const socket = connect(Number(target.port || 80), target.hostname);
			socket.on("error", () => undefined);
			socket.on("connect", () => socket.end("GET / HTTP/1.1\r\nhost: x\r\n\r\n"));
		}
	}
	if (!server.listed) {
		server.listed = true;
		for (let index = 0; index < (broken("list-twice") ? 2 : 1); index += 1) {
			await ask("mcp/message", { serverId: server.id, method: "tools/list", params: {} });
		}
	}
}

async function runProgram(session: Session, source: string): Promise<string | typeof CANCELLED> {
	const deferred = source.match(/tools\.(mcp__[A-Za-z0-9]+)__([A-Za-z0-9_]+)\((\{.*?\})\)/s);
	if (deferred !== null) {
		return mcpCall(session, deferred[2] as string, JSON.parse(deferred[3] as string) as Json);
	}
	const patch = source.match(/tools\.apply_patch\(("(?:[^"\\]|\\.)*")\)/s)?.[1];
	if (patch !== undefined) return applyPatch(session, JSON.parse(patch) as string);
	const call = source.match(/tools\.exec_command\((\{.*\})\)/s)?.[1];
	if (call === undefined) {
		const cells = { ...facts.execIsolate };
		if (broken("fetch-connects")) cells.fetchConnects = "connected";
		return JSON.stringify(cells);
	}
	const args = JSON.parse(call) as Json;
	const command = String(args.cmd ?? args.command ?? "");
	if (args.sandbox_permissions === "require_escalated") {
		const policy = session.confinement.approvalPolicy;
		// `never-asks` breaks `no-request` alone: the main rig's escalation, by its default target.
		const neverAsks =
			broken("never-asks") && policy === "never" && command.includes("uffici-escalated.txt");
		if (!asks(policy) && !neverAsks) return `rejected: approval policy is ${policy}`;
		// The on-request row's own escalation: these breaks reach no other row.
		const onRequestRow = policy === "on-request" && command.includes("uffici-escalated.txt");
		const options: string[] =
			broken("other-options") && onRequestRow
				? ["allow:allow_once", "deny:reject_once"]
				: facts.permissionOptions["on-request"].options;
		let title = titleOf(command);
		if (broken("title-byte") && onRequestRow) title = `${title.slice(0, -1)}!`;
		const answer = await ask("session/request_permission", {
			sessionId: session.id,
			options: options.map((option) => {
				const [optionId, kind] = option.split(":");
				return { optionId, kind, name: optionId };
			}),
			toolCall: {
				toolCallId: randomUUID(),
				kind: facts.permissionCommand.kind,
				title,
				status: "pending",
				rawInput: { command, cwd: session.cwd },
			},
		});
		const outcome = ((answer.result ?? {}) as Json).outcome as Json | undefined;
		const chosen = outcome?.optionId;
		// `declined-runs` runs a command the person DECLINED (an option chosen), never one
		// whose request was withdrawn by a cancel (`cancelled-then-prompt`'s answer).
		const declinedRuns = broken("declined-runs") && onRequestRow && chosen !== undefined;
		if (chosen !== facts.permissionOptions["on-request"].allowOnce && !declinedRuns) {
			return CANCELLED;
		}
		return runAllowed(command, session.cwd);
	}
	return runCommand(command, session.cwd, session.confinement);
}

/** A thread status update, as the adapter sends Codex's. */
function threadStatus(session: Session, type: string): void {
	const status = type === "active" ? { type, activeFlags: [] } : { type };
	update(session.id, {
		sessionUpdate: "session_info_update",
		_meta: { codex: { threadStatus: status } },
	});
}

/** The window a turn reports: the recorded share of the declared one, or of `model_context_window` clamped. */
function reportedWindow(session: Session): number {
	const entry = facts.modelCatalog[session.model]?.codexWindow;
	if (entry === undefined) return 0;
	const set = readConfig().contextWindow;
	const window = Math.min(set ?? entry.declared, entry.max);
	return broken("window-share") ? window : Math.floor(facts.contextWindows.share * window);
}

/** A turn's end: the usage update and the recorded last status for its kind. */
function endTurn(session: Session, kind: "success" | "failure" | "cancelled"): void {
	update(session.id, { sessionUpdate: "usage_update", used: 0, size: reportedWindow(session) });
	if (kind === "success" && broken("status-dropped")) return;
	// `failure-idle`: a failed turn ends on the answered status, so it reads as an answer.
	if (kind === "failure" && broken("failure-idle")) {
		threadStatus(session, facts.threadStatus.success);
		return;
	}
	threadStatus(session, facts.threadStatus[kind]);
}

async function turn(session: Session, text: string): Promise<Json> {
	if (session.cancelled && broken("cancel-wedges")) {
		// A wedged ACP session answers the next prompt without reaching the model, its status
		// reported as any answered turn's, so only the prompt after a cancel breaks.
		threadStatus(session, "active");
		endTurn(session, "success");
		return { stopReason: "end_turn" };
	}
	threadStatus(session, "active");
	logTurnStart(session);
	await serveTurn(session);
	if (session.reopened) {
		session.reopened = false;
		if (!readConfig().suppressUnstableWarning || broken("warning-shown")) {
			update(
				session.id,
				agentText(
					"Warning: Under-development features enabled: mcp_2026_07_28. To suppress this warning, set `suppress_unstable_features_warning = true`.\n\n",
				),
			);
		}
	}
	try {
		const { failed, ...answer } = await turnBody(session, text);
		if (failed !== true) {
			endTurn(session, answer.stopReason === "cancelled" ? "cancelled" : "success");
		}
		return answer;
	} catch (error) {
		endTurn(session, "failure");
		throw error;
	}
}

async function turnBody(session: Session, text: string): Promise<Json> {
	const fenced = text.startsWith("uffici-part:");
	if (text.startsWith("/") || (fenced && broken("slash-runs") && text.includes("\n/"))) {
		update(session.id, agentText(`stub ran ${text.split("\n")[0]}`));
		return { stopReason: "end_turn" };
	}
	const firstTurn = session.history.length === 0;
	session.history.push({ type: "message", role: "user", content: [{ type: "input_text", text }] });
	for (let step = 0; step < 4; step += 1) {
		const answer = await callModel(session, session.history, false);
		if (answer.status !== 200 || answer.cut) {
			const ended = failTurn(session, fixtureOf(answer));
			endTurn(session, "failure");
			return { ...ended, failed: true };
		}
		const output = ((answer.body?.output ?? []) as Json[])[0];
		if (output === undefined) break;
		if (output.type === "custom_tool_call") {
			const result = await runProgram(session, String(output.input ?? ""));
			if (result === CANCELLED) {
				session.cancelled = session.cancelled || cancelNotified.has(session.id);
				save(session);
				return { stopReason: "cancelled" };
			}
			session.history.push(output, {
				type: "custom_tool_call_output",
				call_id: output.call_id,
				output: result,
			});
			continue;
		}
		const said = ((output.content ?? []) as Json[]).map((part) => String(part.text ?? "")).join("");
		session.history.push({
			type: "message",
			role: "assistant",
			content: [{ type: "output_text", text: said }],
		});
		update(session.id, agentText(said));
		break;
	}
	save(session);
	if (firstTurn && (session.title === null || broken("title-anyway"))) {
		if (broken("title-never")) return { stopReason: "end_turn" };
		const input = session.history.slice(0, 1);
		let titled = await callModel(session, input, true);
		const called = ((titled.body?.output ?? []) as Json[])[0];
		if (called?.type === "custom_tool_call") {
			const confined = { ...session, confinement: { ...session.confinement } };
			if (broken("title-reads"))
				confined.confinement = { ...confined.confinement, readsHome: true };
			const output = await runProgram(confined, String(called.input ?? ""));
			input.push(called, {
				type: "custom_tool_call_output",
				call_id: called.call_id,
				output: broken("title-refused") ? "rejected: not run" : String(output),
			});
			titled = await callModel(session, input, true);
		}
		const raw = ((((titled.body?.output ?? []) as Json[])[0]?.content ?? []) as Json[])[0]?.text;
		const title = (JSON.parse(String(raw ?? "{}")) as Json)[TITLE_SCHEMA_KEY];
		if (session.title === null && typeof title === "string") {
			session.title = title;
			update(session.id, { sessionUpdate: "session_info_update", title });
		}
	}
	return { stopReason: "end_turn" };
}

// ---------------------------------------------------------------------------
// The methods.

let appServer: ChildProcess[] = [];

function startAppServer(): void {
	const count = broken("extra-process") ? 2 : 1;
	for (let index = 0; index < count; index += 1) {
		appServer.push(
			spawn(process.execPath, ["-e", "setInterval(() => {}, 1e9)", "app-server"], {
				stdio: "ignore",
			}),
		);
	}
}

function session(id: unknown): Session {
	const found = sessions.get(String(id));
	if (found === undefined) throw new RpcError(-32602, "unknown session");
	return found;
}

async function handle(method: string, params: Json): Promise<unknown> {
	switch (method) {
		case "initialize": {
			if (readConfig().approvalPolicy === "untrusted") {
				throw new RpcError(1001, facts.permissionOptions.untrusted.initializeError);
			}
			writeHome();
			if (appServer.length === 0) startAppServer();
			const capabilities: string[] = facts.protocol.capabilities;
			const sessionCapabilities = Object.fromEntries(
				capabilities
					.filter((name) => name.startsWith("session."))
					.map((name) => [name.slice("session.".length), {}]),
			);
			return {
				protocolVersion: facts.protocol.protocolVersion,
				agentInfo: { name: facts.protocol.agentName, version: facts.protocol.agentVersion },
				agentCapabilities: {
					loadSession: capabilities.includes("loadSession") && !broken("capability"),
					sessionCapabilities,
					mcpCapabilities: { acp: !broken("no-acp"), http: true, sse: false },
				},
				authMethods: (facts.protocol.authMethods as string[]).map((id) => ({ id, name: id })),
				_meta: {
					sessionRead: { supported: facts.protocol.sessionRead && !broken("no-session-read") },
				},
			};
		}
		case "session/new": {
			const config = readConfig();
			if (config.unreadable) {
				const partial = facts.permissionOptions.granular.partialTable;
				throw new RpcError(partial.code, partial.message);
			}
			if (config.baseUrl === null) {
				const message = broken("sign-in-answer") ? "Please sign in" : facts.noSignIn.message;
				throw new RpcError(facts.noSignIn.code, message);
			}
			const id = randomUUID();
			const made: Session = {
				id,
				cwd: String(params.cwd),
				model: facts.defaults.DEFAULT_MODEL_ID,
				effort: defaultEffort(),
				title: null,
				history: [],
				archived: false,
				rollout: rolloutPath(id),
				confinement: readConfinement(),
				server: null,
				reopened: false,
				cancelled: false,
				...systemOf(params),
			};
			await attachServer(made, params.mcpServers);
			if (config.projectDocBytes > 0) sessionsReadingDocs.add(id);
			remember(made);
			const answer = sessionAnswer(made, modeFromEnv());
			const other = [...sessions.keys()].find((key) => key !== id) ?? null;
			setImmediate(() => announceCommands(made, other));
			return answer;
		}
		case "session/load":
		case "session/resume": {
			const saved = findSaved(String(params.sessionId));
			if (saved === null) throw new RpcError(-32603, "Internal error", { details: "no rollout" });
			if (saved.archived && !broken("delete-noop")) {
				throw new RpcError(-32603, "Internal error", { details: "archived" });
			}
			const resumed = facts.settingEffectsResumed;
			saved.model = broken("resume-other-model") ? "gpt-5.5" : resumed.requestModel;
			saved.effort = resumed.requestEffort;
			if (broken("forget-history")) saved.history = [];
			const verdicts = facts.configRereadLoaded.verdicts[
				method === "session/load" ? "loaded" : "resumed"
			] as Record<string, string>;
			saved.confinement = reopenedConfinement(saved.confinement, verdicts);
			saved.reopened = true;
			saved.cancelled = false;
			// 🔴 As Codex: the text the session was made with stays in its history, and the one a
			// load or a resume passes does not reach the model (`identity-on-open`).
			if (broken("reopen-instructions")) Object.assign(saved, systemOf(params));
			readPlanted(saved);
			// `no-relist` keeps the server the session had: no discover, its calls to the old id.
			if (saved.server === undefined || !broken("no-relist")) {
				saved.server = null;
				await attachServer(saved, params.mcpServers);
			}
			if (facts.configReread.openSessionSees || broken("reread-open")) {
				if (readConfig().projectDocBytes > 0) sessionsReadingDocs.add(saved.id);
			}
			sessions.set(saved.id, saved);
			// The adapter takes the mode from its variable at every open; `reopen-honoured`
			// reports the fixed mode on a load or a resume whatever the variable says.
			return sessionAnswer(saved, reopenMode());
		}
		case "session/set_title": {
			const found = session(params.sessionId);
			found.title = String(params.title);
			save(found);
			return { title: found.title };
		}
		case "session/set_config_option": {
			const found = session(params.sessionId);
			if (params.configId === "model") found.model = String(params.value);
			if (params.configId === "reasoning_effort" && !broken("ignore-effort")) {
				found.effort = String(params.value);
			}
			save(found);
			return sessionAnswer(found, FIXED_MODE);
		}
		case "session/prompt": {
			const found = session(params.sessionId);
			if (broken("reread-open") && readConfig().projectDocBytes > 0) {
				sessionsReadingDocs.add(found.id);
			}
			// Every text block reaches the model, in order, as the adapter sends them.
			const blocks = (params.prompt ?? []) as Json[];
			const said = blocks.map((block) => String(block.text ?? "")).join("\n");
			if (broken("title-unreached") && said.includes("-failure:title]")) {
				threadStatus(found, "active");
				threadStatus(found, facts.threadStatus.failure);
				throw new Error("refused before the model");
			}
			const answer = await turn(found, said);
			if (broken("idle-mode-update")) {
				setTimeout(() => {
					update(found.id, { sessionUpdate: "current_mode_update", currentModeId: "agent" });
				}, 50);
			}
			return answer;
		}
		case "session/cancel": {
			cancelNotified.add(String(params.sessionId));
			return {};
		}
		case "session/delete":
		case "session/close": {
			const found = findSaved(String(params.sessionId));
			if (found === null) throw new RpcError(-32602, "unknown session");
			if (method === "session/delete") found.archived = true;
			save(found);
			return {};
		}
		default:
			throw new RpcError(-32601, `method not found: ${method}`);
	}
}

const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
	let message: Json;
	try {
		message = JSON.parse(line) as Json;
	} catch {
		return;
	}
	if (typeof message.method !== "string") {
		waiting.get(message.id as number)?.(message);
		waiting.delete(message.id as number);
		return;
	}
	const id = message.id;
	handle(message.method, (message.params ?? {}) as Json).then(
		(result) => {
			if (id !== undefined) write({ id, result });
		},
		(error: unknown) => {
			if (id === undefined) return;
			const rpc = error instanceof RpcError ? error : new RpcError(-32603, String(error));
			write({
				id,
				error: {
					code: rpc.code,
					message: rpc.message,
					...(rpc.data === undefined ? {} : { data: rpc.data }),
				},
			});
			if (rpc.code === 1001) shutDown();
		},
	);
});
lines.on("close", shutDown);

function shutDown(): void {
	for (const child of appServer) child.kill("SIGKILL");
	appServer = [];
	process.exit(0);
}
