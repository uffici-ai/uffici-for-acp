/**
 * The multiplexer: the ONE process the core speaks ACP to, in front of one program
 * process per open session. The program confines itself, its own file tools included, to
 * the folder it was STARTED in, so each session gets its own process started in the
 * conversation's folder; the core sees one agent and never knows.
 *
 * It also translates the program's own dialect into the core's, so the core stays the
 * same for every harness:
 * - Uffici's tool server: the core declares it as an `acp` entry in `mcpServers`; the
 *   program takes it as `_meta["x.ai/mcp/servers"]` and asks for each MCP message with
 *   `_x.ai/mcp/sdk_call`, whose answer is a whole JSON-RPC response. The multiplexer
 *   carries each one as the core's `mcp/message`.
 * - The instructions and the agent: the program takes no `systemPrompt`; each open
 *   carries `_meta.agentProfile`, the agent definition the session runs as, whose prompt
 *   body is Uffici's instructions, appended to the program's own system prompt. The
 *   program keeps it with the session, so a load after a restart runs as the same agent.
 * - The mode: the program reports none over ACP. Every process is started always-approve
 *   (the sandbox is the boundary), so the multiplexer reports that mode on every open, and
 *   reports `ask` the moment the program says a session is not (`yolo: false`).
 *
 * It never reads the key: each process is started through a shell that reads the key
 * file into that process's own environment. Under a Grok plan it keeps the plan's
 * session instead (`plan-session.ts`, through `credential`): a token-only copy in a
 * process's home from just before its start until it answered its open.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { HOME_KEY_META } from "./session-options.ts";

/** The mode every process is started in, as the multiplexer reports it. */
export const ALWAYS_APPROVE_MODE = "always-approve";
/** The mode reported when the program says a session stopped approving on its own. */
export const ASK_MODE = "ask";
export const AVAILABLE_MODES = [
	{ id: ALWAYS_APPROVE_MODE, name: "Always approve" },
	{ id: ASK_MODE, name: "Ask" },
] as const;

/** The program's reverse request for one MCP message, and its tool-server key in `_meta`. */
export const SDK_CALL_METHOD = "_x.ai/mcp/sdk_call";
export const SERVERS_META_KEY = "x.ai/mcp/servers";
/** The `_meta` keys an open carries the agent and the question switch in. */
export const AGENT_PROFILE_KEY = "agentProfile";
export const ASK_USER_QUESTION_KEY = "askUserQuestion";
/** The program's own notification that carries a session's state, `yolo` among it. */
export const SESSIONS_CHANGED = "_x.ai/sessions/changed";

/** How long a closed session's process may take to exit before it is killed. */
export const CHILD_EXIT_GRACE_MS = 5_000;
/** How long an exited process's output may stay open before it counts as gone anyway. */
export const EXIT_DRAIN_MS = 1_000;

/** A conversation's temporary folder, inside its program home. */
export const TEMP_DIR = "tmp";

/** JSON-RPC codes the multiplexer answers with itself. */
export const INTERNAL_ERROR = -32603;
export const INVALID_PARAMS = -32602;

/** The methods that open a session, each in its own process. */
const OPENS = new Set(["session/new", "session/load", "session/resume"]);

/** The shell that reads the key into the program's environment: never this process's. */
export const LAUNCH_SCRIPT =
	'XAI_API_KEY="$(cat -- "$1")" || exit 30; export XAI_API_KEY; shift; exec "$@"';

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** One program process, as the multiplexer needs it. */
export interface ChildHandle {
	readonly stdin: Writable;
	readonly stdout: Readable;
	readonly stderr: Readable | null;
	kill(signal?: NodeJS.Signals): void;
	/** Resolves once the process exited. */
	readonly exited: Promise<void>;
}

