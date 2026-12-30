/**
 * The ACP client (#3258): the adapter's process and its one connection, a session
 * per conversation, every open and prompt behind the package's checks, the one
 * sender of a permission answer, the one early end of a turn, and the one restart.
 *
 * It names no harness, no vendor, no tool and no mode: every parameter of an update
 * or a request is handed to the package unread. What it calls of ACP is the stable
 * v1 schema of the protocol library's 2.12.0 line (`stable.ts`, held by a test).
 */

import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { ActivityTracker } from "../activity.ts";
import {
	type AcpValue,
	type CatalogModel,
	type ClassifiedPermission,
	type ConversationRef,
	type FailureKind,
	type HarnessPackage,
	type HarnessSession,
	type Instance,
	InstanceNotReady,
	type MachineFacts,
	type MappedQuestion,
	type NotReadyReason,
	PERMISSION_KINDS,
	type PermissionRequest,
	type SessionModeState,
	type TurnOutcome,
} from "../harness-package.ts";
import type { LogShipper } from "../log/shipper.ts";
import { type EndedKind, FAILURE_ROWS, type RowId } from "../outcomes.ts";
import { answerHarnessRequest, type HarnessRequestPolicy } from "../permissions.ts";
import { isPromptBlocks, type PromptBlocks } from "../prompt/frame.ts";
import { isSystemInstructions, type SystemInstructions } from "../prompt/system.ts";
import {
	type CheckResult,
	type DriftCause,
	Readiness,
	type ReadinessWire,
	runCheck,
	standingChecks,
} from "../readiness.ts";
import { DiskFull, type SessionStore } from "../sessions/store.ts";
import {
	createToolServer,
	type OpenRequests,
	type ToolServer,
	type ToolWire,
} from "../tools/server.ts";
import type { ServedTools, ToolTransport } from "../tools/transport.ts";
import { PLUGIN_VERSION } from "../version.ts";
import type { Clock } from "../wire/client.ts";
import { Counters, labelOf, type TurnStats } from "./counters.ts";
import { ConnectionClosed, JsonRpcConnection, METHOD_NOT_FOUND, RpcError } from "./jsonrpc.ts";
import {
	NO_SETTINGS,
	RestartCoordinator,
	type RestartOptions,
	type SettingsHolder,
	type StartResult,
} from "./lifecycle.ts";
import { AgentProcess } from "./process.ts";

export const ACP_PROTOCOL_VERSION = 1;
/** A session with no prompt for this long is closed; its map entry stays. */
export const IDLE_CLOSE_MS = 30 * 60_000;
/** How often idle sessions are looked for. */
export const IDLE_SWEEP_MS = 60_000;
/** After `endTurn`, how long a prompt may take to return before the adapter is stopped. */
export const CANCEL_KILL_MS = 35_000;
/** On shutdown, how long the session closes are waited for. */
export const SHUTDOWN_CLOSE_MS = 2_000;
/** How often counts outside any request are written, at most. */
export const COUNTS_LINE_MS = 60_000;

/** Methods only the core sends: `session.send` refuses them. */
export const RESERVED_METHODS: readonly string[] = [
	"initialize",
	"authenticate",
	"logout",
	"session/new",
	"session/load",
	"session/resume",
	"session/prompt",
	"session/cancel",
	"session/close",
	"session/delete",
	"session/set_mode",
	"session/list",
];

/** A turn ends with a row of the outcome table, never posting what threw. */
export class TurnEnd extends Error {
	readonly row: RowId;
	readonly reason: NotReadyReason | undefined;
	readonly cause: DriftCause | undefined;
	/** Whether the fault was already reported (a start's own checks did). */
	readonly reported: boolean;

	constructor(
		row: RowId,
		options: { reason?: NotReadyReason; cause?: DriftCause; reported?: boolean } = {},
	) {
		super(`the turn ended: ${row}`);
		this.name = "TurnEnd";
		this.row = row;
		this.reason = options.reason;
		this.cause = options.cause;
		this.reported = options.reported === true;
	}
}

/** The session was closed under the turn (a restart, an exit): the turn opens it again. */
export class SessionGone extends Error {
	constructor() {
		super("the session closed before its prompt");
		this.name = "SessionGone";
	}
}

/** The row and fault of a throw a package member made during a check. */
function faultEnd(thrown: unknown, cause: DriftCause): TurnEnd {
	if (thrown instanceof InstanceNotReady) {
		const rows: Record<NotReadyReason, RowId> = {
			sign_in_required: "not_signed_in",
			machine_policy: "machine_policy",
			mode_refused: "mode_not_confirmed",
			confinement_unavailable: "confinement_unavailable",
			drift: "drift",
		};
		return new TurnEnd(rows[thrown.reason], { reason: thrown.reason, cause });
	}
	return new TurnEnd("drift", { reason: "drift", cause });
}

/** What separates two of a turn's agent messages in its text (#3538). */
export const MESSAGE_BREAK = "\n\n";

/** What one prompt was doing when it returned. */
export interface TurnCapture {
	/** The prompt surely stays in the session: a stop that keeps the turn, and no failure in it. */
	delivered?: boolean;
	readonly chunks: string[];
	/** The `messageId` the last text chunk carried, when the harness names messages. */
	messageId?: string;
	/** Where that message's chunks and parts begin, for a resent stream to replace them. */
	messageStart?: { readonly chunks: number; readonly parts: number };
	/** The harness said the stream is retried: the current message's chunks are resent. */
	resending?: boolean;
	readonly parts: AcpValue[];
	/** The root session's `session_info_update`s of the prompt, unread (#3258 requirement 16). */
	readonly infoUpdates: AcpValue[];
	readonly tracker: ActivityTracker;
	readonly stats: TurnStats;
	inPrompt: boolean;
	/** The row the core ended this turn with, and the request's kind for the `endTurn` path. */
	ended?: { readonly row: RowId; readonly kind?: EndedKind };
	/** `end_turn` with `relay`: no sentence, one follow-up prompt. */
	relay?: string;
	/** The harness asked the person this: the turn ends with the card (#3262). */
	question?: MappedQuestion;
	/** An `allow_once` was sent in this turn (Y4). */
	approved: boolean;
	/** A request under `never` reached the package's path: a standing drift fault. */
	standingFault: boolean;
	cancelledByWire: boolean;
	killTimer?: unknown;
}

export type PromptResult =
	| { readonly stopReason: string }
	| { readonly error: AcpValue }
	| { readonly exited: true };

type Pending =
	| {
			readonly type: "permission";
			readonly request: PermissionRequest;
			readonly resolve: (value: unknown) => void;
	  }
	| { readonly type: "elicitation"; readonly resolve: (value: unknown) => void };

type Opened = { session: AcpSession; state: "fresh" | "resumed" };

/**
 * A new session nobody prompted holds nothing: a request stopped before its prompt leaves
 * one, and the next brief must still ask for the conversation's history.
 */
function stateOf(session: AcpSession): "fresh" | "resumed" {
	return session.isNew && !session.prompted ? "fresh" : "resumed";
}

/** Whether the core can still act on a turn: it runs, and nothing has ended it. */
function stillRunning(capture: TurnCapture | undefined): capture is TurnCapture {
	return (
		capture?.inPrompt === true &&
		capture.ended === undefined &&
		capture.relay === undefined &&
		!capture.cancelledByWire
	);
}

interface OpenOptions {
	readonly reset: boolean;
	readonly stats: TurnStats;
	readonly abandoned?: Promise<void>;
}

/** One open in flight. Once dropped, its late answer takes no place in either map. */
interface Opening {
	readonly result: Promise<Opened>;
	readonly ticket: { dropped: boolean };
	/** The open it waits for. */
	readonly earlier: Opening | undefined;
}

export class AcpSession implements HarnessSession {
	modeState: SessionModeState;
	isOpen = true;
	firstPromptDone = false;
	/** A `session/prompt` was sent on this new session: only then does it hold any history (#3767). */
	prompted = false;
	lastUsed: number;
	/** A turn holds it: it is never closed for idleness or for capacity. */
	busy = false;
	capture: TurnCapture | undefined;
	readonly pending = new Map<number, Pending>();
	/** Uffici's tool server for this session, and its attachment (#3260). */
	tools: { readonly server: ToolServer; readonly served: ServedTools } | undefined;
	/** The list was read at the open: the first prompt after it reads it again for nothing. */
	toolsFresh = false;
	/** The package's `stopTurn` asked for the session's close once its prompt ends (#3388). */
	closeAfterTurn = false;

	constructor(
		private readonly client: AcpClient,
		readonly sessionId: string,
		readonly conversation: ConversationRef,
		modeState: SessionModeState,
		readonly isNew: boolean,
		now: number,
		/** The digest of the changeable instructions this open passed (#3259). */
		readonly openedHash: string,
		/** The digest its history was last told; `undefined` when unknown. */
		public toldHash: string | undefined,
	) {
		this.modeState = modeState;
		this.lastUsed = now;
	}

