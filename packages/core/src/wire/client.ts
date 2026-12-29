/**
 * The plugin's client of the companion's local wire.
 *
 * One WebSocket over the unix socket `UFFICI_WIRE_SOCKET` names. The client says
 * hello (before the companion's arrives, so nothing in it depends on what the
 * companion supports), sends `ready` only when the core says the instance can
 * answer, hands each brief to the core, and carries the core's acks, posts and
 * dones back — every outbound frame checked against the copied schema first,
 * every inbound one before it is read. It holds the request ledger, so a brief
 * delivered again never produces a second post (one it closed with an error runs
 * again); the call tunnel, held under the
 * companion's bound; and the plugin's own log lines, shipped as `logs.push`.
 *
 * 🔴 The wire token is SECRET-CLASS: read at every connect, held in memory only,
 * and never logged, never put in an error, never inside a frame dump. No log line
 * here carries a frame, a prompt, a post's text, a tool's arguments or results,
 * or a file name — ids, closed codes, counts and durations only.
 *
 * This module names no harness and no vendor.
 */

import { randomUUID } from "node:crypto";

import WebSocket from "ws";

import { type CallErrorClass, INSTRUCTIONS } from "../call-instructions.ts";
import type { HarnessPackage, Instance, LogEntry, NotReadyReason } from "../harness-package.ts";
import { LogShipper, PUSH_DEADLINE_MS, PUSH_INTERVAL_MS } from "../log/shipper.ts";
import { PLUGIN_VERSION } from "../version.ts";
import { EXIT, WIRE_SOCKET_VARIABLE, wireAddress } from "./address.ts";
import { encodeFrame, judgeFrame, MAX_CALL_PAYLOAD_BYTES } from "./frames.ts";
import {
	boundDrift,
	type HelloDrift,
	type HelloFacts,
	HelloUnavailable,
	helloFacts,
	newProcessId,
	pluginHello,
} from "./hello.ts";
import {
	boundInstanceFacts,
	boundInstanceReport,
	type InstanceReport,
	writeInstanceReport,
} from "./instance-report.ts";
import { type ClosedOutcome, type ErrorClass, RequestLedger } from "./ledger.ts";
import { hasOpSchema, validFrame, validOpPayload } from "./schema.ts";
import { readWireToken } from "./token.ts";

// ─── The numbers ───────────────────────────────────────────────────────────

/** A post's text bound: the platform's, lower than the wire schema's 131,072. */
export const MAX_POST_TEXT_CHARS = 100_000;
/** Posts one request may carry. */
export const MAX_POSTS_PER_REQUEST = 64;
/** Calls in flight on one connection: under the companion's 32, so it never answers "too many". */
export const MAX_CALLS_IN_FLIGHT = 24;
/** A brief the core has not acknowledged by then is acknowledged by the client, inside the companion's 30 s. */
export const FORCED_ACK_MS = 25_000;
export const RECONNECT_FIRST_MS = 250;
export const RECONNECT_CAP_MS = 10_000;
export const RECONNECT_JITTER = 0.2;
/** No completed hello for this long in a row: the plugin stops. */
export const WIRE_LOST_MS = 120_000;
/** The bound on the core's hook when the wire is lost or the plugin is stopped. */
export const SHUTDOWN_HOOK_MS = 5_000;
/** The bound on the last log push as the plugin stops. */
export const FINAL_PUSH_MS = 2_000;
export const CALL_DEFAULT_DEADLINE_MS = 30_000;
export const CALL_MAX_DEADLINE_MS = 300_000;
/** One line written to standard error: at most this many characters. */
export const STDERR_MAX_CHARS = 500;

/** What the core needs of a companion; without one, every brief is told to upgrade it. */
export const REQUIRED_FEATURES = ["redelivery", "tools", "files", "conversationFolders"] as const;
/** The one sentence a brief gets from a companion that lacks a required feature. */
export const OUTDATED_COMPANION_SENTENCE =
	"This agent's companion is older than its plugin needs. Run `uffici upgrade` on its machine.";

/**
 * The feature an op needs in the companion's hello. An op not named here is wire
 * v1's base. An op a later change adds is added here with its feature name.
 */
export const OP_FEATURES: Readonly<Record<string, string>> = {
	"tools.list": "tools",
	"tools.call": "tools",
	"tools.rerun": "rerun",
	"memory.recall": "memory",
	"memory.remember": "memory",
	"memory.forget": "memory",
	"memory.unfold": "memory",
	"files.download": "files",
	"files.upload": "files",
	"files.folder": "conversationFolders",
	"status.report": "statusReport",
	"instance.report": "instanceReport",
	"approvals.open": "approvals",
	"approvals.read": "approvals",
	"approvals.claim": "approvals",
};

/** The companion's feature that lets the plugin call `instance.report` (#3432). */
export const INSTANCE_REPORT_FEATURE = "instanceReport";
/** The companion's feature that lets an `instance.report` carry `models` (#3605). */
export const INSTANCE_MODELS_FEATURE = "instanceModels";
/**
 * The companion's feature that relays a `refresh` frame and lets an `instance.report`
 * carry `catalogRefresh` (#3606) — announced only beside {@link INSTANCE_MODELS_FEATURE}.
 */
export const CATALOG_REFRESH_FEATURE = "catalogRefresh";

/** The feature each optional post field needs. */
export const POST_FIELD_FEATURES = {
	question: "question",
	citations: "tools",
	activity: "tools",
	attachments: "files",
} as const;