export interface MuxOptions {
	/** Starts a program process in `cwd`, its home the one `homeKey` names. */
	readonly spawnChild: (cwd: string, homeKey: string) => ChildHandle;
	/** The folder the process that answers outside any session runs in. */
	readonly lobbyDir: string;
	/**
	 * The agent every session runs as: its tools, and what it never discovers. The
	 * session's instructions are added as its prompt body.
	 */
	readonly agentProfile: Readonly<Record<string, unknown>>;
	readonly input: Readable;
	readonly output: Writable;
	readonly errorOutput?: Writable;
	readonly graceMs?: number;
	/**
	 * A sign-in that must sit in a process's home while it opens (a Grok plan's session):
	 * planted before the process starts in the home `homeKey` names, removed once it answered its
	 * open or exited. Absent: the key reaches each process through its launch shell instead.
	 */
	readonly credential?: {
		plant(homeKey: string): Promise<void>;
		remove(homeKey: string): void;
	};
}

interface Child {
	readonly handle: ChildHandle;
	/** The conversation folder it was started for. */
	readonly cwd: string;
	/** What its home is named by: the conversation's, never only a shared folder's. */
	readonly homeKey: string;
	/** Requests the multiplexer sent this child, by the id it used, to the core's id. */
	readonly pending: Map<number, { coreId: unknown; method: string }>;
	nextId: number;
	readonly sessions: Set<string>;
	/** Sessions the program said stopped approving before their open was answered. */
	readonly notYolo: Set<string>;
	alive: boolean;
	/** Whether its input was closed: it takes no new request, and answers what it owes. */
	stopping: boolean;
	/** Whether this child answers a session, rather than the lobby. */
	readonly lobby: boolean;
	initialized: Promise<void> | undefined;
}

/**
 * Escapes text for the program's template renderer: the prompt body is rendered as a
 * template whose tags open with `${{`, `${%` and `${#`, and Uffici's instructions must
 * reach the model as written. The text is one raw block, and every `${%` in it, the
 * only opening that can end a raw block in any spelling, is printed by an expression
 * between two raw blocks.
 */
export function rawTemplateText(text: string): string {
	// biome-ignore lint/suspicious/noTemplateCurlyInString: the program's own template delimiter.
	const open = "${% raw %}";
	// biome-ignore lint/suspicious/noTemplateCurlyInString: the program's own template delimiter.
	const end = "${% endraw %}";
	return `${open}${text.replaceAll("${%", `${end}\${{ '\${%' }}${open}`)}${end}`;
}

/** The instructions an ACP `systemPrompt` carries, joined; `undefined` for none. */
export function instructionsText(systemPrompt: unknown): string | undefined {
	if (!isObject(systemPrompt) || !Array.isArray(systemPrompt.content)) return undefined;
	const parts = systemPrompt.content
		.filter((part): part is Json => isObject(part) && part.type === "text")
		.map((part) => (typeof part.text === "string" ? part.text : ""));
	const text = parts.join("\n\n");
	return text === "" ? undefined : text;
}

/**
 * An open's params in the program's dialect: the core's `acp` entries moved into the
 * program's own key, every other entry kept, and the instructions carried as the prompt
 * body of the agent the session runs as.
 */
export function translateOpenParams(params: Json, agentProfile: Readonly<Json>): Json {
	const servers = Array.isArray(params.mcpServers) ? params.mcpServers : [];
	const acp = servers.filter((entry) => isObject(entry) && entry.type === "acp") as Json[];
	const rest = servers.filter((entry) => !(isObject(entry) && entry.type === "acp"));
	const meta = isObject(params._meta) ? { ...params._meta } : {};
	// The multiplexer's own key: never the program's to read.
	delete meta[HOME_KEY_META];
	if (acp.length > 0) {
		meta[SERVERS_META_KEY] = acp.map((entry) => ({ name: entry.name, serverId: entry.serverId }));
	}
	const text = instructionsText(params.systemPrompt);
	meta[AGENT_PROFILE_KEY] = {
		...agentProfile,
		...(text === undefined ? {} : { promptBody: rawTemplateText(text) }),
	};
	// The program's own question tool: Uffici's question reaches the person its own way.
	meta[ASK_USER_QUESTION_KEY] = false;
	const { systemPrompt: _dropped, ...kept } = params;
	return { ...kept, mcpServers: rest, _meta: meta };
}

