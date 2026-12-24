/**
 * The core's ACP tests' rig: the scripted agent (a real process speaking ACP on its
 * stdio), #3257's companion stand-in, and a scripted harness package whose members
 * each test sets — with the AcpClient and the TurnRunner between them.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { AcpClient, type AcpClientOptions } from "../../src/acp/client.ts";
import { TurnRunner, type TurnRunnerOptions } from "../../src/acp/turns.ts";
import type { AgentCommand, HarnessPackage } from "../../src/harness-package.ts";
import { SESSION_MAP_FILE, SessionStore, type StoreIo } from "../../src/sessions/store.ts";
import type { ToolTransport } from "../../src/tools/transport.ts";
import { Rig, until } from "./client-rig.ts";
import { testPackage } from "./test-package.ts";

const AGENT = fileURLToPath(new URL("./scripted-agent.ts", import.meta.url));

export type Message = Record<string, unknown>;

export interface AgentAction {
	readonly result?: unknown;
	readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown };
	readonly hang?: boolean;
	readonly manual?: boolean;
	readonly steps?: readonly Record<string, unknown>[];
	readonly stop?: string;
}

/** One record of what an agent process received, in order across every process. */
export interface Received {
	readonly instance: number;
	readonly message: Message;
}

export class ScriptedAgent {
	readonly received: Received[] = [];
	readonly pids: number[] = [];
	readonly children: number[] = [];
	private readonly sockets: Socket[] = [];
	private readonly persistent: Record<string, AgentAction> = {};
	private readonly queued: Record<string, AgentAction[]> = {};
	exitAtStart = false;
	ignoreTerm = false;
	private behaveSeq = 0;
	/**
	 * `behave` commands not acknowledged yet, by sequence, each with the socket it went to:
	 * a socket's close releases only its own, so an old process exiting after a restart
	 * never releases a wait the new process has not answered.
	 */
	private readonly behaving = new Map<number, { socket: Socket; resolve: () => void }>();

	private constructor(
		private readonly server: Server,
		private readonly dir: string,
		readonly path: string,
	) {}

	static async start(): Promise<ScriptedAgent> {
		const dir = mkdtempSync(join(tmpdir(), "acp-"));
		const path = join(dir, "control.sock");
		let agent: ScriptedAgent | undefined;
		const server = createServer((socket) => agent?.attach(socket));
		await new Promise<void>((resolve) => server.listen(path, resolve));
		agent = new ScriptedAgent(server, dir, path);
		return agent;
	}

	private attach(socket: Socket): void {
		const instance = this.sockets.length;
		this.sockets.push(socket);
		let buffer = "";
		socket.setEncoding("utf8");
		socket.on("error", () => undefined);
		socket.on("data", (chunk: string) => {
			buffer += chunk;
			for (;;) {
				const newline = buffer.indexOf("\n");
				if (newline < 0) break;
				const event = JSON.parse(buffer.slice(0, newline)) as Message;
				buffer = buffer.slice(newline + 1);
				if (event.type === "hello") {
					this.pids.push(event.pid as number);
					socket.write(
						`${JSON.stringify({
							type: "config",
							persistent: this.persistent,
							queued: this.queued,
							exitAtStart: this.exitAtStart,
						})}\n`,
					);
					for (const key of Object.keys(this.queued)) delete this.queued[key];
				} else if (event.type === "received") {
					this.received.push({ instance, message: event.message as Message });
				} else if (event.type === "child") {
					this.children.push(event.pid as number);
				} else if (event.type === "behaved") {
					const seq = event.seq as number;
					this.behaving.get(seq)?.resolve();
					this.behaving.delete(seq);
				}
			}
		});
		// A process that goes away acknowledges nothing more: never leave a test waiting.
		socket.on("close", () => {
			for (const [seq, wait] of this.behaving) {
				if (wait.socket !== socket) continue;
				wait.resolve();
				this.behaving.delete(seq);
			}
		});
	}

	/** The command a package's `start` answers. */
	command(): AgentCommand {
		return {
			command: process.execPath,
			args: [AGENT],
			env: {
				SCRIPTED_CONTROL: this.path,
				...(this.ignoreTerm ? { SCRIPTED_IGNORE_TERM: "1" } : {}),
			},
		};
	}

	private get current(): Socket | undefined {
		return this.sockets.at(-1);
	}

	/**
	 * Sets how the agent answers `method`: every time, or once (queued, in order). Resolves
	 * once the running process has applied it: the command travels on the control socket
	 * and the client's requests on stdio, so without the wait a request sent next can reach
	 * the agent first (the #3448 CI flake). With no process yet, the setting rides the
	 * `config` the next one is sent at its hello, and this resolves at once.
	 */
	behave(method: string, action: AgentAction, once = false): Promise<void> {
		if (once) {
			const list = this.queued[method] ?? [];
			list.push(action);
			this.queued[method] = list;
		} else this.persistent[method] = action;
		const current = this.current;
		if (current === undefined) return Promise.resolve();
		if (once) this.queued[method]?.pop();
		if (current.destroyed) return Promise.resolve();
		const seq = ++this.behaveSeq;
		const applied = new Promise<void>((resolve) =>
			this.behaving.set(seq, { socket: current, resolve }),
		);
		current.write(`${JSON.stringify({ type: "behave", method, action, once, seq })}\n`);
		return applied;
	}

