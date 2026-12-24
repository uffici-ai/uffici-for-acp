/**
 * A brief becomes one prompt and one post (#3258): the request's time limit on the
 * monotonic clock, the ack as soon as the session is known, one turn at a time per
 * conversation, the outcome table, and the one `request_closed` line.
 */

import { activityFor } from "../activity.ts";
import { AI_IDENTITY_LINES } from "../ai-identity.ts";
import { attachmentsPart } from "../files/prefetch.ts";
import { takeAttachments } from "../files/tools.ts";
import type { HarnessPackage, MappedQuestion } from "../harness-package.ts";
import type { LogShipper } from "../log/shipper.ts";
import { recallPart } from "../memory/recall.ts";
import {
	type EndedKind,
	FAILURE_ROWS,
	OUTCOMES,
	type OutcomeRow,
	outcomeFor,
	type RowId,
	STANDING_ROWS,
	sentenceOf,
} from "../outcomes.ts";
import {
	DelimiterExhausted,
	entryPart,
	framePrompt,
	type PromptBlocks,
	type PromptPart,
} from "../prompt/frame.ts";
import {
	PLATFORM_HINT,
	renderSystemBlock,
	type SystemInstructions,
	systemInstructions,
} from "../prompt/system.ts";
import { QUESTION_FEATURE, questionPost } from "../questions.ts";
import type { DriftCause } from "../readiness.ts";
import type { Clock, Frame, PostInput, WireClient } from "../wire/client.ts";
import {
	type AcpClient,
	type AcpSession,
	type PromptResult,
	SessionGone,
	type TurnCapture,
	TurnEnd,
} from "./client.ts";
import { newTurnStats, type TurnStats } from "./counters.ts";

/** The stops after which a prompt stays in the session: ACP drops a refused one, and a cancel may come first. */
const KEPT_STOPS: ReadonlySet<string> = new Set(["end_turn", "max_tokens", "max_turn_requests"]);

/** The prompt is ended this long before the request's limit. */
export const DEADLINE_MARGIN_MS = 10_000;
/** A brief with less than this left is not prompted. */
export const MIN_REMAINING_MS = 15_000;
/** A brief held by a settings restart waits at most until its deadline minus this. */
export const SETTINGS_HOLD_MARGIN_MS = 30_000;

/** Heads a post that carries only files. */
export const ATTACHED_LINE = "Attached:";

/** Said when a brief carries no new message: the plugin's own sentence. */
export const NO_NEW_MESSAGES_NOTICE = "There are no new messages since your last answer.";

interface RequestState {
	readonly requestId: string;
	readonly conversationId: string;
	readonly brief: Frame;
	readonly startedAt: number;
	readonly stats: TurnStats;
	acked: boolean;
	ackState: "fresh" | "resumed" | undefined;
	closed: boolean;
	cancelledByWire: boolean;
	session?: AcpSession;
	capture?: TurnCapture;
	timers: unknown[];
	readonly abandoned: Promise<void>;
	abandon: () => void;
	/** What the last capture's tracker counted, kept across a relay's two prompts. */
	activity: Record<string, Record<string, number>>;
	/** Ends a wait that is not a prompt (an open, a hold) with a row. */
	interrupt?: ((end: TurnEnd) => void) | undefined;
	/** The deadline minus 30 seconds, from receipt: a settings hold's limit. */
	settingsLimitMs?: number;
	/** The brief's system-side block, rendered once (#3259). */
	systemBlock?: string;
	/** The left line this request's prompt carries (#3427), "" for none; taken once. */
	leftLine?: string;
	/** Resolved with the opener's entries when the companion sends it. */
	readonly opener: Promise<readonly unknown[]>;
	receiveOpener: (entries: readonly unknown[]) => void;
	/** The opener's entries, once awaited after a fresh ack. */
	openerEntries?: readonly unknown[];
	/**
	 * What memory recalled and the files the turn can reach (#3262): read once, before the
	 * first prompt, and put in the NEW prompt only — never an earlier turn, never the
	 * session's instructions, so a provider's cache of both holds.
	 */
	extras?: readonly PromptPart[];
}

export interface TurnRunnerOptions {
	readonly wire: WireClient;
	readonly client: AcpClient;
	readonly pkg: HarnessPackage;
	readonly clock: Clock;
	/** The source of a prompt's fence delimiter; the system's by default (tests seed it). */
	readonly randomBytes?: (size: number) => Uint8Array;
	/**
	 * The fixed line for a conversation whose folder was removed when the agent left it
	 * (#3427), taken once: the next brief's prompt carries it and it is dropped.
	 */
	readonly takeLeftLine?: (conversationId: string) => string | undefined;
}