/** The program's `initialize` answer, with what the multiplexer adds on its behalf. */
export function translateInitialize(result: unknown): unknown {
	if (!isObject(result)) return result;
	const capabilities = isObject(result.agentCapabilities) ? result.agentCapabilities : {};
	const mcp = isObject(capabilities.mcpCapabilities) ? capabilities.mcpCapabilities : {};
	const session = isObject(capabilities.sessionCapabilities)
		? capabilities.sessionCapabilities
		: {};
	// The program names its version only in its own `_meta`; the plugin reads `agentInfo`.
	const meta = isObject(result._meta) ? result._meta : {};
	const agentInfo = isObject(result.agentInfo)
		? result.agentInfo
		: typeof meta.agentVersion === "string"
			? { name: "grok", version: meta.agentVersion }
			: undefined;
	return {
		...result,
		...(agentInfo === undefined ? {} : { agentInfo }),
		agentCapabilities: {
			...capabilities,
			mcpCapabilities: { ...mcp, acp: true },
			// The multiplexer stops a session's process on its close, whatever the program says.
			sessionCapabilities: { ...session, systemPrompt: {}, close: {} },
		},
	};
}

/**
 * An open's answer, with the mode every process is started in, or `ask` when the program
 * already said, before this answer, that the session does not approve on its own.
 */
export function translateOpen(result: unknown, notYolo = false): unknown {
	if (!isObject(result)) return result;
	const currentModeId = notYolo ? ASK_MODE : ALWAYS_APPROVE_MODE;
	return { ...result, modes: { currentModeId, availableModes: AVAILABLE_MODES } };
}

/** The sessions a `_x.ai/sessions/changed` says no longer approve on their own. */
export function sessionsNotYolo(params: unknown): string[] {
	if (!isObject(params) || !Array.isArray(params.upserted)) return [];
	return params.upserted
		.filter((entry): entry is Json => isObject(entry) && entry.yolo === false)
		.map((entry) => (typeof entry.sessionId === "string" ? entry.sessionId : entry.id))
		.filter((id): id is string => typeof id === "string");
}

export class Mux {
	private readonly children = new Set<Child>();
	private readonly bySession = new Map<string, Child>();
	/** Requests a child sent the core, by the id the multiplexer used, to the child's own. */
	private readonly reverse = new Map<number, { child: Child; childId: unknown; sdk?: unknown }>();
	private nextReverseId = 1;
	private lobby: Child | undefined;
	private initializeParams: Json | undefined;
	private ended = false;

	private readonly options: MuxOptions;

	constructor(options: MuxOptions) {
		this.options = options;
	}

	/** Reads the core's messages until its stream ends; then every child is stopped. */
	run(): Promise<void> {
		const lines = createInterface({
			input: this.options.input,
			crlfDelay: Number.POSITIVE_INFINITY,
		});
		lines.on("line", (line) => this.fromCore(line));
		return new Promise((resolve) => {
			lines.on("close", () => {
				void this.shutdown().then(resolve);
			});
		});
	}

	/** Stops every child: a closed stdin first, a kill after the grace. */
	async shutdown(): Promise<void> {
		this.ended = true;
		await Promise.all([...this.children].map((child) => this.stop(child)));
	}

	private toCore(message: Json): void {
		if (this.ended) return;
		this.options.output.write(`${JSON.stringify(message)}\n`);
	}

	private answerCore(id: unknown, error: { code: number; message: string }): void {
		this.toCore({ jsonrpc: "2.0", id, error });
	}

	private fromCore(line: string): void {
		let message: unknown;
		try {
			message = JSON.parse(line);
		} catch {
			return;
		}
		if (!isObject(message)) return;
		if (typeof message.method === "string") {
			void this.coreRequest(message, message.method).catch(() => {
				if ("id" in message)
					this.answerCore(message.id, { code: INTERNAL_ERROR, message: "agent unavailable" });
			});
			return;
		}
		if ("id" in message && typeof message.id === "number") this.coreAnswer(message.id, message);
	}

