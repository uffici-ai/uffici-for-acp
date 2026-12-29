/**
 * The request ledger: what this plugin did for each request the companion handed
 * it, so a brief delivered again never produces a second post — except one this
 * plugin closed with an error, which runs again (`dropFailed`): that error never
 * reached the platform, or the request would not be offered again.
 *
 * In memory it holds each open request's conversation, state, post count and
 * deadline. On disk (`$UFFICI_PLUGIN_DATA/ledger.json`) it keeps, for every request
 * that was posted on or closed, its ids, a state and a count — never text — so the
 * guarantee survives a restart of the plugin. The file is written after every post
 * and every `done`: to a temporary file, synced, then renamed over the old one, at
 * mode 0600.
 *
 * A deadline is the time remaining when the brief arrived, counted from then on a
 * monotonic clock: the machine's wall clock is read once, at receipt, and never
 * compared again — so a clock set forward afterwards ends no request early. A
 * machine running ahead of the platform at receipt shortens the request by as
 * much: a stated limit. A crash between sending a post and writing its record can
 * repeat that one post: a stated limit too.
 */

import {
	closeSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	writeSync,
} from "node:fs";
import { join } from "node:path";

/** The ledger file's name inside the plugin's data directory. */
export const LEDGER_FILE = "ledger.json";
/** At most this many records are kept; the oldest closed ones go first. */
export const MAX_LEDGER_RECORDS = 2_000;
/** A closed record is kept this long after it closed. */
export const CLOSED_RECORD_TTL_MS = 24 * 60 * 60 * 1000;

/** How a request ended, as `done` said it (or `cancelled` by the companion). */
export type ClosedOutcome = "answered" | "empty" | "error" | "cancelled";
export type ErrorClass = "harness_error" | "model_error" | "timeout" | "cancelled" | "internal";

/** One request, as the ledger holds it. Ids, a state and a count: never text. */
export interface LedgerRecord {
	readonly requestId: string;
	readonly conversationId: string;
	state: "open" | "closed";
	posts: number;
	outcome?: ClosedOutcome;
	errorClass?: ErrorClass;
	/** Wall-clock milliseconds when it closed, for the 24-hour bound across restarts. */
	closedAt?: number;
	/** Monotonic milliseconds at which the deadline passes; in memory only. */
	deadlineAt?: number;
}

export interface LedgerOptions {
	/** The plugin's data directory; absent keeps the ledger in memory only. */
	readonly dataDir?: string;
	/** A monotonic clock in milliseconds. */
	readonly now: () => number;
	/** The machine's wall clock in milliseconds, read only at receipt and at close. */
	readonly wallNow: () => number;
}

const ERROR_CLASSES = new Set(["harness_error", "model_error", "timeout", "cancelled", "internal"]);
const OUTCOMES = new Set(["answered", "empty", "error", "cancelled"]);

export class RequestLedger {
	private readonly records = new Map<string, LedgerRecord>();

	constructor(private readonly options: LedgerOptions) {
		this.load();
	}

	/** The ledger file's path, or `undefined` when the ledger is in memory only. */
	get path(): string | undefined {
		return this.options.dataDir === undefined || this.options.dataDir === ""
			? undefined
			: join(this.options.dataDir, LEDGER_FILE);
	}

	get(requestId: string): LedgerRecord | undefined {
		return this.records.get(requestId);
	}

	/** How many records are held; for tests and counts. */
	get size(): number {
		return this.records.size;
	}

	/**
	 * A brief arrived: the open record for it, made if new. The deadline is the time
	 * remaining now; a record already held keeps its own.
	 */
	receive(requestId: string, conversationId: string, deadline: string): LedgerRecord {
		const held = this.records.get(requestId);
		if (held !== undefined) return held;
		const remaining = Date.parse(deadline) - this.options.wallNow();
		const record: LedgerRecord = {
			requestId,
			conversationId,
			state: "open",
			posts: 0,
			deadlineAt: this.options.now() + (Number.isFinite(remaining) ? remaining : 0),
		};
		this.records.set(requestId, record);
		return record;
	}

	/** Forgets an open request nothing was posted on (it was rejected, and will come again). */
	forget(requestId: string): void {
		const record = this.records.get(requestId);
		if (record !== undefined && record.state === "open" && record.posts === 0) {
			this.records.delete(requestId);
		}
	}

	/**
	 * Drops a request this plugin closed with an error, so a redelivery runs it again
	 * from nothing; any other record is kept. Answers the dropped record.
	 */
	dropFailed(requestId: string): LedgerRecord | undefined {
		const record = this.records.get(requestId);
		if (record?.state !== "closed" || record.outcome !== "error") return undefined;
		this.records.delete(requestId);
		this.persist();
		return record;
	}

	/** The milliseconds left before the request's deadline; negative once it passed. */
	remainingMs(requestId: string): number | undefined {
		const deadlineAt = this.records.get(requestId)?.deadlineAt;
		return deadlineAt === undefined ? undefined : deadlineAt - this.options.now();
	}