export class TurnRunner {
	private readonly wire: WireClient;
	private readonly client: AcpClient;
	private readonly pkg: HarnessPackage;
	private readonly clock: Clock;
	private readonly randomBytes: ((size: number) => Uint8Array) | undefined;
	private readonly log: Pick<LogShipper, "info" | "warn">;
	private readonly requests = new Map<string, RequestState>();
	private readonly chains = new Map<string, Promise<void>>();
	private readonly folders = new Map<string, string>();

	constructor(options: TurnRunnerOptions) {
		this.wire = options.wire;
		this.client = options.client;
		this.pkg = options.pkg;
		this.clock = options.clock;
		this.log = options.wire.log;
		this.randomBytes = options.randomBytes;
		this.takeLeftLine = options.takeLeftLine;
	}

	private readonly takeLeftLine: ((conversationId: string) => string | undefined) | undefined;

	/** Takes every brief, cancel, release and forced ack of the wire, and shuts down with it. */
	attach(): void {
		this.wire.onBrief((frame) => this.brief(frame));
		this.wire.onOpener((frame) => {
			const entries = Array.isArray(frame.entries) ? frame.entries : [];
			this.requests.get(frame.requestId as string)?.receiveOpener(entries);
		});
		this.wire.onCancel((frame) => this.cancel(frame));
		this.wire.onRelease((frame) => void this.release(frame));
		this.wire.onAckForced((requestId) => this.requests.get(requestId)?.abandon());
		this.wire.onWireLost(() => this.client.shutdown());
	}

	/** Whether a request of the conversation is open here (#3427: nothing is removed while one is). */
	hasOpenRequest(conversationId: string): boolean {
		for (const request of this.requests.values()) {
			if (request.conversationId === conversationId && !request.closed) return true;
		}
		return false;
	}

	brief(frame: Frame): void {
		const requestId = frame.requestId as string;
		const conversationId = frame.conversationId as string;
		let abandon!: () => void;
		const abandoned = new Promise<void>((resolve) => {
			abandon = resolve;
		});
		let receiveOpener!: (entries: readonly unknown[]) => void;
		const opener = new Promise<readonly unknown[]>((resolve) => {
			receiveOpener = resolve;
		});
		const request: RequestState = {
			requestId,
			conversationId,
			brief: frame,
			startedAt: this.clock.now(),
			stats: newTurnStats(),
			acked: false,
			ackState: undefined,
			closed: false,
			cancelledByWire: false,
			timers: [],
			abandoned,
			abandon: () => {
				request.acked = true;
				request.ackState = "fresh";
				abandon();
			},
			activity: {},
			opener,
			receiveOpener,
		};
		this.requests.set(requestId, request);
		// Requirement 14: read once, at receipt, on the monotonic clock.
		const remaining = this.wire.remainingMs(requestId) ?? 0;
		if (remaining < MIN_REMAINING_MS) {
			this.finish(request, "deadline");
			return;
		}
		const limit = Math.min(remaining, this.pkg.turnLimitMs());
		request.timers.push(
			this.clock.setTimeout(() => this.deadline(request, "deadline"), limit - DEADLINE_MARGIN_MS),
		);
		request.settingsLimitMs = remaining - SETTINGS_HOLD_MARGIN_MS;
		const previous = this.chains.get(conversationId) ?? Promise.resolve();
		const run = previous.then(() => this.run(request));
		this.chains.set(
			conversationId,
			run.catch(() => undefined),
		);
	}

	private deadline(request: RequestState, row: RowId): void {
		if (request.closed) return;
		const capture = request.capture;
		const session = request.session;
		if (capture?.inPrompt === true && session !== undefined) {
			capture.ended ??= { row };
			void this.client.endTurn(session);
			return;
		}
		// Still waiting to be sent: `prompt` reads it and sends nothing.
		if (capture !== undefined) capture.ended ??= { row };
		this.finish(request, row);
		request.interrupt?.(new TurnEnd(row));
	}

	private cancel(frame: Frame): void {
		const request = this.requests.get(frame.requestId as string);
		if (request === undefined || request.closed) return;
		request.cancelledByWire = true;
		const capture = request.capture;
		const session = request.session;
		if (capture?.inPrompt === true && session !== undefined) {
			capture.cancelledByWire = true;
			capture.ended ??= { row: "cancelled" };
			void this.client.endTurn(session);
		} else if (capture !== undefined) capture.ended ??= { row: "cancelled" };
		this.finish(request, "cancelled");
		request.interrupt?.(new TurnEnd("cancelled"));
	}