	/** A request or notification from the core, routed to the child that serves it. */
	private async coreRequest(message: Json, method: string): Promise<void> {
		const params = isObject(message.params) ? message.params : {};
		const isRequest = "id" in message;
		if (method === "initialize") {
			this.initializeParams = params;
			const lobby = await this.lobbyChild();
			// The lobby answers for the program and stops: no session ever runs in it.
			this.send(
				lobby,
				message,
				method,
				params,
				(result) => translateInitialize(result),
				undefined,
				() => {
					this.options.credential?.remove(lobby.homeKey);
					// No later request reaches a lobby on its way out: the next one starts another.
					if (this.lobby === lobby) this.lobby = undefined;
					void this.stop(lobby);
				},
			);
			return;
		}
		if (OPENS.has(method)) {
			if (typeof params.cwd !== "string" || params.cwd === "") {
				if (isRequest) this.answerCore(message.id, { code: INVALID_PARAMS, message: "no cwd" });
				return;
			}
			const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
			// A session already open in a process is answered there: never two for one session.
			const existing = sessionId === undefined ? undefined : this.bySession.get(sessionId);
			const child = existing ?? (await this.sessionChild(params.cwd, homeKeyOf(params)));
			this.send(
				child,
				message,
				method,
				translateOpenParams(params, this.options.agentProfile),
				(result) => {
					const id = sessionId ?? (isObject(result) ? result.sessionId : undefined);
					if (typeof id !== "string") return translateOpen(result);
					child.sessions.add(id);
					this.bySession.set(id, child);
					const notYolo = child.notYolo.delete(id);
					return translateOpen(result, notYolo);
				},
				() => {
					if (existing === undefined && child.sessions.size === 0) void this.stop(child);
				},
				// The program holds its sign-in in memory once open: nothing stays on disk for it.
				() => this.options.credential?.remove(child.homeKey),
			);
			return;
		}
		const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
		if (sessionId !== undefined) {
			const child = this.bySession.get(sessionId);
			if (child === undefined) {
				if (isRequest)
					this.answerCore(message.id, { code: INVALID_PARAMS, message: "Session not found" });
				return;
			}
			if (method === "session/close") {
				// The program has no close of its own: the session's process is the session, so the
				// multiplexer stops it and answers the close itself, once it has gone. A reopen that
				// came sooner would start a second process on the same home and session store.
				await this.forget(child, sessionId);
				if (isRequest) this.toCore({ jsonrpc: "2.0", id: message.id, result: {} });
				return;
			}
			this.send(child, message, method, params, (result) => result);
			return;
		}
		const lobby = await this.lobbyChild();
		// Whatever the lobby answered, its planted copy goes with the answer (#3972 review).
		this.send(
			lobby,
			message,
			method,
			params,
			(result) => result,
			undefined,
			() => this.options.credential?.remove(lobby.homeKey),
		);
	}

	/**
	 * Sends a core message to a child. A request's answer comes back through `map`; a
	 * failure answer through `failed`; `after` runs once the answer was relayed.
	 */
	private send(
		child: Child,
		message: Json,
		method: string,
		params: Json,
		map: (result: unknown) => unknown,
		failed?: () => void,
		after?: () => void,
	): void {
		if (!child.alive || child.stopping) {
			if ("id" in message)
				this.answerCore(message.id, { code: INTERNAL_ERROR, message: "agent exited" });
			return;
		}
		if (!("id" in message)) {
			this.write(child, { jsonrpc: "2.0", method, params });
			return;
		}
		const id = child.nextId++;
		child.pending.set(id, { coreId: message.id, method });
		this.mappers.set(child, this.mappers.get(child) ?? new Map());
		this.mappers
			.get(child)
			?.set(id, { map, ...(failed ? { failed } : {}), ...(after ? { after } : {}) });
		this.write(child, { jsonrpc: "2.0", id, method, params });
	}