	/** Writes a raw message from the current agent process to the client. */
	send(message: Message): void {
		this.current?.write(`${JSON.stringify({ type: "send", message })}\n`);
	}

	go(): void {
		this.current?.write(`${JSON.stringify({ type: "go" })}\n`);
	}

	spawnChild(): void {
		this.current?.write(`${JSON.stringify({ type: "child" })}\n`);
	}

	exit(code = 0): void {
		this.current?.write(`${JSON.stringify({ type: "exit", code })}\n`);
	}

	/** The session id of the `index`th prompt received. */
	promptSession(index: number): string {
		const params = this.calls("session/prompt")[index]?.params as
			| { sessionId?: string }
			| undefined;
		return params?.sessionId ?? "";
	}

	/** Every request or notification received with this method. */
	calls(method: string): Message[] {
		return this.received
			.filter((record) => record.message.method === method)
			.map((record) => record.message);
	}

	/** The methods received, in order, filtered to `methods`. */
	order(methods: readonly string[]): string[] {
		return this.received
			.map((record) => record.message.method)
			.filter((method): method is string => typeof method === "string" && methods.includes(method));
	}

	/** The answers the client sent to the agent's own requests. */
	answers(): Message[] {
		return this.received
			.filter((record) => record.message.method === undefined)
			.map((record) => record.message);
	}

	async stop(): Promise<void> {
		for (const socket of this.sockets) socket.destroy();
		for (const pid of [...this.pids, ...this.children]) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				// Gone.
			}
		}
		await new Promise<void>((resolve) => this.server.close(() => resolve()));
		rmSync(this.dir, { recursive: true, force: true });
	}
}

/** A log spy: every line the plugin wrote, as `[level, message, attrs]`. */
export type LogRecord = readonly [string, string, Readonly<Record<string, unknown>>];

export interface AcpRigOptions {
	readonly pkg?: Partial<HarnessPackage>;
	readonly client?: Partial<AcpClientOptions>;
	readonly runner?: Partial<TurnRunnerOptions>;
	readonly features?: readonly string[];
	readonly storeIo?: StoreIo;
	/** Folder per conversation; `/work/<conversationId>` by default. */
	readonly folderFor?: (requestId: string) => string;
	/** Do not boot: the test boots. */
	readonly noBoot?: boolean;
	readonly agentSetup?: (agent: ScriptedAgent) => void;
	/** The session map's text in the data directory before the store reads it: a restarted plugin. */
	readonly sessionMap?: string;
	/** Uffici's tools attached through this transport, on the rig's wire and ledger (#3260). */
	readonly transport?: ToolTransport;
	/** The stand-in's answer to an op other than `files.folder`; the rig's default otherwise. */
	readonly payloadFor?: (op: string, payload: unknown) => Record<string, unknown> | undefined;
	/** The stand-in's error answer to an op, when it gives one. */
	readonly errorFor?: (
		op: string,
		payload: unknown,
	) => { readonly class: string; readonly instruction: string } | undefined;
}

export class AcpRig {
	readonly logs: LogRecord[] = [];
	/** The opener's entries the stand-in sends after a fresh ack, by request id; none by default. */
	readonly openers: Map<string, readonly unknown[] | undefined>;
	client!: AcpClient;
	runner!: TurnRunner;
	store!: SessionStore;
	pkg!: HarnessPackage;
	bootResult: unknown;

	private constructor(
		readonly wire: Rig,
		readonly agent: ScriptedAgent,
		/** Each package member's calls, in order, by name. */
		readonly calls: string[],
		openers: Map<string, readonly unknown[] | undefined>,
	) {
		this.openers = openers;
	}