	private async release(frame: Frame): Promise<void> {
		const conversationId = frame.conversationId as string;
		if (this.hasOpenRequest(conversationId)) {
			this.client.counts.add("releasesLeftToOpenRequest");
			return;
		}
		this.folders.delete(conversationId);
		await this.client.releaseConversation(conversationId);
	}

	/** Races a wait against the request's interruptions (deadline, cancel, settings hold). */
	private interruptible<T>(request: RequestState, work: Promise<T>): Promise<T> {
		return new Promise<T>((resolve, reject) => {
			request.interrupt = (end) => {
				request.interrupt = undefined;
				reject(end);
			};
			work.then(
				(value) => {
					request.interrupt = undefined;
					resolve(value);
				},
				(error: unknown) => {
					request.interrupt = undefined;
					reject(error);
				},
			);
		});
	}

	private ack(request: RequestState, state: "fresh" | "resumed"): void {
		if (request.acked) return;
		request.acked = true;
		request.ackState = state;
		this.wire.ack(request.requestId, "accepted", state);
	}

	private async folderFor(request: RequestState): Promise<string> {
		const known = this.folders.get(request.conversationId);
		if (known !== undefined) return known;
		const answer = await this.wire.call("files.folder", {}, { requestId: request.requestId });
		const path = answer.ok ? answer.payload.path : undefined;
		if (typeof path !== "string" || path === "") throw new TurnEnd("folder_unavailable");
		this.folders.set(request.conversationId, path);
		return path;
	}

	private async run(request: RequestState): Promise<void> {
		if (request.closed) return;
		try {
			await this.turn(request);
		} catch (error) {
			if (error instanceof TurnEnd) this.finish(request, error.row, { fault: error });
			else this.finish(request, "harness_failure");
		} finally {
			for (const timer of request.timers) this.clock.clearTimeout(timer);
			if (request.session !== undefined) request.session.busy = false;
			await this.afterTurn(request);
		}
	}

	private async afterTurn(request: RequestState): Promise<void> {
		const capture = request.capture;
		if (capture?.approved === true) await this.client.rebuildAfterApproval();
		else if (capture?.standingFault === true) await this.client.restartForStandingFault();
		if (this.client.removalOwed) await this.client.requestRemoval();
	}

	private async turn(request: RequestState): Promise<void> {
		const standing = this.client.readiness.reason;
		if (standing !== undefined) throw new TurnEnd(STANDING_ROWS[standing], { reported: true });
		const reset = request.brief.resetSession === true;
		const known = this.client.knownState(request.conversationId, reset);
		if (known !== undefined) this.ack(request, known);
		await this.waitForOpens(request);
		const folder = await this.interruptible(request, this.folderFor(request));
		let opened = await this.interruptible(
			request,
			this.released(
				request,
				this.client.openSession(
					{ conversationId: request.conversationId, folder },
					this.instructionsFor(request),
					{
						reset,
						stats: request.stats,
						abandoned: request.abandoned,
					},
				),
			),
		);
		// Before the wait for the opener: a request stopped there still frees its session.
		request.session = opened.session;
		this.ack(request, opened.state);
		// The companion sends the opener only after an accepted `fresh` ack, and before the turn.
		if (request.ackState === "fresh" && request.openerEntries === undefined) {
			request.openerEntries = await this.interruptible(request, request.opener);
		}
		let relay: string | undefined;
		let text = "";
		for (;;) {
			const session = opened.session;
			request.session = session;
			session.busy = true;
			if (request.closed) return;
			if (await this.client.checkBeforePrompt()) {
				const restarted = await this.client.restartAdapter({ boundMs: this.pkg.turnLimitMs() });
				if (!restarted.started) throw new TurnEnd("drift", { reason: "drift", cause: "home" });
			}
			if (!session.isOpen) {
				opened = await this.reopen(request, folder);
				continue;
			}
			await this.client.beforeFirstPrompt(session);
			if (request.closed) return;
			if (request.extras === undefined && relay === undefined) {
				request.extras = await this.interruptible(request, this.extrasFor(request, folder));
				if (request.closed) return;
			}
			const capture = this.client.beginCapture(session, request.stats);
			request.capture = capture;
			const told = this.instructionsFor(request).blockHash;
			let result: PromptResult;
			try {
				result = await this.client.prompt(
					session,
					this.frame(this.partsFor(request, session, relay)),
					request.stats,
				);
			} catch (error) {
				if (!(error instanceof SessionGone)) throw error;
				opened = await this.reopen(request, folder);
				continue;
			}
			this.keepActivity(request, capture);
			const prompted = this.settle(request, capture, result);
			if (relay === undefined && capture.delivered === true) this.client.told(session, told);
			text = joinText(text, prompted.text);
			if (prompted.relay !== undefined && relay === undefined && !request.closed) {
				relay = prompted.relay;
				// A command allowed earlier in this turn (#3418): the rebuild comes BEFORE the
				// relay's prompt — no prompt of any session until a restart has started — and the
				// loop reopens the session the restart closed.
				if (capture.approved === true) {
					capture.approved = false;
					const rebuilt = await this.client.rebuildAfterApproval();
					if (!rebuilt.started) {
						throw new TurnEnd("drift", { reason: "drift", cause: "home", reported: true });
					}
				}
				continue;
			}
			this.finish(request, prompted.row, {
				text,
				kind: prompted.kind,
				sentenceOnly: prompted.sentenceOnly,
				question: prompted.question,
			});
			return;
		}
	}