	private readonly mappers = new Map<
		Child,
		Map<number, { map: (result: unknown) => unknown; failed?: () => void; after?: () => void }>
	>();

	private write(child: Child, message: Json): void {
		if (child.handle.stdin.writableEnded) return;
		child.handle.stdin.write(`${JSON.stringify(message)}\n`);
	}

	/** The core's answer to a request a child sent it, sent back to that child. */
	private coreAnswer(id: number, message: Json): void {
		const entry = this.reverse.get(id);
		if (entry === undefined) return;
		this.reverse.delete(id);
		if (!entry.child.alive) return;
		if (entry.sdk !== undefined) {
			// The program wants the MCP server's whole response; the core answered `{result}`
			// or `{error}` inside its own result.
			const answer = isObject(message.result) ? message.result : {};
			const inner =
				"error" in answer && isObject(answer.error)
					? { error: answer.error }
					: { result: "result" in answer ? answer.result : null };
			const failure = isObject(message.error) ? { error: message.error } : undefined;
			this.write(entry.child, {
				jsonrpc: "2.0",
				id: entry.childId,
				result: { jsonrpc: "2.0", id: entry.sdk, ...(failure ?? inner) },
			});
			return;
		}
		const { jsonrpc: _version, id: _id, ...rest } = message;
		this.write(entry.child, { jsonrpc: "2.0", id: entry.childId, ...rest });
	}

	/** A message from a child: an answer, a reverse request or a notification. */
	private fromChild(child: Child, line: string): void {
		let message: unknown;
		try {
			message = JSON.parse(line);
		} catch {
			return;
		}
		if (!isObject(message)) return;
		if (typeof message.method !== "string") {
			if (typeof message.id === "number") this.childAnswer(child, message.id, message);
			return;
		}
		const params = isObject(message.params) ? message.params : {};
		if ("id" in message) {
			this.childRequest(child, message.id, message.method, params);
			return;
		}
		if (message.method === SESSIONS_CHANGED) {
			for (const sessionId of sessionsNotYolo(params)) {
				const owner = this.bySession.get(sessionId);
				// Said before its open was answered: the answer reports it.
				if (owner === undefined) child.notYolo.add(sessionId);
				if (owner !== child) continue;
				this.toCore({
					jsonrpc: "2.0",
					method: "session/update",
					params: {
						sessionId,
						update: { sessionUpdate: "current_mode_update", currentModeId: ASK_MODE },
					},
				});
			}
		}
		// The program's own extension notifications stay here: the core speaks plain ACP.
		if (message.method.startsWith("_")) return;
		// A process on its way out, or one another process took the session from, speaks for
		// nobody: a late update would land in the next turn under the same session.
		const about = typeof params.sessionId === "string" ? params.sessionId : undefined;
		const owner = about === undefined ? undefined : this.bySession.get(about);
		if (child.stopping || (owner !== undefined && owner !== child)) return;
		this.toCore({ jsonrpc: "2.0", method: message.method, params });
	}

	private childAnswer(child: Child, id: number, message: Json): void {
		const pending = child.pending.get(id);
		if (pending === undefined) return;
		child.pending.delete(id);
		const mapper = this.mappers.get(child)?.get(id);
		this.mappers.get(child)?.delete(id);
		// A request the multiplexer made itself (a session process's initialize) is answered
		// to it alone: the core never asked.
		const own = pending.coreId === undefined;
		if ("error" in message) {
			mapper?.failed?.();
			if (!own) this.toCore({ jsonrpc: "2.0", id: pending.coreId, error: message.error });
		} else {
			const result = mapper === undefined ? message.result : mapper.map(message.result);
			if (!own) this.toCore({ jsonrpc: "2.0", id: pending.coreId, result });
		}
		mapper?.after?.();
	}