const OP_PATTERN = /^[a-z][a-z0-9_.-]{0,127}$/;

/** The sentence a post refused locally carries, by refusal. */
export const POST_SENTENCES = {
	text_too_long: `The reply is longer than Uffici accepts (${MAX_POST_TEXT_CHARS.toLocaleString("en-US")} characters); send it in shorter parts.`,
	too_many_posts: `This answer already has ${MAX_POSTS_PER_REQUEST} messages, the most one answer may have; finish it.`,
} as const;

// ─── Types ────────────────────────────────────────────────────────────────

/** A monotonic clock and its timers; tests replace it. */
export interface Clock {
	now(): number;
	setTimeout(callback: () => void, ms: number): unknown;
	clearTimeout(handle: unknown): void;
}

export const systemClock: Clock = {
	now: () => performance.now(),
	setTimeout: (callback, ms) => setTimeout(callback, ms),
	clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export type AckOutcome = "accepted" | "deferred" | "rejected";
export type SessionState = "fresh" | "resumed";
export type DoneOutcome = ClosedOutcome;

/** Why the client refused to send something the core asked for. */
export type Refusal =
	| "unknown_request"
	| "closed"
	| "already_acknowledged"
	| "not_acknowledged"
	| "text_too_long"
	| "too_many_posts"
	| "deadline_passed"
	| "feature_missing"
	| "invalid_frame"
	| "not_connected";

export type SendAnswer =
	| { readonly sent: true }
	| { readonly sent: false; readonly refusal: Refusal; readonly sentence?: string };

export interface PostInput {
	readonly text: string;
	readonly question?: {
		readonly id: string;
		readonly choices: readonly string[];
		readonly multiSelect: boolean;
	};
	readonly citations?: readonly string[];
	readonly activity?: readonly { readonly tool: string; readonly summary: string }[];
	readonly attachments?: readonly {
		readonly id: string;
		readonly name: string;
		readonly ref: string;
	}[];
}

export type CallAnswer =
	| { readonly ok: true; readonly payload: Readonly<Record<string, unknown>> }
	| {
			readonly ok: false;
			readonly error: {
				readonly class: CallErrorClass;
				readonly instruction: string;
				readonly upstream?: unknown;
			};
	  };

export interface CallOptions {
	/** The request the call is made for; added to the payload as `requestId` when it has none. */
	readonly requestId?: string;
	/** 1 to 300,000 ms; 30,000 when absent. */
	readonly deadlineMs?: number;
}

/** A frame the companion sent, as the core receives it: read-only, unknown fields kept. */
export type Frame = Readonly<Record<string, unknown>>;

/** The companion's feature that lets a `status.report` carry `detail` (#3515). */
export const STATUS_DETAIL_FEATURE = "statusDetail";

export interface StatusReport {
	readonly ready: boolean;
	readonly reason?: NotReadyReason;
	/** Which part is at fault, one word (#3515); only beside a reason. */
	readonly detail?: string;
}

export interface WireClientOptions {
	readonly pkg: HarnessPackage;
	readonly instance: Instance;
	readonly env?: NodeJS.ProcessEnv;
	readonly pluginVersion?: string;
	/**
	 * What the core read of the harness's drift, for the hello's slots: a value, or a reader
	 * asked again for every hello (#3421: the instance's drift as its last start read it).
	 * A reader that throws leaves the hello without drift; it never stops one.
	 */
	readonly drift?: HelloDrift | (() => Promise<HelloDrift | undefined>);
	readonly clock?: Clock;
	/** The machine's wall clock, read only when a brief arrives. */
	readonly wallNow?: () => number;
	readonly random?: () => number;
	/** Where the one line of a failure goes, before the wire is up or as the plugin exits. */
	readonly stderr?: (line: string) => void;
	/** Where SIGTERM is heard; the process by default. */
	readonly signals?: Pick<NodeJS.Process, "on" | "off">;
	readonly processId?: string;
	/** Sees every log line the plugin queues for the companion (a development build's local file). */
	readonly logMirror?: (entry: LogEntry) => void;
}

interface LiveRequest {
	readonly conversationId: string;
	acked: boolean;
	ackTimer?: unknown;
}

interface PendingCall {
	readonly op: string;
	readonly text: string;
	sent: boolean;
	readonly timer: unknown;
	readonly resolve: (answer: CallAnswer) => void;
}

function localError(errorClass: CallErrorClass): CallAnswer {
	return { ok: false, error: { class: errorClass, instruction: INSTRUCTIONS[errorClass] } };
}

function refuse(refusal: Refusal, sentence?: string): SendAnswer {
	return sentence === undefined ? { sent: false, refusal } : { sent: false, refusal, sentence };
}

function deepFreeze<T>(value: T): T {
	if (typeof value === "object" && value !== null) {
		for (const item of Object.values(value)) deepFreeze(item);
		Object.freeze(value);
	}
	return value;
}

/** The delay before reconnect `attempt` (from 1): 250 ms doubling to 10 s, ±20%. */
export function reconnectDelayMs(attempt: number, random: () => number = Math.random): number {
	const base = Math.min(RECONNECT_FIRST_MS * 2 ** Math.max(0, attempt - 1), RECONNECT_CAP_MS);
	return base * (1 + (random() * 2 - 1) * RECONNECT_JITTER);
}

type Handler<T> = (value: T) => void;

export class WireClient {
	/** The plugin's own log lines, shipped as `logs.push`. */
	readonly log: LogShipper;
	/** The request ledger, which survives a restart. */
	readonly ledger: RequestLedger;
	/** Counts of what the client refused or ignored: never a frame. */
	readonly stats = { invalidInbound: 0, unknownResults: 0, ignoredFrames: 0 };

	private readonly clock: Clock;
	private readonly env: NodeJS.ProcessEnv;
	private readonly processId: string;
	private token: string | undefined;
	private facts: HelloFacts | undefined;
	private socket = "";
	private ws: WebSocket | undefined;
	private greeted = false;
	private featureSet: ReadonlySet<string> = new Set();
	private hello: Frame | undefined;

	private readyWanted = false;
	private readySent = false;
	private desiredStatus: StatusReport | undefined;
	private sentStatusKey: string | undefined;
	private desiredInstance: InstanceReport | undefined;
	private sentInstanceKey: string | undefined;

	private readonly live = new Map<string, LiveRequest>();
	private readonly calls = new Map<string, PendingCall>();
	private queue: string[] = [];
	private inFlight = 0;

	private attempt = 0;
	private reconnectTimer: unknown;
	private wireLostTimer: unknown;
	private pushTimer: unknown;
	private stopping = false;
	private hookCalled = false;
	private finished: Promise<number> | undefined;
	private finish: ((code: number) => void) | undefined;

	private readonly briefHandlers: Handler<Frame>[] = [];
	private readonly openerHandlers: Handler<Frame>[] = [];
	private readonly cancelHandlers: Handler<Frame>[] = [];
	private readonly releaseHandlers: Handler<Frame>[] = [];
	private readonly ackForcedHandlers: Handler<string>[] = [];
	private readonly greetedHandlers: Handler<Frame>[] = [];
	private readonly settingsHandlers: Handler<Frame>[] = [];
	private readonly refreshHandlers: Handler<Frame>[] = [];
	private readonly wireLostHooks: (() => void | Promise<void>)[] = [];
	private readonly onSigterm = () => void this.close();

	constructor(private readonly options: WireClientOptions) {
		this.clock = options.clock ?? systemClock;
		this.env = options.env ?? process.env;
		this.processId = options.processId ?? newProcessId();
		this.ledger = new RequestLedger({
			...(options.instance.dataDir === "" ? {} : { dataDir: options.instance.dataDir }),
			now: () => this.clock.now(),
			wallNow: () => this.wallNow(),
		});
		const filter = options.pkg.logLineFilter;
		this.log = new LogShipper({
			push: (payload) => this.call("logs.push", payload, { deadlineMs: PUSH_DEADLINE_MS }),
			token: () => this.token,
			wallNow: () => this.wallNow(),
			...(filter === undefined ? {} : { filter }),
			...(options.logMirror === undefined ? {} : { mirror: options.logMirror }),
		});
	}

	// ─── What the core reads ────────────────────────────────────────────────

	/** The companion's features, from its last hello; empty before one. */
	get features(): ReadonlySet<string> {
		return this.featureSet;
	}

	/** The companion's last hello, whole and read-only, unknown fields kept. */
	get companionHello(): Frame | undefined {
		return this.hello;
	}

	/** Whether a connection has completed its hellos now. */
	get connected(): boolean {
		return this.greeted;
	}

	/** The milliseconds left before a request's deadline, counted from its receipt. */
	remainingMs(requestId: string): number | undefined {
		return this.ledger.remainingMs(requestId);
	}

	/** The companion's hello was received: on every connection, after the client took it. */
	onGreeted(handler: Handler<Frame>): void {
		this.greetedHandlers.push(handler);
	}

	onBrief(handler: Handler<Frame>): void {
		this.briefHandlers.push(handler);
	}
	onOpener(handler: Handler<Frame>): void {
		this.openerHandlers.push(handler);
	}
	onCancel(handler: Handler<Frame>): void {
		this.cancelHandlers.push(handler);
	}
	onRelease(handler: Handler<Frame>): void {
		this.releaseHandlers.push(handler);
	}
	/** A `settings` frame (#3433): never answered. */
	onSettings(handler: Handler<Frame>): void {
		this.settingsHandlers.push(handler);
	}
	/**
	 * A `refresh` frame (#3606): never answered on the wire. Handed on only while the
	 * companion announces {@link CATALOG_REFRESH_FEATURE} beside the catalog's own feature.
	 */
	onRefresh(handler: Handler<Frame>): void {
		this.refreshHandlers.push(handler);
	}
	/** Whether the companion relays `refresh` frames and takes `catalogRefresh` (#3606). */
	get catalogRefreshes(): boolean {
		return (
			this.featureSet.has(CATALOG_REFRESH_FEATURE) && this.featureSet.has(INSTANCE_MODELS_FEATURE)
		);
	}
	onAckForced(handler: Handler<string>): void {
		this.ackForcedHandlers.push(handler);
	}
	/**
	 * A hook for when the wire is lost or the plugin stops; every hook added runs, together,
	 * bounded to 5 s.
	 */
	onWireLost(hook: () => void | Promise<void>): void {
		this.wireLostHooks.push(hook);
	}

	// ─── Lifecycle ──────────────────────────────────────────────────────────

	/**
	 * Connects and keeps connecting until stopped. Resolves to the exit code: 0 for
	 * a stop, non-zero for a missing setting, an undescribable harness or a wire
	 * lost for {@link WIRE_LOST_MS}.
	 */
	connect(): Promise<number> {
		if (this.finished !== undefined) return this.finished;
		this.finished = new Promise((resolve) => {
			this.finish = resolve;
		});
		void this.start();
		return this.finished;
	}

	private async readDrift(): Promise<HelloDrift | undefined> {
		const drift = this.options.drift;
		if (typeof drift !== "function") return drift;
		try {
			return await drift();
		} catch {
			return undefined;
		}
	}

	private async start(): Promise<void> {
		const socket = this.env[WIRE_SOCKET_VARIABLE];
		if (socket === undefined || socket === "") {
			this.say(`${WIRE_SOCKET_VARIABLE} is not set; the companion starts this program`);
			this.end(EXIT.misconfigured);
			return;
		}
		try {
			const drift = await this.readDrift();
			this.facts = await helloFacts(this.options.pkg, this.options.instance, {
				pluginVersion: this.options.pluginVersion ?? PLUGIN_VERSION,
				processId: this.processId,
				...(drift === undefined ? {} : { drift }),
			});
		} catch (error) {
			const missing = error instanceof HelloUnavailable ? error.missing : "the harness";
			this.say(`no hello was sent: ${missing} cannot be read, and no budget is invented`);
			this.end(EXIT.failed);
			return;
		}
		if (this.facts.droppedInstanceFields.length > 0) {
			this.log.warn("acp.instance_fact_dropped", {
				event: "acp.instance_fact_dropped",
				fields: [...this.facts.droppedInstanceFields],
			});
		}
		this.socket = socket;
		(this.options.signals ?? process).on("SIGTERM", this.onSigterm);
		this.armWireLost();
		this.schedulePush();
		this.open();
	}

	/** Stops: no brief is accepted, the core's hook runs (5 s), the last lines go, the connection closes. */
	async close(): Promise<number> {
		if (this.finished === undefined) return EXIT.clean;
		if (this.stopping) return this.finished;
		this.stopping = true;
		this.clock.clearTimeout(this.reconnectTimer);
		this.clock.clearTimeout(this.wireLostTimer);
		await this.runHook();
		if (this.greeted) await this.bounded(() => this.log.flush(), FINAL_PUSH_MS);
		this.ws?.close(1000, "");
		this.end(EXIT.clean);
		return this.finished;
	}

	private end(code: number): void {
		this.stopping = true;
		for (const timer of [this.reconnectTimer, this.wireLostTimer, this.pushTimer]) {
			this.clock.clearTimeout(timer);
		}
		const ws = this.ws;
		this.ws = undefined;
		this.greeted = false;
		for (const request of this.live.values()) this.clock.clearTimeout(request.ackTimer);
		this.queue = [];
		for (const [callId] of this.calls) this.resolveCall(callId, localError("upstream_failed"));
		(this.options.signals ?? process).off("SIGTERM", this.onSigterm);
		ws?.terminate();
		this.finish?.(code);
	}

	private async runHook(): Promise<void> {
		if (this.hookCalled || this.wireLostHooks.length === 0) return;
		this.hookCalled = true;
		const hooks = [...this.wireLostHooks];
		await this.bounded(
			() => Promise.allSettled(hooks.map(async (hook) => hook())),
			SHUTDOWN_HOOK_MS,
		);
	}

	/** Runs `work`, giving up on it after `ms` on the client's clock; never throws. */
	private bounded(work: () => Promise<unknown>, ms: number): Promise<void> {
		return new Promise((resolve) => {
			const timer = this.clock.setTimeout(resolve, ms);
			work()
				.catch(() => {
					this.log.warn("wire.hook_failed");
				})
				.finally(() => {
					this.clock.clearTimeout(timer);
					resolve();
				});
		});
	}

	private wallNow(): number {
		return (this.options.wallNow ?? Date.now)();
	}

	/** One bounded line to standard error. Never a frame, a value or the token. */
	private say(text: string): void {
		const line = `uffici plugin: ${text}`.slice(0, STDERR_MAX_CHARS);
		(this.options.stderr ?? ((out: string) => process.stderr.write(`${out}\n`)))(line);
	}

	private armWireLost(): void {
		if (this.wireLostTimer !== undefined) return;
		this.wireLostTimer = this.clock.setTimeout(() => void this.wireLost(), WIRE_LOST_MS);
	}

	private disarmWireLost(): void {
		this.clock.clearTimeout(this.wireLostTimer);
		this.wireLostTimer = undefined;
	}

	private async wireLost(): Promise<void> {
		if (this.stopping) return;
		this.stopping = true;
		this.clock.clearTimeout(this.reconnectTimer);
		this.log.error("wire.lost", { seconds: WIRE_LOST_MS / 1000 });
		await this.runHook();
		this.say(`no companion completed a hello for ${WIRE_LOST_MS / 1000} seconds; stopping`);
		this.end(EXIT.failed);
	}

	private schedulePush(): void {
		this.pushTimer = this.clock.setTimeout(() => {
			if (this.greeted) void this.log.flush();
			if (!this.stopping) this.schedulePush();
		}, PUSH_INTERVAL_MS);
	}

	// ─── The connection ─────────────────────────────────────────────────────

	/**
	 * A reconnect: the drift is read again first (#3421 — every hello carries the reading
	 * as it stands), then the connection opens.
	 */
	private reopen(): void {
		if (typeof this.options.drift !== "function") {
			this.open();
			return;
		}
		void this.readDrift().then((read) => {
			if (this.stopping || this.facts === undefined) return;
			const { drift: _previous, ...rest } = this.facts;
			const drift = boundDrift(read);
			this.facts = { ...rest, ...(drift === undefined ? {} : { drift }) };
			this.open();
		});
	}

	private open(): void {
		if (this.stopping) return;
		const facts = this.facts as HelloFacts;
		let token: string;
		try {
			token = readWireToken(this.env);
		} catch {
			this.log.warn("wire.token_unreadable");
			this.scheduleReconnect();
			return;
		}
		this.token = token;
		const hello = pluginHello(facts, token);
		if (!validFrame("hello", hello)) {
			this.log.error("wire.frame_invalid", { type: "hello" });
			this.say("the plugin's hello does not match the wire's contract");
			this.end(EXIT.failed);
			return;
		}
		const ws = new WebSocket(wireAddress(this.socket));
		this.ws = ws;
		this.greeted = false;
		ws.on("open", () => ws.send(encodeFrame(hello)));
		ws.on("message", (data, isBinary) => this.receive(ws, isBinary ? undefined : data.toString()));
		ws.on("error", () => {
			// The close that follows decides; the error carries the socket's path.
		});
		ws.on("close", (code) => this.closed(ws, code));
	}

	private scheduleReconnect(): void {
		if (this.stopping) return;
		this.attempt += 1;
		this.reconnectTimer = this.clock.setTimeout(
			() => this.reopen(),
			reconnectDelayMs(this.attempt, this.options.random),
		);
	}

	private closed(ws: WebSocket, code: number): void {
		if (ws !== this.ws) return;
		this.ws = undefined;
		const wasGreeted = this.greeted;
		this.greeted = false;
		for (const [callId, call] of this.calls) {
			if (call.sent) this.resolveCall(callId, localError("upstream_failed"));
		}
		for (const request of this.live.values()) {
			if (!request.acked) {
				this.clock.clearTimeout(request.ackTimer);
				request.ackTimer = undefined;
			}
		}
		if (this.stopping) return;
		this.log.warn("wire.disconnected", { code, greeted: wasGreeted });
		this.armWireLost();
		this.scheduleReconnect();
	}

	private receive(ws: WebSocket, raw: string | undefined): void {
		if (ws !== this.ws) return;
		const judged = judgeFrame(raw);
		if (judged.disposition !== "valid") {
			const call = judged.callId === undefined ? undefined : this.calls.get(judged.callId);
			if (call?.sent === true && judged.frame?.type === "result") {
				// A result over its bound or out of its shape fails the call it names; the wire stays up.
				this.resolveCall(judged.callId as string, localError("malformed_payload"));
				return;
			}
			this.stats.invalidInbound += 1;
			this.log.warn("wire.frame_refused", { reason: judged.disposition });
			ws.close(
				1000,
				judged.disposition === "malformed_payload" ? "malformed_frame" : judged.disposition,
			);
			return;
		}
		const frame = judged.frame as Frame;
		if (!this.greeted) {
			if (frame.type !== "hello" || typeof frame.companionVersion !== "string") {
				this.stats.invalidInbound += 1;
				this.log.warn("wire.frame_refused", { reason: "hello_required" });
				ws.close(1000, "malformed_frame");
				return;
			}
			this.greet(frame);
			return;
		}
		switch (frame.type) {
			case "brief":
				this.receiveBrief(frame);
				return;
			case "opener":
				if (this.live.has(frame.requestId as string)) this.emit(this.openerHandlers, frame);
				return;
			case "cancel":
				this.receiveCancel(frame);
				return;
			case "release":
				this.ledger.release(frame.conversationId as string);
				this.emit(this.releaseHandlers, frame);
				return;
			case "result":
				this.receiveResult(frame);
				return;
			case "settings":
				this.emit(this.settingsHandlers, frame);
				return;
			case "refresh":
				if (this.catalogRefreshes) {
					this.emit(this.refreshHandlers, frame);
					return;
				}
				this.stats.ignoredFrames += 1;
				this.log.debug("wire.frame_ignored", { type: "refresh" });
				return;
			default:
				this.stats.ignoredFrames += 1;
				this.log.debug("wire.frame_ignored", { type: String(frame.type) });
		}
	}

	private greet(hello: Frame): void {
		this.greeted = true;
		this.attempt = 0;
		this.disarmWireLost();
		const features = Array.isArray(hello.features) ? (hello.features as string[]) : [];
		this.featureSet = new Set(features);
		this.hello = deepFreeze(structuredClone(hello));
		this.readySent = false;
		this.sentStatusKey = undefined;
		this.sentInstanceKey = undefined;
		const missing = this.missingFeatures();
		this.log.info("wire.connected", { features: features.length, missingRequired: missing.length });
		if (this.readyWanted) this.sendReady();
		void this.sendStatusIfOwed();
		void this.sendInstanceIfOwed();
		this.pump();
		this.emit(this.greetedHandlers, this.hello);
	}

	private missingFeatures(): string[] {
		return REQUIRED_FEATURES.filter((feature) => !this.featureSet.has(feature));
	}

	private emit<T>(handlers: readonly Handler<T>[], value: T): void {
		for (const handler of handlers) {
			try {
				handler(value);
			} catch (error) {
				this.log.error("wire.handler_failed", {
					errorName: error instanceof Error ? error.name : "unknown",
				});
			}
		}
	}

	/** Sends one frame after checking it against its schema; never while unconnected. */
	private send(name: string, frame: Record<string, unknown>, requestId?: string): SendAnswer {
		const text = encodeFrame(frame);
		if (!validFrame(name, frame)) {
			this.log.error("wire.frame_invalid", { type: name });
			if (requestId !== undefined && name === "post") this.finishInternal(requestId);
			return refuse("invalid_frame");
		}
		if (!this.greeted || this.ws === undefined) return refuse("not_connected");
		this.ws.send(text);
		return { sent: true };
	}

	// ─── Ready and the not-ready report ─────────────────────────────────────

	/** The instance can answer: `ready` goes now, and again after every reconnect while it holds. */
	ready(): void {
		this.readyWanted = true;
		if (this.greeted && !this.readySent) this.sendReady();
		void this.sendInstanceIfOwed();
	}

	private sendReady(): void {
		const facts = this.facts as HelloFacts;
		if (this.send("ready", { v: 1, type: "ready", harnessVersion: facts.harnessVersion }).sent) {
			this.readySent = true;
		}
	}

	/**
	 * The instance's state, as `status.report`: sent only to a companion whose
	 * features name it, only when it differs from the last one sent on this
	 * connection, and again after every reconnect. A not-ready report also stops
	 * `ready` being sent after a reconnect until {@link ready} is called again.
	 */
	reportStatus(status: StatusReport): Promise<void> {
		this.desiredStatus = status.ready
			? { ready: true }
			: {
					ready: false,
					...(status.reason === undefined ? {} : { reason: status.reason }),
					...(status.reason === undefined || status.detail === undefined
						? {}
						: { detail: status.detail }),
				};
		if (!status.ready) this.readyWanted = false;
		const sent = this.sendStatusIfOwed();
		void this.sendInstanceIfOwed();
		return sent;
	}

	/**
	 * The instance's facts (#3432): `instance.report`, sent only to a companion whose
	 * features name `instanceReport`, only after readiness spoke on this connection
	 * (`ready` or a `status.report`), only when it differs from the last one sent, and
	 * again after every reconnect. A part outside the wire's bounds is dropped, naming
	 * the field. The last report sent is kept as `instance-report.json`.
	 */
	reportInstance(report: InstanceReport): Promise<void> {
		this.desiredInstance = report;
		return this.sendInstanceIfOwed();
	}

	private async sendInstanceIfOwed(): Promise<void> {
		const wanted = this.desiredInstance;
		if (wanted === undefined || !this.greeted || !this.featureSet.has(INSTANCE_REPORT_FEATURE)) {
			return;
		}
		if (!this.readyWanted && this.desiredStatus === undefined) return;
		const { payload, dropped } = boundInstanceReport(
			wanted,
			this.featureSet.has(INSTANCE_MODELS_FEATURE),
			this.catalogRefreshes,
		);
		const key = JSON.stringify(payload);
		if (key === this.sentInstanceKey) return;
		this.sentInstanceKey = key;
		if (dropped.length > 0) {
			this.log.warn("acp.instance_fact_dropped", {
				event: "acp.instance_fact_dropped",
				fields: [...dropped],
			});
		}
		const answer = await this.call("instance.report", payload, { deadlineMs: PUSH_DEADLINE_MS });
		if (!answer.ok) {
			if (this.sentInstanceKey === key) this.sentInstanceKey = undefined;
			return;
		}
		writeInstanceReport(this.options.instance.dataDir, payload);
	}

	/** The model the instance runs now, for the next hello's `instance.model` (#3432). */
	setInstanceModel(model: string | undefined): void {
		const facts = this.facts;
		if (facts === undefined || model === facts.namedModel) return;
		const bounded = boundInstanceFacts({
			...(model === undefined ? {} : { model }),
			...(facts.instance.adapterVersion === undefined
				? {}
				: { adapterVersion: facts.instance.adapterVersion }),
		});
		if (bounded.dropped.length > 0) {
			this.log.warn("acp.instance_fact_dropped", {
				event: "acp.instance_fact_dropped",
				fields: [...bounded.dropped],
			});
		}
		const { namedModel: _named, ...rest } = facts;
		this.facts = {
			...rest,
			instance: bounded.instance,
			...(model === undefined ? {} : { namedModel: model }),
		};
	}

	private async sendStatusIfOwed(): Promise<void> {
		const wanted = this.desiredStatus;
		if (wanted === undefined || !this.greeted || !this.featureSet.has("statusReport")) return;
		// #3515: `detail` only to a companion that announced it — an older one's schema
		// refuses the field, and the whole report with it, on every retry.
		const { detail, ...withoutDetail } = wanted;
		const desired: StatusReport =
			detail !== undefined && this.featureSet.has(STATUS_DETAIL_FEATURE) ? wanted : withoutDetail;
		const key = JSON.stringify(desired);
		if (key === this.sentStatusKey) return;
		this.sentStatusKey = key;
		const answer = await this.call(
			"status.report",
			{ ...desired },
			{ deadlineMs: PUSH_DEADLINE_MS },
		);
		if (!answer.ok && this.sentStatusKey === key) this.sentStatusKey = undefined;
	}

	// ─── Briefs, acks, posts, dones ─────────────────────────────────────────

	private receiveBrief(frame: Frame): void {
		if (this.stopping) return;
		const requestId = frame.requestId as string;
		const failed = this.ledger.dropFailed(requestId);
		if (failed !== undefined) {
			// Delivered again after this plugin closed it with an error: the done never took
			// (a closed request is never offered again), so the error was most likely the
			// companion going away under the turn, and the person has no answer. It runs
			// again, from nothing. At least once, as after a harness restart: if the first
			// post landed, the person may see that sentence (or partial text) again, a
			// lasting fault answers its sentence twice, and the turn's tool calls may repeat;
			// the request's deadline bounds it.
			this.log.info("wire.redelivery_rerun", { requestId, posts: failed.posts });
		}
		const record = this.ledger.get(requestId);
		if (record !== undefined && (record.posts > 0 || record.state === "closed")) {
			// Delivered again after this plugin posted or closed: no second post, nothing runs.
			const live = this.live.get(requestId);
			this.clock.clearTimeout(live?.ackTimer);
			this.live.delete(requestId);
			// An error-closed record was dropped above, so the outcome is never `error` here.
			const outcome: ClosedOutcome = record.posts > 0 ? "answered" : (record.outcome ?? "empty");
			this.send("ack", { v: 1, type: "ack", requestId, outcome: "accepted", session: "resumed" });
			this.send("done", { v: 1, type: "done", requestId, outcome });
			this.ledger.close(requestId, outcome);
			this.log.info("wire.redelivery_answered", { requestId, posts: record.posts });
			return;
		}
		const held = this.live.get(requestId);
		if (held !== undefined) {
			// Delivered again while open with nothing posted: the core already holds it.
			if (held.acked) {
				this.send("ack", { v: 1, type: "ack", requestId, outcome: "accepted", session: "resumed" });
			} else if (held.ackTimer === undefined) {
				held.ackTimer = this.clock.setTimeout(() => this.forceAck(requestId), FORCED_ACK_MS);
			}
			return;
		}
		this.ledger.receive(requestId, frame.conversationId as string, frame.deadline as string);
		const request: LiveRequest = { conversationId: frame.conversationId as string, acked: false };
		this.live.set(requestId, request);
		const missing = this.missingFeatures();
		if (missing.length > 0) {
			this.log.warn("wire.companion_outdated", { requestId, missing: missing.length });
			this.ack(requestId, "accepted", "fresh");
			this.post(requestId, { text: OUTDATED_COMPANION_SENTENCE });
			this.done(requestId, "error", "internal");
			return;
		}
		request.ackTimer = this.clock.setTimeout(() => this.forceAck(requestId), FORCED_ACK_MS);
		this.emit(this.briefHandlers, frame);
	}

	private forceAck(requestId: string): void {
		const request = this.live.get(requestId);
		if (request === undefined || request.acked) return;
		request.ackTimer = undefined;
		if (this.ack(requestId, "accepted", "fresh").sent) {
			this.log.warn("wire.ack_forced", { requestId });
			this.emit(this.ackForcedHandlers, requestId);
		}
	}

	private receiveCancel(frame: Frame): void {
		const requestId = frame.requestId as string;
		const request = this.live.get(requestId);
		if (request !== undefined) {
			this.clock.clearTimeout(request.ackTimer);
			this.live.delete(requestId);
			this.ledger.close(requestId, "cancelled");
		}
		this.log.info("wire.cancelled", { requestId, reason: String(frame.reason) });
		this.emit(this.cancelHandlers, frame);
	}

	private stateOf(requestId: string): LiveRequest | Refusal {
		const request = this.live.get(requestId);
		if (request !== undefined) return request;
		return this.ledger.get(requestId)?.state === "closed" ? "closed" : "unknown_request";
	}

	/** The core's one acknowledgement of a brief; a second is refused. */
	ack(requestId: string, outcome: AckOutcome, session: SessionState): SendAnswer {
		const request = this.stateOf(requestId);
		if (typeof request === "string") return refuse(request);
		if (request.acked) return refuse("already_acknowledged");
		const answer = this.send("ack", { v: 1, type: "ack", requestId, outcome, session }, requestId);
		if (!answer.sent) return answer;
		request.acked = true;
		this.clock.clearTimeout(request.ackTimer);
		request.ackTimer = undefined;
		if (outcome === "rejected") {
			this.live.delete(requestId);
			this.ledger.forget(requestId);
		}
		return answer;
	}

	/** One post on an acknowledged request, bounded before it is sent. */
	post(requestId: string, post: PostInput): SendAnswer {
		const request = this.stateOf(requestId);
		if (typeof request === "string") return refuse(request);
		if (!request.acked) return refuse("not_acknowledged");
		if (post.text.length > MAX_POST_TEXT_CHARS) {
			return refuse("text_too_long", POST_SENTENCES.text_too_long);
		}
		if ((this.ledger.get(requestId)?.posts ?? 0) >= MAX_POSTS_PER_REQUEST) {
			return refuse("too_many_posts", POST_SENTENCES.too_many_posts);
		}
		if ((this.ledger.remainingMs(requestId) ?? 0) <= 0) return refuse("deadline_passed");
		for (const [field, feature] of Object.entries(POST_FIELD_FEATURES)) {
			if (post[field as keyof PostInput] !== undefined && !this.featureSet.has(feature)) {
				return refuse("feature_missing");
			}
		}
		const answer = this.send("post", { v: 1, type: "post", requestId, ...post }, requestId);
		if (answer.sent) this.ledger.recordPost(requestId);
		return answer;
	}

	/** Closes an acknowledged request. */
	done(requestId: string, outcome: DoneOutcome, errorClass?: ErrorClass): SendAnswer {
		const request = this.stateOf(requestId);
		if (typeof request === "string") return refuse(request);
		if (!request.acked) return refuse("not_acknowledged");
		const answer = this.send(
			"done",
			{
				v: 1,
				type: "done",
				requestId,
				outcome,
				...(errorClass === undefined ? {} : { errorClass }),
			},
			requestId,
		);
		if (answer.sent) {
			this.live.delete(requestId);
			this.ledger.close(requestId, outcome, errorClass);
		}
		return answer;
	}

	/** A frame the client built did not match the wire: the request ends `error` / `internal`. */
	private finishInternal(requestId: string): void {
		const request = this.live.get(requestId);
		if (request === undefined) return;
		if (!request.acked) this.ack(requestId, "accepted", "fresh");
		this.done(requestId, "error", "internal");
	}

	// ─── Calls ──────────────────────────────────────────────────────────────

	/**
	 * One call through the companion. Answered by the companion, or locally — with
	 * the copied sentence — for a deadline passed, a call over the bound, a lost
	 * connection or an op this companion does not carry. Sent at most once; at most
	 * {@link MAX_CALLS_IN_FLIGHT} in flight, the rest queued in arrival order.
	 */
	call(
		op: string,
		params: Readonly<Record<string, unknown>> = {},
		options: CallOptions = {},
	): Promise<CallAnswer> {
		if (!OP_PATTERN.test(op)) return Promise.resolve(localError("malformed_payload"));
		const deadlineMs = Math.min(
			CALL_MAX_DEADLINE_MS,
			Math.max(1, Math.floor(options.deadlineMs ?? CALL_DEFAULT_DEADLINE_MS)),
		);
		const payload =
			options.requestId !== undefined && !Object.hasOwn(params, "requestId")
				? { ...params, requestId: options.requestId }
				: params;
		const callId = randomUUID();
		const frame = { v: 1, type: "call", callId, op, deadlineMs, payload };
		const text = encodeFrame(frame);
		if (Buffer.byteLength(text) > MAX_CALL_PAYLOAD_BYTES) {
			this.log.warn("wire.call_refused", { op, reason: "over_bound" });
			return Promise.resolve(localError("malformed_payload"));
		}
		// Checked as it will be read: what the encoding drops (an undefined field) is not sent.
		const sent = JSON.parse(text) as Record<string, unknown>;
		if (
			!validFrame("call", sent) ||
			(hasOpSchema(op, "request") && !validOpPayload(op, "request", sent.payload))
		) {
			this.log.error("wire.frame_invalid", { type: "call", op });
			return Promise.resolve(localError("malformed_payload"));
		}
		if (this.stopping && this.finished !== undefined && this.ws === undefined) {
			return Promise.resolve(localError("upstream_failed"));
		}
		return new Promise((resolve) => {
			const timer = this.clock.setTimeout(() => this.expireCall(callId), deadlineMs);
			this.calls.set(callId, { op, text, sent: false, timer, resolve });
			this.queue.push(callId);
			this.pump();
		});
	}

	/** How many calls are in flight now, and how many wait. */
	get callCounts(): { readonly inFlight: number; readonly queued: number } {
		return { inFlight: this.inFlight, queued: this.queue.length };
	}

	private pump(): void {
		while (this.greeted && this.ws !== undefined && this.inFlight < MAX_CALLS_IN_FLIGHT) {
			const callId = this.queue.shift();
			if (callId === undefined) return;
			const call = this.calls.get(callId) as PendingCall;
			const feature = OP_FEATURES[call.op];
			if (feature !== undefined && !this.featureSet.has(feature)) {
				this.resolveCall(callId, localError("unknown_op"));
				continue;
			}
			call.sent = true;
			this.inFlight += 1;
			this.ws.send(call.text);
		}
	}

	private expireCall(callId: string): void {
		const call = this.calls.get(callId);
		if (call === undefined) return;
		if (!call.sent) this.queue = this.queue.filter((id) => id !== callId);
		this.log.info("wire.call_timed_out", { op: call.op, sent: call.sent });
		this.resolveCall(callId, localError("timed_out"));
	}

	private resolveCall(callId: string, answer: CallAnswer): void {
		const call = this.calls.get(callId);
		if (call === undefined) return;
		this.calls.delete(callId);
		this.clock.clearTimeout(call.timer);
		if (call.sent) this.inFlight -= 1;
		call.resolve(answer);
		this.pump();
	}

	private receiveResult(frame: Frame): void {
		const callId = frame.callId as string;
		const call = this.calls.get(callId);
		if (call === undefined || !call.sent) {
			// Late (the plugin gave up) or never asked for: discarded.
			this.stats.unknownResults += 1;
			this.log.debug("wire.result_unknown");
			return;
		}
		if (frame.error !== undefined) {
			const error = frame.error as {
				class: CallErrorClass;
				instruction: string;
				upstream?: unknown;
			};
			this.resolveCall(callId, {
				ok: false,
				error: {
					class: error.class,
					instruction: error.instruction,
					...(error.upstream === undefined ? {} : { upstream: error.upstream }),
				},
			});
			return;
		}
		const payload = frame.payload as Record<string, unknown>;
		if (hasOpSchema(call.op, "result") && !validOpPayload(call.op, "result", payload)) {
			this.log.warn("wire.result_refused", { op: call.op });
			this.resolveCall(callId, localError("malformed_payload"));
			return;
		}
		this.resolveCall(callId, { ok: true, payload });
	}
}