	/**
	 * The conversation's open request, as this process received it: the newest record
	 * still open whose deadline has not passed. A record read back from the file is
	 * never one — it carries no deadline, so this process never answers for it — and a
	 * request closed by `done` or a cancel is none either (#3260 requirements 6, 7).
	 */
	openRequestFor(conversationId: string): string | undefined {
		let open: string | undefined;
		for (const record of this.records.values()) {
			if (
				record.conversationId === conversationId &&
				record.state === "open" &&
				record.deadlineAt !== undefined &&
				record.deadlineAt > this.options.now()
			) {
				open = record.requestId;
			}
		}
		return open;
	}

	/** A post was sent: counted, then written. */
	recordPost(requestId: string): void {
		const record = this.records.get(requestId);
		if (record === undefined) return;
		record.posts += 1;
		this.persist();
	}

	/** The request closed: its outcome recorded, then written. */
	close(requestId: string, outcome: ClosedOutcome, errorClass?: ErrorClass): void {
		const record = this.records.get(requestId);
		if (record === undefined || record.state === "closed") return;
		record.state = "closed";
		record.outcome = outcome;
		if (errorClass !== undefined) record.errorClass = errorClass;
		record.closedAt = this.options.wallNow();
		this.persist();
	}

	/** The conversation was released: every record of it is dropped. */
	release(conversationId: string): number {
		let dropped = 0;
		for (const [requestId, record] of this.records) {
			if (record.conversationId === conversationId) {
				this.records.delete(requestId);
				dropped += 1;
			}
		}
		if (dropped > 0) this.persist();
		return dropped;
	}

	/** The records worth keeping across a restart: posted on, or closed. */
	private durable(): LedgerRecord[] {
		return [...this.records.values()].filter(
			(record) => record.state === "closed" || record.posts > 0,
		);
	}

	/** Drops closed records past their age, then the oldest past the count bound. */
	private prune(): void {
		const cutoff = this.options.wallNow() - CLOSED_RECORD_TTL_MS;
		for (const [requestId, record] of this.records) {
			if (record.state === "closed" && (record.closedAt ?? 0) < cutoff)
				this.records.delete(requestId);
		}
		const excess = this.records.size - MAX_LEDGER_RECORDS;
		if (excess <= 0) return;
		// Map order is insertion order: oldest first. Closed records go before open ones.
		const order = [...this.records.values()].sort(
			(a, b) => Number(a.state === "open") - Number(b.state === "open"),
		);
		for (const record of order.slice(0, excess)) this.records.delete(record.requestId);
	}

	private persist(): void {
		this.prune();
		const path = this.path;
		if (path === undefined) return;
		const records = this.durable().map(
			({ requestId, conversationId, state, posts, outcome, errorClass, closedAt }) => ({
				requestId,
				conversationId,
				state,
				posts,
				...(outcome === undefined ? {} : { outcome }),
				...(errorClass === undefined ? {} : { errorClass }),
				...(closedAt === undefined ? {} : { closedAt }),
			}),
		);
		const dir = this.options.dataDir as string;
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const temporary = `${path}.${process.pid}.tmp`;
		const fd = openSync(temporary, "w", 0o600);
		try {
			writeSync(fd, `${JSON.stringify({ v: 1, records })}\n`);
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		renameSync(temporary, path);
	}

	/** Reads the file a previous process wrote; a missing or unreadable one starts empty. */
	private load(): void {
		const path = this.path;
		if (path === undefined) return;
		let parsed: unknown;
		try {
			parsed = JSON.parse(readFileSync(path, "utf8"));
		} catch {
			return;
		}
		const records = (parsed as { records?: unknown }).records;
		if (!Array.isArray(records)) return;
		for (const item of records) {
			const record = readRecord(item);
			if (record !== undefined) this.records.set(record.requestId, record);
		}
		this.prune();
	}
}

function readRecord(item: unknown): LedgerRecord | undefined {
	if (typeof item !== "object" || item === null) return undefined;
	const { requestId, conversationId, state, posts, outcome, errorClass, closedAt } = item as Record<
		string,
		unknown
	>;
	if (
		typeof requestId !== "string" ||
		typeof conversationId !== "string" ||
		(state !== "open" && state !== "closed") ||
		!Number.isInteger(posts)
	) {
		return undefined;
	}
	return {
		requestId,
		conversationId,
		state,
		posts: posts as number,
		...(typeof outcome === "string" && OUTCOMES.has(outcome)
			? { outcome: outcome as ClosedOutcome }
			: {}),
		...(typeof errorClass === "string" && ERROR_CLASSES.has(errorClass)
			? { errorClass: errorClass as ErrorClass }
			: {}),
		...(typeof closedAt === "number" ? { closedAt } : {}),
	};
}