	private childRequest(child: Child, childId: unknown, method: string, params: Json): void {
		const id = this.nextReverseId++;
		if (method === SDK_CALL_METHOD) {
			const inner = isObject(params.message) ? params.message : {};
			const serverId = typeof params.serverId === "string" ? params.serverId : "";
			if (!("id" in inner)) {
				// A notification for the server: nothing in the core waits for one.
				this.write(child, { jsonrpc: "2.0", id: childId, result: null });
				return;
			}
			this.reverse.set(id, { child, childId, sdk: inner.id ?? null });
			this.toCore({
				jsonrpc: "2.0",
				id,
				method: "mcp/message",
				params: {
					serverId,
					method: inner.method,
					params: isObject(inner.params) ? inner.params : {},
				},
			});
			return;
		}
		this.reverse.set(id, { child, childId });
		this.toCore({ jsonrpc: "2.0", id, method, params });
	}

	private async lobbyChild(): Promise<Child> {
		if (this.lobby?.alive) return this.lobby;
		const starting = this.lobbyStarting;
		if (starting !== undefined) return starting;
		this.lobbyStarting = this.startLobby().finally(() => {
			this.lobbyStarting = undefined;
		});
		return this.lobbyStarting;
	}

	private lobbyStarting: Promise<Child> | undefined;

	private async startLobby(): Promise<Child> {
		mkdirSync(this.options.lobbyDir, { recursive: true, mode: 0o700 });
		await this.options.credential?.plant(this.options.lobbyDir);
		const child = this.startChild(this.options.lobbyDir, true);
		this.lobby = child;
		return child;
	}

	/** A new process for one session, started in its folder. */
	private async sessionChild(cwd: string, homeKey: string): Promise<Child> {
		// A process still stopping for this home holds its session store: the core sends a
		// stopped turn's close without waiting for it, so a reopen can arrive first.
		await Promise.all(
			[...this.children]
				.filter((other) => other.homeKey === homeKey && other.stopping)
				.map((other) => other.handle.exited),
		);
		await this.options.credential?.plant(homeKey);
		const child = this.startChild(cwd, false, homeKey);
		try {
			await this.initialize(child);
		} catch (error) {
			// A process that refused to initialize serves nothing: it never stays.
			await this.stop(child);
			throw error;
		}
		return child;
	}

	private startChild(cwd: string, lobby: boolean, homeKey: string = cwd): Child {
		const handle = this.options.spawnChild(cwd, homeKey);
		const child: Child = {
			handle,
			cwd,
			homeKey,
			pending: new Map(),
			nextId: 1,
			sessions: new Set(),
			notYolo: new Set(),
			alive: true,
			stopping: false,
			lobby,
			initialized: undefined,
		};
		this.children.add(child);
		createInterface({ input: handle.stdout, crlfDelay: Number.POSITIVE_INFINITY }).on(
			"line",
			(line) => this.fromChild(child, line),
		);
		if (handle.stderr !== null && this.options.errorOutput !== undefined) {
			handle.stderr.pipe(this.options.errorOutput, { end: false });
		}
		handle.stdin.on("error", () => undefined);
		void handle.exited.then(() => this.exited(child));
		return child;
	}

	/** A session's process is initialized like the lobby was, before its open is sent. */
	private initialize(child: Child): Promise<void> {
		child.initialized ??= new Promise<void>((resolve, reject) => {
			const id = child.nextId++;
			child.pending.set(id, { coreId: undefined, method: "initialize" });
			this.mappers.set(child, this.mappers.get(child) ?? new Map());
			// Its answer is the multiplexer's own: the core already has the lobby's.
			this.mappers.get(child)?.set(id, {
				map: (result) => {
					resolve();
					return result;
				},
				failed: () => reject(new Error("initialize refused")),
			});
			this.write(child, {
				jsonrpc: "2.0",
				id,
				method: "initialize",
				params: this.initializeParams ?? { protocolVersion: 1, clientCapabilities: {} },
			});
		});
		return child.initialized;
	}