	send(method: string, params: Readonly<Record<string, AcpValue>>): Promise<AcpValue> {
		return this.client.sessionSend(this, method, params);
	}
}

/** A question handler (#3262): the package's reading of a form, or `undefined` when it is no question. */
export type QuestionHandler = (elicitation: AcpValue) => MappedQuestion | undefined;

export interface AcpClientOptions {
	readonly pkg: HarnessPackage;
	readonly instance: Instance;
	/** What the core read from the plugin's own environment for the agent. */
	readonly env: Readonly<Record<string, string>>;
	readonly clock: Clock;
	readonly log: Pick<LogShipper, "info" | "warn" | "error" | "debug"> &
		Partial<Pick<LogShipper, "harness">>;
	readonly store: SessionStore;
	/** The wire's side of readiness: `ready()` and `reportStatus`. */
	readonly wire: Pick<ReadinessWire, "ready" | "reportStatus">;
	/** The machine facts from the companion's hello. */
	readonly machine?: () => MachineFacts;
	readonly settings?: SettingsHolder;
	readonly permissionPolicy?: HarnessRequestPolicy;
	readonly questionHandler?: QuestionHandler;
	/**
	 * Uffici's tools (#3260): every session gets its own server, bound to its
	 * conversation, attached through `transport`. Absent, no tool server is attached.
	 */
	readonly tools?: {
		readonly transport: ToolTransport;
		readonly wire: ToolWire;
		readonly ledger: OpenRequests;
	};
	/**
	 * Hears the adapter's model catalog (#3605) each time the package folds one from a
	 * session answer — every open's, and the catalog probe's.
	 */
	readonly onCatalog?: (models: readonly CatalogModel[]) => void;
}

