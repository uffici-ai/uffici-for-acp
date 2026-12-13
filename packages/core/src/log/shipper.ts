/**
 * The plugin's own log lines and its harness's standard error, on their way to the
 * companion as `logs.push` (sources `plugin` and `harness`, #3421).
 *
 * The plugin redacts nothing: secret shapes are the companion's redactor's, which
 * it applies to every line it is handed. The plugin's part is the bounds and ONE
 * rule — a line that contains the wire token anywhere (its message, its logger or
 * an attribute) is dropped whole, before it is queued. A harness package may add
 * one line filter for paths only it knows.
 *
 * A line carries ids, closed codes, counts and durations: never a frame, a prompt,
 * a post's text, a tool's arguments or results, or a file name. That is the
 * callers' rule; this module only keeps what they hand it bounded.
 */

import type { LogEntry } from "../harness-package.ts";

export type LogLevel = "debug" | "info" | "warn" | "error";

/** One line as `logs.push` carries it. */
export interface PushEntry {
	readonly ts: string;
	readonly source: "plugin" | "harness";
	readonly level: LogLevel;
	readonly logger?: string;
	readonly message: string;
	readonly attrs?: Readonly<Record<string, string | number | boolean>>;
}

/** What the shipper hands its sender: the call's answer, read for its floors and flags. */
export type PushAnswer =
	| { readonly ok: true; readonly payload: Readonly<Record<string, unknown>> }
	| { readonly ok: false };

export const MAX_ENTRIES_PER_PUSH = 500;
/** The most one push carries, in bytes of its entries (#3421 requirement 1): 200 KiB. */
export const MAX_PUSH_BYTES = 200 * 1024;
export const MAX_MESSAGE_CHARS = 16_000;
export const MAX_ATTR_VALUE_CHARS = 512;
export const MAX_ATTRS_BYTES = 4_096;
export const MAX_QUEUED_ENTRIES = 5_000;
export const MAX_QUEUED_BYTES = 2 * 1024 * 1024;
export const PUSH_DEADLINE_MS = 10_000;
export const PUSH_INTERVAL_MS = 10_000;
export const LOGGER_MAX_CHARS = 256;

const LEVELS: readonly LogLevel[] = ["debug", "info", "warn", "error"];

export interface ShipperOptions {
	/** Sends one `logs.push` payload; resolves with the call's answer. */
	readonly push: (payload: { entries: PushEntry[] }) => Promise<PushAnswer>;
	/** The wire token while it is held; a line containing it is dropped. */
	readonly token: () => string | undefined;
	/** A harness package's filter, applied after the bounds: `null` drops the line. */
	readonly filter?: (entry: LogEntry) => LogEntry | null;
	/** The wall clock, for each line's timestamp. */
	readonly wallNow?: () => number;
	/** The logger name every line carries. */
	readonly logger?: string;
	/** Sees every line the shipper queued, after its bounds, its filter and the token check. */
	readonly mirror?: (entry: LogEntry) => void;
}

/** Clips `text` to `max` characters. */
function clip(text: string, max: number): string {
	return text.length <= max ? text : text.slice(0, max);
}

/** Whether any string in `value`, at any depth, contains the token. */
function containsToken(value: unknown, token: string | undefined): boolean {
	if (token === undefined || token === "") return false;
	if (typeof value === "string") return value.includes(token);
	if (typeof value === "object" && value !== null) {
		return Object.entries(value).some(
			([key, item]) => key.includes(token) || containsToken(item, token),
		);
	}
	return false;
}

/** The attributes held to their bounds: each value clipped, the whole line's held to its bytes. */
export function boundAttrs(
	attrs: Readonly<Record<string, unknown>> | undefined,
): Record<string, string | number | boolean> | undefined {
	if (attrs === undefined) return undefined;
	const out: Record<string, string | number | boolean> = {};
	let bytes = 2;
	for (const [key, raw] of Object.entries(attrs)) {
		if (raw === undefined) continue;
		const value =
			typeof raw === "number" || typeof raw === "boolean"
				? raw
				: clip(
						typeof raw === "string" ? raw : (JSON.stringify(raw) ?? String(raw)),
						MAX_ATTR_VALUE_CHARS,
					);
		const cost = Buffer.byteLength(JSON.stringify({ [key]: value })) - 1;
		if (bytes + cost > MAX_ATTRS_BYTES) break;
		bytes += cost;
		out[key] = value;
	}
	return Object.keys(out).length === 0 ? undefined : out;
}

export class LogShipper {
	private queue: PushEntry[] = [];
	private queuedBytes = 0;
	private inFlight: Promise<void> | undefined;
	private floor: LogLevel = "debug";
	private pausedUntil = 0;
	/** Lines dropped by the queue's bounds, by the floor or as `disabled`. */
	dropped = 0;
	/** Lines dropped because they contained the wire token. */
	refused = 0;

	constructor(private readonly options: ShipperOptions) {}

	/** The lines waiting, oldest first; for tests and counts. */
	get queued(): readonly PushEntry[] {
		return this.queue;
	}