	/** A session closed: its process is stopped once it serves none, and this waits for that. */
	private forget(child: Child, sessionId: string): Promise<void> {
		child.sessions.delete(sessionId);
		if (this.bySession.get(sessionId) === child) this.bySession.delete(sessionId);
		return !child.lobby && child.sessions.size === 0 ? this.stop(child) : Promise.resolve();
	}

	/** A child that exited: every request it owed is answered, its sessions are gone. */
	private exited(child: Child): void {
		child.alive = false;
		this.options.credential?.remove(child.homeKey);
		this.children.delete(child);
		if (this.lobby === child) this.lobby = undefined;
		for (const [id, pending] of child.pending) {
			this.mappers.get(child)?.get(id)?.failed?.();
			if (pending.coreId !== undefined) {
				this.answerCore(pending.coreId, { code: INTERNAL_ERROR, message: "agent exited" });
			}
		}
		child.pending.clear();
		this.mappers.delete(child);
		for (const sessionId of child.sessions) {
			if (this.bySession.get(sessionId) === child) this.bySession.delete(sessionId);
		}
		child.sessions.clear();
		for (const [id, entry] of this.reverse) if (entry.child === child) this.reverse.delete(id);
	}

	private async stop(child: Child): Promise<void> {
		if (!child.alive) return;
		child.stopping = true;
		child.handle.stdin.end();
		const timer = setTimeout(
			() => child.handle.kill("SIGKILL"),
			this.options.graceMs ?? CHILD_EXIT_GRACE_MS,
		);
		await child.handle.exited;
		clearTimeout(timer);
	}
}

/**
 * The key a session's home is named by: the plugin's `HOME_KEY_META` when it sent a usable
 * one, else the folder (a session opened by anything else).
 */
export function homeKeyOf(params: Json): string {
	const meta = isObject(params._meta) ? params._meta : {};
	const key = meta[HOME_KEY_META];
	return typeof key === "string" && key !== "" && key.length <= 4096 ? key : String(params.cwd);
}

/**
 * Starts the program through the shell that reads the key into its own environment, with
 * the program's home `homeFor` answers for the home key: one per conversation, so a
 * session can read no other conversation's session store, a task's in its tree's shared
 * folder included.
 */
export function spawnProgram(input: {
	readonly program: string;
	/** The key file its launch shell reads; `null` under a plan, whose session is planted instead. */
	readonly keyFile: string | null;
	readonly env: Readonly<Record<string, string>>;
	readonly homeFor: (homeKey: string) => string;
}): MuxOptions["spawnChild"] {
	return (cwd, homeKey) => {
		const home = input.homeFor(homeKey);
		// The conversation's own temporary folder: the shared ones are denied (`SHARED_TEMP_DIRS`).
		const tmp = join(home, TEMP_DIR);
		mkdirSync(tmp, { recursive: true, mode: 0o700 });
		const env: Record<string, string> = { ...input.env, GROK_HOME: home, TMPDIR: tmp };
		const programArgs = ["--no-auto-update", "agent", "--always-approve", "stdio"];
		const child: ChildProcess =
			input.keyFile === null
				? spawn(input.program, programArgs, { cwd, env, stdio: ["pipe", "pipe", "pipe"] })
				: spawn(
						"/bin/sh",
						["-c", LAUNCH_SCRIPT, "sh", input.keyFile, input.program, ...programArgs],
						{ cwd, env, stdio: ["pipe", "pipe", "pipe"] },
					);
		// `close`, not `exit`: the last answer on stdout is read before the process counts as gone.
		// A command the program left running can hold its output open, so `close` may never
		// come: past `EXIT_DRAIN_MS` after the exit, the process counts as gone anyway.
		const exited = new Promise<void>((resolve) => {
			child.on("close", () => resolve());
			child.on("error", () => resolve());
			child.on("exit", () => setTimeout(resolve, EXIT_DRAIN_MS).unref());
		});
		return {
			stdin: child.stdin as Writable,
			stdout: child.stdout as Readable,
			stderr: child.stderr,
			kill: (signal) => {
				child.kill(signal);
			},
			exited,
		};
	};
}