	private async reopen(
		request: RequestState,
		folder: string,
	): Promise<{ session: AcpSession; state: "fresh" | "resumed" }> {
		await this.waitForOpens(request);
		return this.interruptible(
			request,
			this.released(
				request,
				this.client.openSession(
					{ conversationId: request.conversationId, folder },
					this.instructionsFor(request),
					{
						reset: false,
						stats: request.stats,
					},
				),
			),
		);
	}

	/** The brief's system-side block, rendered once per request; an unreadable part is named, never quoted. */
	private blockFor(request: RequestState): string {
		request.systemBlock ??= renderSystemBlock(request.brief, (part) =>
			this.log.warn("prompt.part_unreadable", {
				event: "prompt.part_unreadable",
				requestId: request.requestId,
				part,
			}),
		);
		return request.systemBlock;
	}

	/**
	 * The ONE source of a session open's instructions (#3259): the identity lines, the
	 * platform hint, the package's limits hint read afresh, and the brief's block.
	 */
	private instructionsFor(request: RequestState): SystemInstructions {
		return systemInstructions(
			AI_IDENTITY_LINES,
			PLATFORM_HINT,
			this.pkg.limitsHint,
			this.blockFor(request),
		);
	}

	/**
	 * What one prompt is made of: the opener (a fresh session), the current instructions
	 * when the session's history was told others or it was opened with others, the reason,
	 * then the delta's entries. A relay prompt is the reason and the `approval` part.
	 */
	private partsFor(request: RequestState, session: AcpSession, relay?: string): PromptPart[] {
		const brief = request.brief;
		const changed = Array.isArray(brief.contextChanged)
			? brief.contextChanged.map((level) =>
					typeof (level as { name?: unknown }).name === "string"
						? (level as { name: string }).name
						: "",
				)
			: [];
		const reason: PromptPart = {
			kind: "reason",
			reason: typeof brief.reason === "string" ? brief.reason : "",
			...(changed.length > 0 ? { changed } : {}),
		};
		if (relay !== undefined) return [reason, { kind: "approval", relay }];
		const parts: PromptPart[] = [];
		const opener = request.openerEntries ?? [];
		if (opener.length > 0) parts.push({ kind: "opener", entries: opener });
		const { current, blockHash } = this.instructionsFor(request);
		if (blockHash !== session.toldHash || blockHash !== session.openedHash) {
			parts.push({ kind: "context_change", block: current });
		}
		request.leftLine ??= this.takeLeftLine?.(request.conversationId) ?? "";
		if (request.leftLine !== "") parts.push({ kind: "notice", text: request.leftLine });
		parts.push(reason);
		const delta = Array.isArray(brief.delta) ? brief.delta : [];
		if (delta.length === 0) parts.push({ kind: "notice", text: NO_NEW_MESSAGES_NOTICE });
		for (const entry of delta) parts.push(entryPart(entry));
		parts.push(...(request.extras ?? []));
		return parts;
	}

	/** The brief's recall and its prefetched files, as parts of the new prompt (#3262). */
	private async extrasFor(request: RequestState, folder: string): Promise<PromptPart[]> {
		const [recall, files] = await Promise.all([
			recallPart(this.wire, request.requestId, request.brief),
			attachmentsPart(request.brief, folder, this.pkg.reservedFolderNames),
		]);
		return [recall, files].filter((part): part is PromptPart => part !== undefined);
	}