/** The folder, inside the data directory, the catalog probe's session is opened in (#3605). */
export const CATALOG_PROBE_FOLDER = "catalog-probe";
/** How long the catalog probe waits for each of its two answers. */
export const CATALOG_PROBE_TIMEOUT_MS = 30_000;

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class AcpClient {
	private readonly pkg: HarnessPackage;
	private readonly clock: Clock;
	private readonly log: AcpClientOptions["log"];
	/** The drift kinds the last start's check read; `undefined` before any start. */
	private startDrift: readonly string[] | undefined;
	private readonly store: SessionStore;
	private readonly settings: SettingsHolder;
	private readonly maxOpenSessions: number;
	readonly readiness: Readiness;
	private readonly restarts: RestartCoordinator;

	private proc: AgentProcess | undefined;
	private conn: JsonRpcConnection | undefined;
	private agentCapabilities: Record<string, unknown> = {};
	private lifecycle: Promise<unknown> = Promise.resolve();
	private readonly open = new Map<string, AcpSession>();
	/** The open in flight per conversation, a cancelled request's included (#3767). */
	private readonly openings = new Map<string, Opening>();
	private inFlight = 0;
	private idleWaiters: (() => void)[] = [];
	private openHold: { reason: "settings" | undefined; released: Promise<void> } | undefined;
	/** Y4: no new prompt of any session until a restart has started. */
	private gate: { released: Promise<void>; release: () => void } | undefined;
	private restartDone: Promise<void> = Promise.resolve();
	/** Counts that arise outside any request. */
	readonly counts = new Counters();
	private countsTimer: unknown;
	private idleTimer: unknown;
	private stopping = false;
	/** A removal is owed: the turn's end asks the restart that runs it. */
	removalOwed = false;

	constructor(private readonly options: AcpClientOptions) {
		this.pkg = options.pkg;
		this.clock = options.clock;
		this.log = options.log;
		this.store = options.store;
		this.settings = options.settings ?? NO_SETTINGS;
		this.maxOpenSessions = options.pkg.maxOpenSessions;
		this.readiness = new Readiness(
			{
				ready: () => options.wire.ready(),
				reportStatus: (status) => options.wire.reportStatus(status),
				log: options.log,
			},
			options.clock,
			() => this.recheck(),
		);
		this.restarts = new RestartCoordinator({
			holdOpens: (reason) => this.holdOpens(reason),
			waitForPrompts: (boundMs) => this.waitForPrompts(boundMs),
			endOpenTurns: () => this.endOpenTurns(),
			stop: (killProcessGroup) => this.stopAdapter(killProcessGroup),
			start: () => this.startAdapter("restart"),
			callbackFailed: (errorName) =>
				this.log.warn("acp.while_stopped_failed", {
					event: "acp.while_stopped_failed",
					errorName,
				}),
		});
		if (this.store.owed().length > 0) this.removalOwed = true;
	}

	// ─── Boot and shutdown ──────────────────────────────────────────────────

	/** At start, after the hello: an owed instance clear, the owed removals, then the start checks; `ready` only when they pass. */
	async boot(): Promise<StartResult> {
		this.armTimers();
		const removed: string[] = [];
		const owed = this.store.owed().length > 0;
		const clear = this.instanceClear !== undefined;
		const result = await this.restartAdapter({
			boundMs: this.pkg.turnLimitMs(),
			...(owed || clear
				? {
						whileStopped: async () => {
							await this.runInstanceClear();
							if (this.store.owed().length > 0) await this.removeOwed(removed);
						},
					}
				: {}),
		});
		this.settleRemovals(result, removed);
		return result;
	}

	/** Closes every session within the shutdown bound, then stops the adapter. */
	async shutdown(): Promise<void> {
		this.stopping = true;
		this.readiness.stop();
		this.clock.clearTimeout(this.countsTimer);
		this.clock.clearTimeout(this.idleTimer);
		this.flushCounts();
		const conn = this.conn;
		if (conn !== undefined) {
			const closes = [...this.open.values()].map((session) =>
				conn.request("session/close", { sessionId: session.sessionId }).catch(() => undefined),
			);
			let timer: unknown;
			await Promise.race([
				Promise.all(closes),
				new Promise<void>((resolve) => {
					timer = this.clock.setTimeout(resolve, SHUTDOWN_CLOSE_MS);
				}),
			]);
			this.clock.clearTimeout(timer);
		}
		// Stopped for good: the whole group, so nothing the adapter started outlives it.
		await this.stopAdapter(true);
	}

	private armTimers(): void {
		const sweep = () => {
			if (this.stopping) return;
			void this.closeIdle(this.clock.now());
			this.idleTimer = this.clock.setTimeout(sweep, IDLE_SWEEP_MS);
		};
		this.idleTimer = this.clock.setTimeout(sweep, IDLE_SWEEP_MS);
		const counts = () => {
			if (this.stopping) return;
			this.flushCounts();
			this.countsTimer = this.clock.setTimeout(counts, COUNTS_LINE_MS);
		};
		this.countsTimer = this.clock.setTimeout(counts, COUNTS_LINE_MS);
	}

	/** The `counts` line: counts outside any request, only when one is non-zero. */
	flushCounts(): void {
		try {
			this.options.permissionPolicy?.flushCounts?.();
		} catch {
			// A policy's line is never the reason the core's is lost.
		}
		if (this.counts.empty) return;
		this.log.info("counts", { event: "counts", ...this.counts.attrs() });
		this.counts.clear();
	}

	// ─── The lifecycle (requirement 33) ─────────────────────────────────────

	/** Runs `work` under the one lifecycle lock. */
	private locked<T>(work: () => Promise<T>): Promise<T> {
		const run = this.lifecycle.then(work, work);
		this.lifecycle = run.catch(() => undefined);
		return run;
	}

	/** Whether the adapter runs and its connection is up. */
	get adapterRunning(): boolean {
		return this.proc?.running === true && this.conn !== undefined && !this.conn.isClosed;
	}

	/** The process's id, for the tests' process-group check. */
	get adapterPid(): number | undefined {
		return this.proc?.pid;
	}

	private stopAdapter(killProcessGroup: boolean): Promise<void> {
		return this.locked(async () => {
			const proc = this.proc;
			const conn = this.conn;
			this.proc = undefined;
			this.conn = undefined;
			this.closeAllSessions();
			conn?.close();
			await proc?.stop(this.clock, killProcessGroup);
		});
	}

	/**
	 * Requirement 23's start checks, then the process and its `initialize`. `lazy` is
	 * the start before a prompt after the process exited by itself: its fault is
	 * reported by the turn, after the turn's row.
	 */
	private startAdapter(mode: "restart" | "lazy"): Promise<StartResult> {
		return this.locked(async () => {
			if (this.adapterRunning) return { started: true };
			const result = await this.startChecks();
			if (result.ok) {
				if (this.readiness.reason !== undefined || !this.everReady) {
					this.everReady = true;
					this.readiness.markReady();
				}
				return { started: true };
			}
			if (result.reason === undefined) {
				this.readiness.notStarted();
				return { started: false };
			}
			if (mode === "restart")
				this.readiness.report(result.reason, result.cause, true, result.detail);
			return { started: false, reason: result.reason };
		});
	}

	private everReady = false;

	/**
	 * The instance's drift for a hello (#3421 requirement 7): what the last start's check read,
	 * with what the package has found since (a kind raised while running, kept on disk) —
	 * `undefined` before any start, so a hello never reports a home not yet laid out.
	 */
	async instanceDrift(): Promise<readonly string[] | undefined> {
		if (this.startDrift === undefined) return undefined;
		let since: readonly string[] = [];
		try {
			since = await this.pkg.detectDrift(this.instance());
		} catch {
			// The start's reading still stands.
		}
		return [...new Set([...this.startDrift, ...since])].sort();
	}

	private async startChecks(): Promise<CheckResult> {
		// 🔴 #3427: never a start while the instance still holds another organization's
		// sessions and sign-in: the clear is retried at the next stop.
		if (this.instanceClear !== undefined) return { ok: false, reason: "drift" };
		const instance = this.instance();
		const layout = await runCheck(() => this.pkg.layoutHome(instance), "home");
		if (!layout.ok) return layout;
		const drift = await runCheck(() => this.pkg.detectDrift(instance), "home");
		if (!drift.ok) return drift;
		// #3421 requirement 7: what the drift check read at this start, for every later hello.
		this.startDrift = drift.value;
		// One read of the settings for the whole start: the sign-in is judged by exactly the
		// settings the start then builds from (#3972 review).
		const settings = this.settings.forStart();
		const signIn = await runCheck(() => this.pkg.signInState(instance, settings), "home");
		if (!signIn.ok) return signIn;
		if (signIn.value === "not_signed_in") return { ok: false, reason: "sign_in_required" };
		let command: Awaited<ReturnType<HarnessPackage["start"]>>;
		try {
			command = await this.pkg.start(instance, this.options.env, settings);
		} catch (thrown) {
			if (thrown instanceof InstanceNotReady) {
				return {
					ok: false,
					reason: thrown.reason,
					...(thrown.detail === undefined ? {} : { detail: thrown.detail }),
				};
			}
			this.log.warn("acp.start_failed", { event: "acp.start_failed", stage: "start" });
			return { ok: false };
		}
		const spawned = await this.spawn(command);
		if (spawned !== true) return spawned;
		const sandbox = await runCheck(() => this.pkg.sandboxCheck(instance), "home");
		if (!sandbox.ok || sandbox.value !== "ok") {
			await this.killUnready();
			return sandbox.ok ? { ok: false, reason: "confinement_unavailable" } : sandbox;
		}
		return { ok: true };
	}

	private async killUnready(): Promise<void> {
		const proc = this.proc;
		this.conn?.close();
		this.proc = undefined;
		this.conn = undefined;
		await proc?.stop(this.clock, false);
	}

	private instance(): Instance {
		return { ...this.options.instance, machine: this.options.machine?.() ?? {} };
	}

	/** The process and its `initialize`: `true`, or the failed start. */
	private async spawn(
		command: Awaited<ReturnType<HarnessPackage["start"]>>,
	): Promise<true | CheckResult> {
		let proc: AgentProcess;
		try {
			// #3421: the adapter's stderr, line by line, to the shipper's `harness` source only.
			const harness = this.log.harness?.bind(this.log);
			proc = await AgentProcess.spawn(command, harness);
		} catch {
			this.log.warn("acp.start_failed", { event: "acp.start_failed", stage: "spawn" });
			return { ok: false };
		}
		const stdin = proc.child.stdin;
		const stdout = proc.child.stdout;
		if (stdin === null || stdout === null) {
			await proc.stop(this.clock, false);
			return { ok: false };
		}
		const conn = new JsonRpcConnection(stdout, stdin, {
			request: (method, params) => this.incomingRequest(method, params),
			notification: (method, params) => this.incomingNotification(method, params),
		});
		this.proc = proc;
		this.conn = conn;
		void proc.exited.then(() => {
			conn.close();
			if (this.proc === proc) {
				this.proc = undefined;
				this.conn = undefined;
				this.closeAllSessions();
				this.log.warn("acp.agent_exited", { event: "acp.agent_exited" });
			}
		});
		let agentInfo: Record<string, unknown> = {};
		try {
			const answer = await conn.request("initialize", {
				protocolVersion: ACP_PROTOCOL_VERSION,
				clientCapabilities: this.clientCapabilities(),
				clientInfo: { name: "uffici-for-acp", version: PLUGIN_VERSION },
			});
			const capabilities = isObject(answer) ? answer.agentCapabilities : undefined;
			this.agentCapabilities = isObject(capabilities) ? capabilities : {};
			agentInfo = isObject(answer) && isObject(answer.agentInfo) ? answer.agentInfo : {};
		} catch {
			this.log.warn("acp.start_failed", { event: "acp.start_failed", stage: "initialize" });
			await this.killUnready();
			return { ok: false };
		}
		// #3261 requirement 18: the package judges the adapter that actually answered.
		try {
			this.pkg.adapterStarted?.({
				...(typeof agentInfo.name === "string" ? { name: agentInfo.name } : {}),
				...(typeof agentInfo.version === "string" ? { version: agentInfo.version } : {}),
			});
		} catch (thrown) {
			await this.killUnready();
			if (thrown instanceof InstanceNotReady) {
				return {
					ok: false,
					reason: thrown.reason,
					...(thrown.detail === undefined ? {} : { detail: thrown.detail }),
				};
			}
			this.log.warn("acp.start_failed", { event: "acp.start_failed", stage: "adapter" });
			return { ok: false };
		}
		// Requirement 6: every open passes the instructions; an agent that cannot take them serves none.
		if (!isObject(this.sessionCapabilities().systemPrompt)) {
			this.log.warn("acp.start_failed", { event: "acp.start_failed", stage: "system_prompt" });
			await this.killUnready();
			return { ok: false };
		}
		return true;
	}

	private clientCapabilities(): Record<string, unknown> {
		return this.options.questionHandler === undefined ? {} : { elicitation: { form: {} } };
	}

	private sessionCapabilities(): Record<string, unknown> {
		const value = this.agentCapabilities.sessionCapabilities;
		return isObject(value) ? value : {};
	}

	private closeAllSessions(): void {
		for (const session of this.open.values()) {
			session.isOpen = false;
			this.detachTools(session);
		}
		this.open.clear();
	}

	/** The session's tool server, detached: no call reaches it afterwards. */
	private detachTools(session: AcpSession): void {
		const tools = session.tools;
		if (tools === undefined) return;
		session.tools = undefined;
		void tools.served.close().catch(() => undefined);
	}

	/**
	 * A session's tool list can be shown again only by closing it and opening it again:
	 * a resume of a session still open re-lists nothing. So a reopen needs `session/close`
	 * AND a way back to the same session (resume or load) — never a new one, which would
	 * cost the conversation its history.
	 */
	private canReopenForTools(): boolean {
		const capabilities = this.sessionCapabilities();
		return (
			isObject(capabilities.close) &&
			(isObject(capabilities.resume) || this.agentCapabilities.loadSession === true)
		);
	}

	/**
	 * The package's `toolSeam` must be the transport's, and the adapter must offer it
	 * (#3260 requirement 2): a session never opens silently without Uffici's tools, so a
	 * mismatch or a missing `mcpCapabilities.acp` ends the turn as drift.
	 */
	private checkToolSeam(toolSeam: unknown): void {
		const transport = this.options.tools?.transport;
		if (transport === undefined || transport.seam === "memory") return;
		const capabilities = this.agentCapabilities.mcpCapabilities;
		const offered =
			transport.seam !== "acp" || (isObject(capabilities) && capabilities.acp === true);
		if (toolSeam === transport.seam && offered) return;
		this.log.warn("tools.seam_unavailable", {
			event: "tools.seam_unavailable",
			seam: transport.seam,
			named: typeof toolSeam === "string" ? toolSeam : null,
			offered,
		});
		throw new TurnEnd("drift", { reason: "drift" });
	}

	/** A tool server for the session about to open, its list read, attached (#3260). */
	private async attachTools(
		conversationId: string,
	): Promise<{ server: ToolServer; served: ServedTools } | undefined> {
		const tools = this.options.tools;
		if (tools === undefined) return undefined;
		const server = createToolServer(conversationId, tools.wire, tools.ledger, {
			withheld: () => this.pkg.withheldPlatformTools(this.instance()),
			log: this.log,
		});
		await server.refresh();
		return { server, served: await tools.transport.serve(server) };
	}

	/**
	 * Before a prompt: the conversation's tool list read again, and when it changed the
	 * harness told, then the session closed and opened again (resume or load) so the
	 * harness reads the new list — never mid-turn. The list is presentation only: a call
	 * to a tool no longer offered is still refused by the server, the companion and the
	 * platform.
	 */
	private async refreshTools(session: AcpSession): Promise<void> {
		const tools = session.tools;
		if (tools === undefined) return;
		if (session.toolsFresh) {
			session.toolsFresh = false;
			return;
		}
		if (!(await tools.server.refresh())) return;
		tools.served.listChanged();
		if (!this.canReopenForTools()) {
			this.log.info("tools.list_not_reopened", { event: "tools.list_not_reopened" });
			return;
		}
		this.log.info("tools.list_changed", { event: "tools.list_changed" });
		await this.closeSession(session);
		throw new SessionGone();
	}

	/** The adapter, started again before a prompt when it exited by itself (requirement 1). */
	private async ensureAdapter(): Promise<void> {
		await this.restartDone;
		if (this.adapterRunning) return;
		const result = await this.startAdapter("lazy");
		if (result.started) return;
		if (result.reason === undefined) throw new TurnEnd("agent_not_started");
		throw faultEnd(new InstanceNotReady(result.reason), "home");
	}

	// ─── The one restart (requirement 29) ───────────────────────────────────

	restartAdapter(options: RestartOptions): Promise<StartResult> {
		if (this.pendingRestarts === 0) {
			this.restartDone = new Promise((resolve) => {
				this.restartsSettled = resolve;
			});
		}
		this.pendingRestarts += 1;
		return this.restarts.restart(options).then((result) => {
			this.pendingRestarts -= 1;
			if (this.gate !== undefined) {
				this.gate.release();
				this.gate = undefined;
			}
			if (this.pendingRestarts === 0) this.restartsSettled();
			return result;
		});
	}

	private pendingRestarts = 0;
	private restartsSettled: () => void = () => {};

	/** Whether a restart is asked for and not yet answered. */
	private get restarting(): boolean {
		return this.pendingRestarts > 0;
	}

	private holdOpens(reason: "settings" | undefined): () => void {
		let release!: () => void;
		const released = new Promise<void>((resolve) => {
			release = resolve;
		});
		this.openHold = { reason, released };
		return () => {
			if (this.openHold?.released === released) this.openHold = undefined;
			release();
		};
	}

	/** The hold on opens a restart holds, if any. */
	get opensHeld():
		| { readonly reason: "settings" | undefined; readonly released: Promise<void> }
		| undefined {
		return this.openHold;
	}

	promptsInFlight(): number {
		return this.inFlight;
	}

	private waitForPrompts(boundMs: number): Promise<boolean> {
		if (this.inFlight === 0) return Promise.resolve(false);
		return new Promise((resolve) => {
			let settled = false;
			const timer = this.clock.setTimeout(() => {
				if (settled) return;
				settled = true;
				resolve(true);
			}, boundMs);
			this.idleWaiters.push(() => {
				if (settled) return;
				settled = true;
				this.clock.clearTimeout(timer);
				resolve(false);
			});
		});
	}

	private async endOpenTurns(): Promise<void> {
		for (const session of [...this.open.values()]) {
			const capture = session.capture;
			if (capture?.inPrompt !== true) continue;
			capture.ended ??= { row: "deadline" };
			await this.endTurn(session);
		}
	}

	/** After an approved command's turn: the instance is rebuilt, whatever drift would say (Y4). */
	async rebuildAfterApproval(): Promise<StartResult> {
		const result = await this.restartAdapter({
			boundMs: this.pkg.turnLimitMs(),
			killProcessGroup: true,
			whileStopped: () => this.settings.persistKept(),
		});
		// Requirement 30: a rebuild that did not start is a standing `drift` (`home`). A
		// start with a closed reason was already reported, held, with that reason.
		if (!result.started && result.reason === undefined) this.reportFault("drift", "home", true);
		return result;
	}

	/** A standing drift (requirement 28): a restart, whose passing start drops the hold. */
	restartForStandingFault(): Promise<StartResult> {
		return this.restartAdapter({ boundMs: this.pkg.turnLimitMs() });
	}

	/** Runs every owed removal through a restart (requirements 4, 24, 33). */
	async requestRemoval(): Promise<StartResult> {
		this.removalOwed = false;
		const removed: string[] = [];
		const result = await this.restartAdapter({
			boundMs: this.pkg.turnLimitMs(),
			whileStopped: () => this.removeOwed(removed),
		});
		this.settleRemovals(result, removed);
		return result;
	}

	/**
	 * `whileStopped` work: every owed session's removal, the adapter stopped. A removal
	 * that took the whole store (#3427) settles every owed session and every entry: no
	 * session of the instance exists any more, so each conversation's next one opens
	 * fresh — never a resume that fails and owes a removal of the NEW store.
	 */
	private async removeOwed(removed: string[]): Promise<void> {
		const kept = new Set(this.store.all().map(([, entry]) => entry.sessionId));
		for (const sessionId of this.store.owed()) {
			kept.delete(sessionId);
			try {
				const scope = await this.pkg.removeSession(sessionId, this.instance(), kept);
				if (scope === "store") {
					removed.push(...this.store.owed());
					this.wholeStoreRemoved = true;
					return;
				}
				removed.push(sessionId);
			} catch {
				this.counts.add("sessionRemovalsOwed");
			}
		}
	}

	// ─── The organization change (#3427 requirements 13, 14) ────────────────

	/** The instance clear owed after the agent moved organization, and who hears it done. */
	private instanceClear: { readonly onCleared: (sessions: number) => void } | undefined;

	/** Whether an instance clear is owed: no brief is answered and no adapter started meanwhile. */
	get instanceClearOwed(): boolean {
		return this.instanceClear !== undefined;
	}

	/**
	 * Owes the instance's clear: every harness session it keeps and its sign-in. It runs
	 * only while the adapter is stopped — at the boot's stop, or {@link clearInstanceNow}'s
	 * — and `onCleared` hears the count of sessions forgotten once it succeeded.
	 */
	oweInstanceClear(onCleared: (sessions: number) => void): void {
		this.instanceClear = { onCleared };
	}

	/** Runs an owed clear now, in one restart's stopped window (the only place it runs). */
	clearInstanceNow(): Promise<StartResult> {
		return this.restartAdapter({
			boundMs: this.pkg.turnLimitMs(),
			whileStopped: () => this.runInstanceClear(),
		});
	}

	/** The clear itself, a `whileStopped` callback; a failure keeps it owed and never throws. */
	private async runInstanceClear(): Promise<void> {
		const owed = this.instanceClear;
		if (owed === undefined) return;
		try {
			await this.pkg.clearInstance(this.instance());
		} catch (thrown) {
			this.log.warn("reconcile.instance_clear_failed", {
				event: "reconcile.instance_clear_failed",
				errorName: thrown instanceof Error ? thrown.name : "unknown",
			});
			return;
		}
		const sessions = this.store.all().length;
		this.store.forgetSessions();
		for (const sessionId of this.store.owed()) this.store.removed(sessionId);
		this.instanceClear = undefined;
		owed.onCleared(sessions);
	}

	/** Set by a removal that took the whole store, until the restart settles it. */
	private wholeStoreRemoved = false;

	private settleRemovals(result: StartResult, removed: readonly string[]): void {
		const whole = this.wholeStoreRemoved;
		this.wholeStoreRemoved = false;
		if (!result.started) {
			if (removed.length > 0) this.counts.add("sessionRemovalsOwed", removed.length);
			return;
		}
		if (whole) {
			try {
				this.store.forgetSessions();
			} catch {
				this.counts.add("sessionRemovalsOwed");
			}
		}
		for (const sessionId of removed) {
			try {
				this.store.removed(sessionId);
			} catch {
				this.counts.add("sessionRemovalsOwed");
			}
		}
	}

	private async recheck(): Promise<CheckResult> {
		if (!this.adapterRunning && !this.restarting) {
			const result = await this.restartAdapter({
				boundMs: this.pkg.turnLimitMs(),
				// #3427: an instance clear that failed is tried again in the same stop.
				...(this.instanceClear === undefined
					? {}
					: { whileStopped: () => this.runInstanceClear() }),
			});
			return result.started
				? { ok: true }
				: result.reason === undefined
					? { ok: false }
					: { ok: false, reason: result.reason };
		}
		return standingChecks(this.pkg, this.instance());
	}

	/** Reports the instance not ready, unless it already stands so for that reason. */
	reportFault(reason: NotReadyReason, cause?: DriftCause, hold = false): void {
		if (this.readiness.reason === reason && !hold) return;
		this.readiness.report(reason, cause, hold);
	}

	// ─── Sessions ───────────────────────────────────────────────────────────

	/** What the ack can say before anything is opened, if it is known. */
	knownState(conversationId: string, reset: boolean): "fresh" | "resumed" | undefined {
		if (reset) return "fresh";
		const current = this.open.get(conversationId);
		if (current?.isOpen === true) return stateOf(current);
		return this.store.get(conversationId) === undefined ? "fresh" : undefined;
	}

	/**
	 * The one function that opens a session for a conversation (requirement 4). The
	 * system instructions are required and passed on every open (requirement 6).
	 */
	openSession(
		conversation: ConversationRef,
		systemInstructions: SystemInstructions,
		options: OpenOptions,
	): Promise<Opened> {
		const id = conversation.conversationId;
		const earlier = this.openings.get(id);
		const ticket = { dropped: false };
		const result = this.openInTurn(conversation, systemInstructions, options, ticket, earlier);
		const opening: Opening = { result, ticket, earlier };
		this.openings.set(id, opening);
		const settled = () => {
			if (this.openings.get(id) === opening) this.openings.delete(id);
		};
		void result.then(settled, settled);
		return result;
	}

	/**
	 * One open at a time per conversation: a cancelled request's open keeps running, so the
	 * next one waits for its session rather than resume it twice — or, abandoned, drops it.
	 */
	private async openInTurn(
		conversation: ConversationRef,
		systemInstructions: SystemInstructions,
		options: OpenOptions,
		ticket: { readonly dropped: boolean },
		earlier: Opening | undefined,
	): Promise<Opened> {
		// #3259: only `systemInstructions` makes the value, and it always carries the identity lines.
		if (!isSystemInstructions(systemInstructions)) {
			throw new TypeError("a session opens only with its system instructions");
		}
		const conversationId = conversation.conversationId;
		if (earlier !== undefined) {
			const settled = earlier.result.then(
				() => false,
				() => false,
			);
			// With no history to keep it waits for nothing: such a brief is acked at once, so
			// its `abandoned` would never come.
			const gaveUp =
				options.reset ||
				this.store.get(conversationId) === undefined ||
				(await Promise.race([
					settled,
					...(options.abandoned === undefined ? [] : [options.abandoned.then(() => true)]),
				]));
			if (ticket.dropped) throw new TurnEnd("agent_exited");
			if (gaveUp) {
				for (let one: Opening | undefined = earlier; one !== undefined; one = one.earlier) {
					one.ticket.dropped = true;
					this.discard(
						one.result.then((opened) => opened.session),
						conversationId,
					);
				}
				await this.ensureAdapter();
				const current = this.open.get(conversationId);
				if (current !== undefined) await this.closeSession(current);
				if (ticket.dropped) throw new TurnEnd("agent_exited");
				const entry = this.store.get(conversationId);
				if (entry !== undefined) this.owe(entry.sessionId, conversationId);
				return this.createNew(conversation, systemInstructions, options.stats, ticket);
			}
		}
		await this.ensureAdapter();
		const current = this.open.get(conversationId);
		if (options.reset) {
			if (current !== undefined) await this.closeSession(current);
			if (ticket.dropped) throw new TurnEnd("agent_exited");
			const entry = this.store.get(conversationId);
			if (entry !== undefined) this.owe(entry.sessionId, conversationId);
			return this.createNew(conversation, systemInstructions, options.stats, ticket);
		}
		if (current?.isOpen === true) return { session: current, state: stateOf(current) };
		const entry = this.store.get(conversationId);
		if (entry === undefined)
			return this.createNew(conversation, systemInstructions, options.stats, ticket);
		const capabilities = this.sessionCapabilities();
		const how = isObject(capabilities.resume)
			? "resume"
			: this.agentCapabilities.loadSession === true
				? "load"
				: undefined;
		if (how === undefined) {
			this.owe(entry.sessionId, conversationId);
			return this.createNew(conversation, systemInstructions, options.stats, ticket);
		}
		await this.ensureCapacity();
		let abandoned = false;
		const opening = this.openGuarded(
			how,
			conversation,
			systemInstructions,
			options.stats,
			entry.sessionId,
			() => !abandoned && !ticket.dropped,
		);
		const outcome = await Promise.race([
			opening.then(
				(session) => ({ session }),
				(error: unknown) => ({ error }),
			),
			...(options.abandoned === undefined
				? []
				: [options.abandoned.then(() => ({ abandoned: true as const }))]),
		]);
		if ("abandoned" in outcome) {
			abandoned = true;
			this.discard(opening, conversationId);
			this.owe(entry.sessionId, conversationId);
			return this.createNew(conversation, systemInstructions, options.stats, ticket);
		}
		if ("session" in outcome) {
			return { session: outcome.session, state: "resumed" };
		}
		const error = outcome.error;
		if (ticket.dropped) throw new TurnEnd("agent_exited");
		if (error instanceof TurnEnd) throw error;
		if (error instanceof ConnectionClosed) throw new TurnEnd("agent_exited");
		const kind = this.classify({ error: error instanceof RpcError ? error.payload : undefined });
		if (kind === "not_signed_in" || kind === "sign_in_expired" || kind === "quota") {
			// A sign-in failure never costs a conversation its history: the map is untouched.
			throw new TurnEnd(FAILURE_ROWS[kind]);
		}
		this.owe(entry.sessionId, conversationId);
		return this.createNew(conversation, systemInstructions, options.stats, ticket);
	}

	/**
	 * A new session enters the map with its first prompt, never before: an entry means a
	 * session with history, so a request stopped earlier leaves nothing to resume (#3767).
	 */
	private keepEntry(session: AcpSession): void {
		if (!session.isNew || session.prompted) return;
		const { conversationId } = session.conversation;
		try {
			this.store.set(conversationId, session.sessionId, session.openedHash);
		} catch (error) {
			throw new TurnEnd(error instanceof DiskFull ? "disk_full" : "harness_failure");
		}
		session.prompted = true;
	}

	/**
	 * An open's late answer is discarded: the session it named is closed and removed. One
	 * nobody prompted is only closed: it holds no conversation, and a package's removal may
	 * cost every conversation its session.
	 */
	private discard(opening: Promise<AcpSession>, conversationId: string): void {
		void opening
			.then((session) => {
				void this.closeSession(session);
				if (stateOf(session) === "resumed") this.owe(session.sessionId, conversationId);
			})
			.catch(() => undefined);
	}

	/** A turn that carried the instructions of digest `hash` returned: the history holds them now. */
	told(session: AcpSession, hash: string): void {
		if (session.toldHash === hash) return;
		session.toldHash = hash;
		try {
			this.store.setBlockHash(session.conversation.conversationId, hash);
		} catch {
			// Not kept: the next open says them once more.
		}
	}

	private owe(sessionId: string, conversationId: string): void {
		try {
			this.store.owe(sessionId, conversationId);
		} catch (error) {
			if (error instanceof DiskFull) throw new TurnEnd("disk_full");
			throw error;
		}
		this.removalOwed = true;
	}

	private async createNew(
		conversation: ConversationRef,
		systemInstructions: SystemInstructions,
		stats: TurnStats,
		ticket: { readonly dropped: boolean },
	): Promise<{ session: AcpSession; state: "fresh" }> {
		await this.ensureCapacity();
		let session: AcpSession;
		try {
			session = await this.openGuarded(
				"new",
				conversation,
				systemInstructions,
				stats,
				undefined,
				() => !ticket.dropped,
			);
		} catch (error) {
			if (error instanceof TurnEnd) throw error;
			if (error instanceof ConnectionClosed) throw new TurnEnd("agent_exited");
			const kind = this.classify({ error: error instanceof RpcError ? error.payload : undefined });
			throw new TurnEnd(FAILURE_ROWS[kind]);
		}
		return { session, state: "fresh" };
	}

	/**
	 * The package's confinement check before every session new, load and resume (#3261
	 * requirement 7): a prerequisite lost after the start refuses the open, so the person
	 * gets the sentence, and no setting or variable skips it.
	 */
	private async confinedOrEnd(): Promise<void> {
		let verdict: Awaited<ReturnType<HarnessPackage["sandboxCheck"]>>;
		try {
			verdict = await this.pkg.sandboxCheck(this.instance());
		} catch (thrown) {
			throw faultEnd(thrown, "home");
		}
		if (verdict !== "ok") {
			throw new TurnEnd("confinement_unavailable", { reason: "confinement_unavailable" });
		}
	}

	/** At most `maxOpenSessions` open: the longest idle is closed; none idle is "too many sessions". */
	private async ensureCapacity(): Promise<void> {
		if (this.open.size < this.maxOpenSessions) return;
		const idle = [...this.open.values()]
			.filter((session) => !session.busy)
			.sort((a, b) => a.lastUsed - b.lastUsed)[0];
		if (idle === undefined) throw new TurnEnd("too_many_sessions");
		await this.closeSession(idle);
	}

	/**
	 * The ONE place a session is opened: the confinement check, `prepareFolder`, then the
	 * open with the instructions, then `confirmMode`, then `alignSession` (requirements 6,
	 * 20, 21, 32).
	 */
	private async openGuarded(
		how: "new" | "resume" | "load",
		conversation: ConversationRef,
		systemInstructions: SystemInstructions,
		stats: TurnStats,
		sessionId?: string,
		wanted: () => boolean = () => true,
	): Promise<AcpSession> {
		await this.confinedOrEnd();
		await this.prepare(conversation.folder, stats);
		const conn = this.conn;
		if (conn === undefined) throw new TurnEnd("agent_exited");
		const options: Record<string, unknown> = {
			...this.pkg.sessionOptions(conversation, this.options.machine?.() ?? {}),
		};
		delete options.additionalDirectories;
		// The seam is the core's to read, never the adapter's: it is not an ACP field.
		const toolSeam = options.toolSeam;
		delete options.toolSeam;
		this.checkToolSeam(toolSeam);
		const systemPrompt = {
			mode: "append",
			content: [{ type: "text", text: systemInstructions.text }],
		};
		const cwd = conversation.folder;
		const tools = await this.attachTools(conversation.conversationId);
		// With Uffici's tools the session holds exactly one server, ours: set after the
		// package's options, so no package adds another (#3260 requirement 12).
		const servers = tools === undefined ? {} : { mcpServers: [tools.served.entry] };
		let answer: unknown;
		try {
			if (how === "new") {
				answer = await conn.request("session/new", {
					mcpServers: [],
					...options,
					...servers,
					cwd,
					systemPrompt,
				});
			} else if (how === "resume") {
				answer = await conn.request("session/resume", {
					mcpServers: [],
					...options,
					...servers,
					sessionId,
					cwd,
					systemPrompt,
				});
			} else {
				answer = await conn.request("session/load", {
					mcpServers: [],
					...options,
					...servers,
					sessionId,
					cwd,
					systemPrompt,
				});
			}
		} catch (error) {
			if (tools !== undefined) void tools.served.close().catch(() => undefined);
			throw error;
		}
		stats.opens += 1;
		this.noteCatalog(answer);
		const record = isObject(answer) ? answer : {};
		const id = how === "new" ? record.sessionId : sessionId;
		if (typeof id !== "string" || id === "") {
			if (tools !== undefined) void tools.served.close().catch(() => undefined);
			throw new TurnEnd("harness_failure");
		}
		const session = new AcpSession(
			this,
			id,
			conversation,
			{ modes: record.modes, configOptions: record.configOptions },
			how === "new",
			this.clock.now(),
			systemInstructions.blockHash,
			// 🔴 Never the digest just passed: a harness may keep a resumed session's old
			// instructions until it compacts (#3765).
			how === "new"
				? systemInstructions.blockHash
				: this.store.get(conversation.conversationId)?.blockHash,
		);
		session.busy = true;
		session.tools = tools;
		session.toolsFresh = tools !== undefined;
		// A dropped open's late answer: the conversation has a newer session, whose place in
		// the map it must not take (#3767). Whoever dropped it closes it.
		if (!wanted()) return session;
		this.open.set(conversation.conversationId, session);
		if (!(await this.confirm(session, stats))) {
			await this.closeSession(session);
			throw new TurnEnd("mode_not_confirmed");
		}
		try {
			await this.pkg.alignSession(session);
		} catch (thrown) {
			await this.closeSession(session);
			throw faultEnd(thrown, "before_first_prompt");
		}
		return session;
	}

	private async prepare(folder: string, stats: TurnStats): Promise<void> {
		let removed: number;
		try {
			removed = (await this.pkg.prepareFolder(folder)).removed;
		} catch (thrown) {
			throw faultEnd(thrown, "folder");
		}
		if (Number.isInteger(removed) && removed > 0) {
			stats.folderEntriesRemoved += removed;
			stats.counters.add("folderEntriesRemoved", removed);
		}
	}

	private async confirm(session: AcpSession, stats: TurnStats): Promise<boolean> {
		let confirmed = false;
		try {
			confirmed = (await this.pkg.confirmMode(session)).confirmed === true;
		} catch {
			confirmed = false;
		}
		if (confirmed) stats.modeConfirmed += 1;
		return confirmed;
	}

	/** `beforeFirstPrompt`, once for a new session; a throw refuses the session (requirement 26). */
	async beforeFirstPrompt(session: AcpSession): Promise<void> {
		if (!session.isNew || session.firstPromptDone) return;
		try {
			await this.pkg.beforeFirstPrompt(session);
		} catch (thrown) {
			await this.closeSession(session);
			throw faultEnd(thrown, "before_first_prompt");
		}
		session.firstPromptDone = true;
	}

	/** `checkBeforePrompt` (requirement 31): a throw is drift. */
	async checkBeforePrompt(): Promise<boolean> {
		try {
			const check = await this.pkg.checkBeforePrompt(this.instance());
			// #3431 requirement 12: the key, the saved index and the reason — never the path.
			for (const entry of check.changed ?? []) {
				this.log.warn("acp.settings_entry_changed", {
					event: "acp.settings_entry_changed",
					key: entry.key,
					index: entry.index,
					reason: entry.reason,
				});
			}
			return check.restart === true;
		} catch (thrown) {
			throw faultEnd(thrown, "home");
		}
	}

	/** Hands a session answer to the package's catalog fold; a fold that throws reports nothing. */
	private noteCatalog(answer: unknown): void {
		const fold = this.pkg.modelCatalog;
		if (fold === undefined) return;
		let models: readonly CatalogModel[] | undefined;
		try {
			models = fold(answer);
		} catch {
			models = undefined;
		}
		if (models !== undefined && models.length > 0) this.options.onCatalog?.(models);
	}

	/** `work`, or `undefined` once {@link CATALOG_PROBE_TIMEOUT_MS} passed first. */
	private async bounded<T>(work: Promise<T>): Promise<T | undefined> {
		let timer: unknown;
		const timeout = new Promise<undefined>((resolve) => {
			timer = this.clock.setTimeout(() => resolve(undefined), CATALOG_PROBE_TIMEOUT_MS);
		});
		try {
			return await Promise.race([work, timeout]);
		} finally {
			this.clock.clearTimeout(timer);
		}
	}

	/**
	 * Reads the adapter's model catalog with no prompt and no model call (#3605): opens a
	 * session in the data directory's own probe folder, hands its answer to the package's
	 * fold, then deletes the session where the adapter can (it leaves no conversation
	 * behind) and otherwise closes it. Never through the conversation sessions' map, never
	 * with Uffici's tools. A package with no fold, an adapter not running, or an answer that
	 * fails or never comes reads nothing; nothing here is ever a reason to stop the plugin.
	 */
	async probeCatalog(): Promise<void> {
		if (this.pkg.modelCatalog === undefined || !this.adapterRunning) return;
		const conn = this.conn;
		if (conn === undefined) return;
		const folder = join(this.options.instance.dataDir, CATALOG_PROBE_FOLDER);
		let answer: unknown;
		try {
			mkdirSync(folder, { recursive: true, mode: 0o700 });
			// Behind the package's folder check, as every open is.
			await this.pkg.prepareFolder(folder);
			const opening = conn.request("session/new", { cwd: folder, mcpServers: [] });
			answer = await this.bounded(opening);
			if (answer === undefined) {
				// Timed out, still pending: a session the adapter opens LATE is released the
				// moment it answers, so a slow adapter leaves no conversation behind either.
				opening.then(
					(late) => this.releaseProbeSession(conn, late),
					() => {},
				);
			}
		} catch {
			this.counts.add("catalogProbesFailed");
			return;
		}
		if (answer === undefined) {
			this.counts.add("catalogProbesFailed");
			return;
		}
		this.noteCatalog(answer);
		await this.releaseProbeSession(conn, answer);
	}

	/**
	 * Deletes the probe's session where the adapter can, else closes it — on the connection it
	 * was opened on, and only while that connection is the adapter's. Never throws.
	 */
	private async releaseProbeSession(conn: JsonRpcConnection, answer: unknown): Promise<void> {
		const sessionId = isObject(answer) ? answer.sessionId : undefined;
		if (typeof sessionId !== "string" || sessionId === "" || this.conn !== conn) return;
		const capabilities = this.sessionCapabilities();
		try {
			if (isObject(capabilities.delete)) {
				await this.bounded(conn.request("session/delete", { sessionId }));
			} else if (isObject(capabilities.close)) {
				await this.bounded(conn.request("session/close", { sessionId }));
			}
		} catch {
			// The probe's session stays with the adapter; the catalog was read.
		}
	}

	async closeSession(session: AcpSession): Promise<void> {
		if (this.open.get(session.conversation.conversationId) === session) {
			this.open.delete(session.conversation.conversationId);
		}
		this.detachTools(session);
		if (!session.isOpen) return;
		session.isOpen = false;
		const conn = this.conn;
		if (conn === undefined) return;
		if (!isObject(this.sessionCapabilities().close)) return;
		try {
			await conn.request("session/close", { sessionId: session.sessionId });
		} catch {
			// A close that fails leaves the session to the adapter; its entry stays.
		}
	}

	/** Closes every session with no prompt for {@link IDLE_CLOSE_MS}; their map entries stay. */
	async closeIdle(now: number): Promise<void> {
		for (const session of [...this.open.values()]) {
			if (!session.busy && now - session.lastUsed >= IDLE_CLOSE_MS)
				await this.closeSession(session);
		}
	}

	/** Closes the conversation's open session and keeps its entry: a trashed conversation (#3427). */
	async closeConversation(conversationId: string): Promise<void> {
		const session = this.open.get(conversationId);
		if (session !== undefined) await this.closeSession(session);
	}

	/**
	 * Closes the conversation's open session and owes its removal without running it (#3427):
	 * the caller's one {@link requestRemoval} runs every owed removal in a single restart.
	 * Answers whether a removal is owed.
	 */
	async oweConversationRemoval(conversationId: string): Promise<boolean> {
		const session = this.open.get(conversationId);
		if (session !== undefined) await this.closeSession(session);
		const entry = this.store.get(conversationId);
		if (entry === undefined) return false;
		try {
			this.owe(entry.sessionId, conversationId);
		} catch {
			this.counts.add("sessionRemovalsOwed");
			return false;
		}
		return true;
	}

	/** A `release` with no open request (requirement 24). */
	async releaseConversation(conversationId: string): Promise<void> {
		if (await this.oweConversationRemoval(conversationId)) await this.requestRemoval();
	}

	// ─── Prompts and turns ──────────────────────────────────────────────────

	/** A capture for the session's next prompt. */
	beginCapture(session: AcpSession, stats: TurnStats): TurnCapture {
		const capture: TurnCapture = {
			chunks: [],
			parts: [],
			infoUpdates: [],
			tracker: new ActivityTracker(),
			stats,
			inPrompt: false,
			approved: false,
			standingFault: false,
			cancelledByWire: false,
		};
		session.capture = capture;
		return capture;
	}

	/**
	 * The ONE place a prompt is sent: the Y4 gate, then `prepareFolder`, then
	 * `confirmMode`, then `session/prompt` (requirements 20, 21, 30).
	 */
	async prompt(session: AcpSession, blocks: PromptBlocks, stats: TurnStats): Promise<PromptResult> {
		// #3259: only `framePrompt` makes the blocks a prompt carries.
		if (!isPromptBlocks(blocks)) throw new TypeError("a prompt carries only framed blocks");
		const capture = session.capture;
		if (capture === undefined) throw new Error("a prompt needs its capture");
		while (this.gate !== undefined || this.restarting) {
			await (this.gate?.released ?? this.restartDone);
		}
		if (!session.isOpen) throw new SessionGone();
		if (this.pkg.reopenBeforePrompt?.(session) === true) {
			this.log.info("acp.session_reopened", { event: "acp.session_reopened" });
			await this.closeSession(session);
			throw new SessionGone();
		}
		await this.refreshTools(session);
		await this.prepare(session.conversation.folder, stats);
		if (!(await this.confirm(session, stats))) {
			await this.closeSession(session);
			throw new TurnEnd("mode_not_confirmed");
		}
		const conn = this.conn;
		if (!session.isOpen || conn === undefined || this.gate !== undefined || this.restarting) {
			throw new SessionGone();
		}
		// Stopped or out of time during the waits above: the turn never reaches the agent.
		if (capture.ended !== undefined) throw new TurnEnd(capture.ended.row);
		this.keepEntry(session);
		capture.inPrompt = true;
		this.inFlight += 1;
		stats.prompts += 1;
		session.lastUsed = this.clock.now();
		try {
			const answer = await conn.request("session/prompt", {
				sessionId: session.sessionId,
				prompt: blocks,
			});
			const stopReason = isObject(answer) ? answer.stopReason : undefined;
			return { stopReason: typeof stopReason === "string" ? stopReason : "" };
		} catch (error) {
			if (error instanceof RpcError) return { error: error.payload };
			return { exited: true };
		} finally {
			capture.inPrompt = false;
			if (session.closeAfterTurn) {
				session.closeAfterTurn = false;
				void this.closeSession(session);
			}
			this.clock.clearTimeout(capture.killTimer);
			session.lastUsed = this.clock.now();
			session.firstPromptDone = true;
			this.inFlight -= 1;
			if (this.inFlight === 0) for (const wake of this.idleWaiters.splice(0)) wake();
		}
	}

	/**
	 * The ONE early end of a turn: `session/cancel` FIRST, then every pending request of
	 * the session answered `cancelled` (an elicitation `cancel`), then `stopTurn`.
	 * A prompt that has not returned {@link CANCEL_KILL_MS} later stops the adapter.
	 */
	async endTurn(session: AcpSession): Promise<void> {
		this.conn?.notify("session/cancel", { sessionId: session.sessionId });
		for (const [id, pending] of [...session.pending]) {
			session.pending.delete(id);
			if (pending.type === "permission") this.answerPermission(pending, null);
			else pending.resolve({ action: "cancel" });
		}
		let stop: Awaited<ReturnType<HarnessPackage["stopTurn"]>>;
		try {
			stop = await this.pkg.stopTurn(session);
		} catch {
			this.log.warn("acp.stop_turn_failed", { event: "acp.stop_turn_failed" });
		}
		const capture = session.capture;
		// #3388 requirement 5: a package whose harness lets a command outlive the cancel asks
		// for the session's close. It waits for the prompt's own end; the next brief opens the
		// session again, as after an idle close.
		if (stop === "close") {
			if (capture?.inPrompt === true) session.closeAfterTurn = true;
			else await this.closeSession(session);
		}
		if (capture?.inPrompt === true && capture.killTimer === undefined) {
			capture.killTimer = this.clock.setTimeout(() => {
				if (capture.inPrompt) void this.stopUnanswered();
			}, CANCEL_KILL_MS);
		}
	}

	/** Requirement 13's stop: a turn ignored its cancel. Every other prompt ends "agent process exited". */
	private async stopUnanswered(): Promise<void> {
		this.log.warn("acp.cancel_ignored", { event: "acp.cancel_ignored" });
		await this.stopAdapter(true);
	}

	/** Prompts no new session's turn until a restart has started (Y4). */
	private closeGate(): void {
		if (this.gate !== undefined) return;
		let release!: () => void;
		const released = new Promise<void>((resolve) => {
			release = resolve;
		});
		this.gate = { released, release };
	}

	// ─── What the agent sends ───────────────────────────────────────────────

	private bySessionId(sessionId: unknown): AcpSession | undefined {
		if (typeof sessionId !== "string") return undefined;
		for (const session of this.open.values()) if (session.sessionId === sessionId) return session;
		return undefined;
	}

	private incomingNotification(method: string, params: unknown): void {
		if (method === "session/update") {
			this.update(params);
			return;
		}
		if (method === "elicitation/complete") return;
		if (this.pkg.ignoredNotifications.includes(method)) return;
		this.counts.add(`unknownMethods.${labelOf(method)}`);
	}

	private update(params: unknown): void {
		const record = isObject(params) ? params : {};
		const update = isObject(record.update) ? record.update : {};
		const kind = labelOf(update.sessionUpdate);
		const session = this.bySessionId(record.sessionId);
		if (session === undefined) {
			this.counts.add(`dropped.${kind}`);
			return;
		}
		if (kind === "current_mode_update") {
			const modes = isObject(session.modeState.modes) ? session.modeState.modes : {};
			session.modeState = {
				...session.modeState,
				modes: { ...modes, currentModeId: update.currentModeId },
			};
			return;
		}
		if (kind === "config_option_update") {
			session.modeState = { ...session.modeState, configOptions: update.configOptions };
			return;
		}
		const capture = session.capture;
		if (capture?.inPrompt !== true) {
			this.counts.add(`dropped.${kind}`);
			return;
		}
		if (kind === "session_info_update") {
			capture.infoUpdates.push(update);
			let retried = false;
			try {
				retried = this.pkg.restartsMessage?.(update) === true;
			} catch {
				retried = false;
			}
			if (retried) capture.resending = true;
			return;
		}
		if (kind === "agent_message_chunk") {
			const content = isObject(update.content) ? update.content : {};
			if (content.type === "text" && typeof content.text === "string") {
				// #3538: a new message (another `messageId`) starts a new paragraph, never glued
				// to the end of the one before.
				const messageId = typeof update.messageId === "string" ? update.messageId : undefined;
				if (messageId !== undefined && messageId !== capture.messageId) {
					// A capture's chunks are never cleared, so a message seen before means text before.
					if (capture.messageId !== undefined) capture.chunks.push(MESSAGE_BREAK);
					capture.messageId = messageId;
					capture.messageStart = { chunks: capture.chunks.length, parts: capture.parts.length };
				} else if (
					messageId !== undefined &&
					capture.resending === true &&
					capture.messageStart !== undefined
				) {
					// #3388: a retried stream resends the message under the same `messageId`; the
					// resent chunks replace the ones received before the cut, so each is posted once.
					capture.chunks.length = capture.messageStart.chunks;
					capture.parts.length = capture.messageStart.parts;
				}
				capture.resending = false;
				capture.chunks.push(content.text);
				capture.parts.push(update);
				return;
			}
		} else if (kind === "tool_call" || kind === "tool_call_update") {
			let answer: ReturnType<HarnessPackage["activityKind"]> = null;
			try {
				answer = this.pkg.activityKind(update);
			} catch {
				answer = null;
			}
			if (typeof update.toolCallId === "string") capture.tracker.record(update.toolCallId, answer);
			return;
		}
		capture.stats.counters.add(`dropped.${kind}`);
	}

	private async incomingRequest(method: string, params: unknown): Promise<unknown> {
		const transport = this.options.tools?.transport;
		if (transport?.handles?.(method) === true && transport.incoming !== undefined) {
			return transport.incoming(params);
		}
		if (method === "session/request_permission") return this.permissionRequest(params);
		if (method === "elicitation/create") return this.elicitation(params);
		this.counts.add(`unknownMethods.${labelOf(method)}`);
		throw new RpcError(METHOD_NOT_FOUND, "method not found");
	}

	/**
	 * A form the adapter asks the person to fill (#3262 requirements 11 and 13). A question
	 * the package maps ends the turn with its card: `endTurn` sends `session/cancel` FIRST,
	 * then answers this form `cancel` with every other pending request. One it does not map
	 * is answered `cancel` and counted, and the turn goes on. 🔴 Never declined, never
	 * answered empty, never held.
	 */
	private async elicitation(params: unknown): Promise<unknown> {
		const record = isObject(params) ? params : {};
		const session = this.bySessionId(record.sessionId);
		const handler = this.options.questionHandler;
		const capture = session?.capture;
		if (
			handler === undefined ||
			session === undefined ||
			record.mode === "url" ||
			!stillRunning(capture)
		) {
			return { action: "cancel" };
		}
		const question = handler(params as AcpValue);
		if (question === undefined) {
			capture.stats.counters.add("elicitations.unmapped");
			return { action: "cancel" };
		}
		const id = this.nextPendingId++;
		return new Promise((resolve) => {
			session.pending.set(id, { type: "elicitation", resolve });
			this.endWithQuestion(session, capture, question);
		});
	}

	/**
	 * `uffici_ask` (#3766): ends the conversation's running turn with the question's card, as
	 * a mapped form does. False when no turn of the conversation can take one.
	 */
	askPerson(conversationId: string, question: MappedQuestion): boolean {
		const session = this.open.get(conversationId);
		const capture = session?.capture;
		if (session === undefined || !stillRunning(capture)) return false;
		this.endWithQuestion(session, capture, question);
		return true;
	}

	private endWithQuestion(
		session: AcpSession,
		capture: TurnCapture,
		question: MappedQuestion,
	): void {
		capture.question = question;
		capture.ended = { row: "question_sent" };
		capture.stats.counters.add("questions");
		void this.endTurn(session);
	}

	private nextPendingId = 1;

	private async permissionRequest(params: unknown): Promise<unknown> {
		const record = isObject(params) ? params : {};
		const options = Array.isArray(record.options)
			? record.options.filter(isObject).map((option) => ({
					optionId: String(option.optionId),
					name: String(option.name ?? ""),
					kind: String(option.kind),
				}))
			: [];
		const request: PermissionRequest = {
			sessionId: String(record.sessionId),
			toolCall: record.toolCall,
			options,
		};
		const session = this.bySessionId(record.sessionId);
		const id = this.nextPendingId++;
		let resolve!: (value: unknown) => void;
		const answered = new Promise<unknown>((done) => {
			resolve = done;
		});
		const pending = { type: "permission" as const, request, resolve };
		const capture = session?.capture;
		// Outside a prompt, or in a turn the core already ended: `cancelled`, no second cancel.
		if (session === undefined || !stillRunning(capture)) {
			this.answerPermission(pending, null);
			return answered;
		}
		session.pending.set(id, pending);
		void this.decide(session, capture, id, pending);
		return answered;
	}

	private async decide(
		session: AcpSession,
		capture: TurnCapture,
		id: number,
		pending: Extract<Pending, { type: "permission" }>,
	): Promise<void> {
		let classified: ClassifiedPermission;
		try {
			classified = this.pkg.classifyPermissionRequest(pending.request, {
				folder: session.conversation.folder,
			});
			if (!PERMISSION_KINDS.includes(classified.kind)) classified = { kind: "other" };
		} catch {
			classified = { kind: "other" };
		}
		if (classified.kind === "uffici_tool") {
			const once = classified.onceOptionId;
			if (
				once !== undefined &&
				pending.request.options.some(
					(option) => option.optionId === once && option.kind === "allow_once",
				)
			) {
				session.pending.delete(id);
				this.answerPermission(pending, once);
				return;
			}
			classified = { kind: "other" };
		}
		const kind = classified.kind as EndedKind;
		const decision = await answerHarnessRequest(
			{
				pkg: this.pkg,
				...(this.options.permissionPolicy === undefined
					? {}
					: { policy: this.options.permissionPolicy }),
			},
			session,
			pending.request,
			classified,
		);
		if (!session.pending.has(id)) return;
		const counters = capture.stats.counters;
		if ("driftReport" in decision && decision.driftReport) {
			// Under `never` a request means a control failed: not ready AT ONCE, held (requirement 28).
			capture.standingFault = true;
			this.reportFault("drift", "permission_request", true);
		}
		switch (decision.act) {
			case "allow_once":
				session.pending.delete(id);
				capture.approved = true;
				this.closeGate();
				this.answerPermission(pending, decision.optionId);
				return;
			case "decline":
				session.pending.delete(id);
				this.answerPermission(pending, decision.optionId);
				counters.add(`declined.${kind}`);
				return;
			case "end_turn":
				capture.ended ??= { row: "harness_request_ended", kind };
				counters.add(`ended.${kind}`);
				await this.endTurn(session);
				return;
			case "relay":
				capture.relay ??= decision.relay;
				await this.endTurn(session);
				return;
			default:
				capture.ended ??= { row: "approvals_unavailable", kind };
				counters.add(`ended.${kind}`);
				await this.endTurn(session);
		}
	}

	/**
	 * The ONE sender of a permission answer. `null` answers `cancelled`. An option is
	 * sent only when it is one of the request's and its kind is `allow_once` or
	 * `reject_once`: an option that persists anything is never sent, on any path.
	 */
	answerPermission(
		pending: { readonly request: PermissionRequest; readonly resolve: (value: unknown) => void },
		optionId: string | null,
	): boolean {
		const option =
			optionId === null
				? undefined
				: pending.request.options.find((candidate) => candidate.optionId === optionId);
		if (option === undefined || (option.kind !== "allow_once" && option.kind !== "reject_once")) {
			pending.resolve({ outcome: { outcome: "cancelled" } });
			return optionId === null;
		}
		pending.resolve({ outcome: { outcome: "selected", optionId: option.optionId } });
		return true;
	}

	/** A request a package makes through its session (requirement 22): never one of the core's own. */
	async sessionSend(
		session: AcpSession,
		method: string,
		params: Readonly<Record<string, AcpValue>>,
	): Promise<AcpValue> {
		if (RESERVED_METHODS.includes(method)) throw new Error(`the core sends ${method} itself`);
		const conn = this.conn;
		if (conn === undefined || !session.isOpen) throw new ConnectionClosed();
		return conn.request(method, { ...params, sessionId: session.sessionId });
	}

	/** `classifyFailure`, failing closed: a throw is `other`. */
	classify(turn: TurnOutcome): FailureKind {
		return this.classifyOrNull(turn) ?? "other";
	}

	/** `classifyFailure` on a returned prompt: `null` only when the package vouches for the text. */
	classifyOrNull(turn: TurnOutcome): FailureKind | null {
		try {
			return this.pkg.classifyFailure(turn);
		} catch {
			return "other";
		}
	}
}