	debug(message: string, attrs?: Readonly<Record<string, unknown>>): void {
		this.log("debug", message, attrs);
	}
	info(message: string, attrs?: Readonly<Record<string, unknown>>): void {
		this.log("info", message, attrs);
	}
	warn(message: string, attrs?: Readonly<Record<string, unknown>>): void {
		this.log("warn", message, attrs);
	}
	error(message: string, attrs?: Readonly<Record<string, unknown>>): void {
		this.log("error", message, attrs);
	}

	/**
	 * Queues one line of the harness's standard error (#3421 requirement 1), under the same
	 * bounds, token check and package filter as the plugin's own. Its level is fixed (the
	 * package fixes how much the harness writes); the companion applies the agent's harness
	 * floor, never the plugin's.
	 */
	harness(line: string): void {
		this.queueLine("harness", "info", line, undefined);
	}

	/** Queues one line, bounded; a line holding the wire token is dropped whole. */
	log(level: LogLevel, message: string, attrs?: Readonly<Record<string, unknown>>): void {
		if (LEVELS.indexOf(level) < LEVELS.indexOf(this.floor)) {
			this.dropped += 1;
			return;
		}
		this.queueLine("plugin", level, message, attrs);
	}

	private queueLine(
		source: PushEntry["source"],
		level: LogLevel,
		message: string,
		attrs: Readonly<Record<string, unknown>> | undefined,
	): void {
		const token = this.options.token();
		if (containsToken({ message, ...(attrs ?? {}) }, token)) {
			this.refused += 1;
			return;
		}
		const bounded = boundAttrs(attrs);
		let entry: LogEntry | null = {
			ts: new Date((this.options.wallNow ?? Date.now)()).toISOString(),
			source,
			level,
			logger: clip(
				source === "harness" ? "stderr" : (this.options.logger ?? "uffici"),
				LOGGER_MAX_CHARS,
			),
			message: clip(message, MAX_MESSAGE_CHARS),
			...(bounded === undefined ? {} : { attrs: bounded }),
		};
		if (this.options.filter !== undefined) entry = this.options.filter(entry);
		if (entry === null || containsToken(entry, token)) {
			if (entry !== null) this.refused += 1;
			return;
		}
		this.options.mirror?.(entry);
		this.enqueue([entry as unknown as PushEntry], false);
	}

	private enqueue(entries: PushEntry[], front: boolean): void {
		const size = (entry: PushEntry) => Buffer.byteLength(JSON.stringify(entry));
		this.queue = front ? [...entries, ...this.queue] : [...this.queue, ...entries];
		this.queuedBytes += entries.reduce((sum, entry) => sum + size(entry), 0);
		while (this.queue.length > MAX_QUEUED_ENTRIES || this.queuedBytes > MAX_QUEUED_BYTES) {
			const oldest = this.queue.shift() as PushEntry;
			this.queuedBytes -= size(oldest);
			this.dropped += 1;
		}
	}

	/** Pushes up to 500 lines, one push at a time; resolves when that push is answered. */
	flush(): Promise<void> {
		if (this.inFlight !== undefined) return this.inFlight;
		if (this.queue.length === 0 || (this.options.wallNow ?? Date.now)() < this.pausedUntil) {
			return Promise.resolve();
		}
		// At most MAX_ENTRIES_PER_PUSH lines and MAX_PUSH_BYTES; a single line is always within it.
		let take = 0;
		let bytes = 0;
		while (take < Math.min(this.queue.length, MAX_ENTRIES_PER_PUSH)) {
			const size = Buffer.byteLength(JSON.stringify(this.queue[take]));
			if (take > 0 && bytes + size > MAX_PUSH_BYTES) break;
			bytes += size;
			take += 1;
		}
		const batch = this.queue.splice(0, take);
		this.queuedBytes -= batch.reduce(
			(sum, entry) => sum + Buffer.byteLength(JSON.stringify(entry)),
			0,
		);
		this.inFlight = this.options
			.push({ entries: batch })
			.then((answer) => this.settle(batch, answer))
			.catch(() => this.enqueue(batch, true))
			.finally(() => {
				this.inFlight = undefined;
			});
		return this.inFlight;
	}

	private settle(batch: PushEntry[], answer: PushAnswer): void {
		if (!answer.ok) {
			this.enqueue(batch, true);
			return;
		}
		const { busy, disabled, pluginLevel, retryAfterSeconds } = answer.payload;
		if (typeof pluginLevel === "string" && LEVELS.includes(pluginLevel as LogLevel)) {
			this.floor = pluginLevel as LogLevel;
		}
		if (disabled === true) {
			this.dropped += batch.length + this.queue.length;
			this.queue = [];
			this.queuedBytes = 0;
			const wait = typeof retryAfterSeconds === "number" ? retryAfterSeconds : 60;
			this.pausedUntil = (this.options.wallNow ?? Date.now)() + wait * 1000;
			return;
		}
		if (busy === true) this.enqueue(batch, true);
	}
}