	/** The prompt's blocks; a delimiter that never fits ends the request with the schema-refusal row. */
	private frame(parts: readonly PromptPart[]): PromptBlocks {
		try {
			return framePrompt(parts, {
				reservedPrefixes: this.pkg.reservedPromptPrefixes,
				...(this.randomBytes === undefined ? {} : { randomBytes: this.randomBytes }),
			});
		} catch (error) {
			if (error instanceof DelimiterExhausted) throw new TurnEnd("schema_refusal");
			throw error;
		}
	}

	/** An open the request stopped waiting for leaves its session free for others. */
	private released<T extends { session: AcpSession }>(
		request: RequestState,
		opening: Promise<T>,
	): Promise<T> {
		void opening.then(
			(opened) => {
				if (request.closed && request.session !== opened.session) opened.session.busy = false;
			},
			() => undefined,
		);
		return opening;
	}

	/** A restart's hold on opens; a settings hold ends the brief at its deadline minus 30 seconds. */
	private async waitForOpens(request: RequestState): Promise<void> {
		const hold = this.client.opensHeld;
		if (hold === undefined) return;
		if (hold.reason !== "settings") {
			await this.interruptible(request, hold.released);
			return;
		}
		const waited = this.clock.now() - request.startedAt;
		const left = (request.settingsLimitMs ?? 0) - waited;
		let timer: unknown;
		const expired = new Promise<void>((_, reject) => {
			timer = this.clock.setTimeout(
				() => reject(new TurnEnd("settings_restart")),
				Math.max(0, left),
			);
		});
		try {
			await this.interruptible(request, Promise.race([hold.released, expired]));
		} finally {
			this.clock.clearTimeout(timer);
		}
	}

	private keepActivity(request: RequestState, capture: TurnCapture): void {
		for (const [kind, outcomes] of Object.entries(capture.tracker.counts())) {
			const kept = request.activity[kind] ?? {};
			for (const [outcome, count] of Object.entries(outcomes ?? {})) {
				kept[outcome] = (kept[outcome] ?? 0) + (count ?? 0);
			}
			request.activity[kind] = kept;
		}
	}

	/**
	 * What a returned prompt posts, by the outcome table. 🔴 `classifyFailure` is asked
	 * BEFORE anything is posted, and a throw of it posts none of the turn's text.
	 */
	private settle(
		request: RequestState,
		capture: TurnCapture,
		result: PromptResult,
	): {
		row: RowId;
		text: string;
		kind?: EndedKind;
		relay?: string;
		sentenceOnly?: boolean;
		question?: MappedQuestion;
	} {
		const raw = capture.chunks.join("");
		const vetted = () =>
			raw === "" ||
			this.client.classifyOrNull({
				stopReason: "stopReason" in result ? result.stopReason : "cancelled",
				text: raw,
				parts: capture.parts,
				infoUpdates: capture.infoUpdates,
			}) !== null
				? ""
				: raw;
		// Apart from the row, which a cancel, a relay or an ended request decides first: a
		// doubt costs one repeat of the instructions.
		const failure =
			"stopReason" in result
				? this.client.classifyOrNull({
						stopReason: result.stopReason,
						text: raw,
						parts: capture.parts,
						infoUpdates: capture.infoUpdates,
					})
				: null;
		capture.delivered =
			"stopReason" in result && KEPT_STOPS.has(result.stopReason) && failure === null;
		if (capture.cancelledByWire || request.cancelledByWire) return { row: "cancelled", text: "" };
		if (capture.relay !== undefined)
			return { row: "end_turn_text", text: vetted(), relay: capture.relay };
		if (capture.ended !== undefined) {
			return {
				row: capture.ended.row,
				text: vetted(),
				...(capture.ended.kind === undefined ? {} : { kind: capture.ended.kind }),
				...(capture.question === undefined ? {} : { question: capture.question }),
			};
		}
		if ("exited" in result) return { row: "agent_exited", text: vetted() };
		if ("error" in result) {
			return {
				row: FAILURE_ROWS[this.client.classify({ error: result.error })],
				text: "",
				sentenceOnly: true,
			};
		}
		if (failure !== null) return { row: FAILURE_ROWS[failure], text: "", sentenceOnly: true };
		return { row: outcomeFor({ stopReason: result.stopReason, hasText: raw !== "" }), text: raw };
	}