	static async start(options: AcpRigOptions = {}): Promise<AcpRig> {
		const agent = await ScriptedAgent.start();
		options.agentSetup?.(agent);
		const calls: string[] = [];
		const base = testPackage({
			start: async () => agent.command(),
			// The model's own answer: the scripted agent's text is never a provider's error line.
			classifyFailure: (turn) => ("error" in turn ? "other" : null),
			turnLimitMs: () => 300_000,
			...options.pkg,
		});
		const pkg = new Proxy(base, {
			get(target, key, receiver) {
				const value = Reflect.get(target, key, receiver) as unknown;
				if (typeof value !== "function") return value;
				return (...args: unknown[]) => {
					calls.push(String(key));
					return (value as (...a: unknown[]) => unknown).apply(target, args);
				};
			},
		}) as HarnessPackage;
		const folders = new Map<string, string>();
		const openers = new Map<string, readonly unknown[] | undefined>();
		const wire = await Rig.start({
			// Set to `undefined`, a request waits for its opener.
			openers: (requestId) => (openers.has(requestId) ? openers.get(requestId) : []),
			pkg,
			...(options.features === undefined ? {} : { features: options.features }),
			...(options.errorFor === undefined ? {} : { errorFor: options.errorFor }),
			payloadFor: (op, payload) => {
				if (op !== "files.folder") return options.payloadFor?.(op, payload);
				const requestId = String((payload as { requestId?: unknown }).requestId);
				return {
					path: options.folderFor?.(requestId) ?? folders.get(requestId) ?? `/work/${requestId}`,
				};
			},
		});
		const rig = new AcpRig(wire, agent, calls, openers);
		rig.pkg = pkg;
		const log = wire.client.log;
		for (const level of ["debug", "info", "warn", "error"] as const) {
			const original = log[level].bind(log);
			log[level] = (message: string, attrs: Readonly<Record<string, unknown>> = {}) => {
				rig.logs.push([level, message, attrs]);
				original(message, attrs);
			};
		}
		const dataDir = wire.standIn.env().UFFICI_PLUGIN_DATA as string;
		if (options.sessionMap !== undefined) {
			mkdirSync(dataDir, { recursive: true });
			writeFileSync(join(dataDir, SESSION_MAP_FILE), options.sessionMap);
		}
		rig.store = new SessionStore(dataDir, options.storeIo);
		rig.client = new AcpClient({
			pkg,
			instance: {
				home: "/home/agent",
				dataDir: wire.standIn.env().UFFICI_PLUGIN_DATA as string,
				machine: {},
			},
			env: {},
			clock: wire.clock,
			log,
			store: rig.store,
			wire: wire.client,
			...(options.transport === undefined
				? {}
				: {
						tools: {
							transport: options.transport,
							wire: wire.client,
							ledger: wire.client.ledger,
						},
					}),
			...options.client,
		});
		rig.runner = new TurnRunner({
			wire: wire.client,
			client: rig.client,
			pkg,
			clock: wire.clock,
			...options.runner,
		});
		rig.runner.attach();
		if (options.noBoot !== true) rig.bootResult = await rig.client.boot();
		return rig;
	}

	/** Sends a brief and waits until the request closed (a `done`), or `until` holds. */
	async brief(
		requestId: string,
		options: { conversationId?: string; ms?: number; resetSession?: boolean; extra?: Message } = {},
	): Promise<void> {
		const frame = {
			...this.wire.brief(
				requestId,
				options.ms ?? 300_000,
				options.conversationId ?? `conv-${requestId}`,
			),
			resetSession: options.resetSession === true,
			...options.extra,
		};
		this.wire.standIn.send(frame);
		await until(() => this.wire.briefs.some((brief) => brief.requestId === requestId));
	}

	/** The frames of `type` the plugin sent for `requestId`. */
	framesFor(requestId: string, type?: string): Message[] {
		return this.wire.standIn
			.frames()
			.filter(
				(frame) => frame.requestId === requestId && (type === undefined || frame.type === type),
			);
	}

	sentFor(requestId: string): Message[] {
		return this.wire.standIn
			.frames()
			.filter(
				(frame) =>
					frame.requestId === requestId ||
					(frame.type === "call" &&
						(frame.payload as Message | undefined)?.requestId === requestId),
			);
	}

	done(requestId: string): Message | undefined {
		return this.wire.sent("done").find((frame) => frame.requestId === requestId);
	}

	posts(requestId: string): Message[] {
		return this.wire.sent("post").filter((frame) => frame.requestId === requestId);
	}

	ack(requestId: string): Message[] {
		return this.wire.sent("ack").filter((frame) => frame.requestId === requestId);
	}

	async closed(requestId: string, ms = 5_000): Promise<Message> {
		await until(() => this.done(requestId) !== undefined, ms);
		return this.done(requestId) as Message;
	}

	/** The `request_closed` line of a request. */
	closedLine(requestId: string): Readonly<Record<string, unknown>> | undefined {
		return this.logs.find(
			(line) => line[1] === "request_closed" && line[2].requestId === requestId,
		)?.[2];
	}

	statusReports(): Message[] {
		return this.wire.standIn
			.framesOf("call")
			.filter((frame) => frame.op === "status.report")
			.map((frame) => frame.payload as Message);
	}

	readies(): number {
		return this.wire.sent("ready").length;
	}

	async stop(): Promise<void> {
		await this.client.shutdown().catch(() => undefined);
		await this.wire.stop();
		await this.agent.stop();
	}
}

export { until };

/** Whether a process is still running. */
export function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}