	/** Closes the request with its row: the post, the done, the line, then the instance fault. */
	private finish(
		request: RequestState,
		row: RowId,
		options: {
			text?: string;
			kind?: EndedKind | undefined;
			fault?: TurnEnd;
			sentenceOnly?: boolean | undefined;
			question?: MappedQuestion | undefined;
		} = {},
	): void {
		if (request.closed) return;
		request.closed = true;
		for (const timer of request.timers) this.clock.clearTimeout(timer);
		const entry: OutcomeRow = OUTCOMES[row];
		const text = options.sentenceOnly === true ? "" : (options.text ?? "");
		let posts = 0;
		const byWire = request.cancelledByWire;
		const attachments = takeAttachments(request.requestId);
		if (!byWire) {
			if (!request.acked) this.ack(request, "fresh");
			const asked =
				entry.posted === "question" && options.question !== undefined
					? questionPost(
							options.question,
							text,
							this.wire.features.has(QUESTION_FEATURE),
							request.requestId,
						)
					: undefined;
			// #3538: what the agent wrote before its question is its own post, rendered like any
			// answer, and carries the turn's activity and files; the question post that follows
			// carries only the prompt and the card. With no such text, the question post carries
			// them itself — never an "Attached:" stub beside a question (#3539 review).
			const body =
				asked === undefined
					? (this.postText(entry, row, text, options.kind) ??
						(attachments.length > 0 && entry.outcome !== "cancelled"
							? `${ATTACHED_LINE} ${attachments.map((file) => file.name).join(", ")}`
							: undefined))
					: asked.answer;
			const activity = activityFor(request.activity as never);
			if (body !== undefined) {
				const post: PostInput = {
					text: body,
					...(activity.length > 0 ? { activity } : {}),
					...(attachments.length > 0 ? { attachments } : {}),
				};
				if (this.wire.post(request.requestId, post).sent) posts += 1;
			}
			if (asked !== undefined) {
				const post: PostInput =
					body === undefined
						? {
								...asked.post,
								...(activity.length > 0 ? { activity } : {}),
								...(attachments.length > 0 ? { attachments } : {}),
							}
						: asked.post;
				if (this.wire.post(request.requestId, post).sent) posts += 1;
			}
			const outcome =
				row === "end_turn_text" && body === undefined
					? "empty"
					: entry.outcome === "empty" && posts > 0
						? "answered"
						: entry.outcome;
			this.wire.done(
				request.requestId,
				outcome,
				outcome === "error" ? entry.errorClass : undefined,
			);
		}
		this.log.info("request_closed", {
			event: "request_closed",
			requestId: request.requestId,
			conversationId: request.conversationId,
			outcome: byWire ? "cancelled" : entry.outcome,
			...(entry.errorClass === undefined || byWire ? {} : { errorClass: entry.errorClass }),
			row,
			session: request.ackState ?? "none",
			posts,
			durationMs: Math.round(this.clock.now() - request.startedAt),
			modeConfirmed: request.stats.modeConfirmed,
			opens: request.stats.opens,
			prompts: request.stats.prompts,
			folderEntriesRemoved: request.stats.folderEntriesRemoved,
			...this.activityAttrs(request),
			...request.stats.counters.attrs(),
		});
		this.requests.delete(request.requestId);
		const fault = options.fault;
		const reason = fault?.reason ?? entry.instanceFault;
		if (reason !== undefined && fault?.reported !== true) {
			const cause: DriftCause | undefined = fault?.cause;
			this.client.reportFault(reason, cause);
		}
	}

	private activityAttrs(request: RequestState): Record<string, number> {
		const attrs: Record<string, number> = {};
		for (const [kind, outcomes] of Object.entries(request.activity)) {
			for (const [outcome, count] of Object.entries(outcomes)) {
				if (count > 0) attrs[`activity.${kind}.${outcome}`] = count;
			}
		}
		return attrs;
	}

	private postText(
		entry: OutcomeRow,
		row: RowId,
		text: string,
		kind?: EndedKind,
	): string | undefined {
		const sentence = sentenceOf(row, kind);
		switch (entry.posted) {
			case "text":
				return text === "" ? undefined : text;
			case "nothing":
			case "question":
				return undefined;
			default:
				return joinText(text, sentence ?? "") || undefined;
		}
	}
}

function joinText(first: string, second: string): string {
	if (first === "") return second;
	if (second === "") return first;
	return `${first}\n\n${second}`;
}
