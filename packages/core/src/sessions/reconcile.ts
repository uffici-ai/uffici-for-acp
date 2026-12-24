/**
 * The reconcile pass (#3427): the machine learns which of the conversations it holds
 * sessions for were deleted for good (`purged`) or are no longer the agent's (`left`),
 * and removes their session and working folder.
 *
 * At start and every six hours, on a companion that announced `reconcile`, the ids in
 * the session map, the departing ones and every working folder under the workspace's
 * `conversations/` are asked in pages of 200 (`conversations.status`) — a folder whether or
 * not a session is held for it, because a whole-store removal forgets every entry and the
 * folders must still leave when their conversations do. For `purged` or `left`: the open
 * session is closed and its removal owed; then ONE restart runs every owed removal
 * (`removeSession`, the adapter stopped — under the first package's rule the WHOLE
 * store), then the companion removes each folder (`files.remove_folder`, which asks
 * Uffici itself), then the record is dropped. A step that fails keeps the record, which
 * the next pass finishes; a session counts as removed only when its removal resolved,
 * never on the adapter's word. `trashed` closes the session and keeps everything (a
 * restore finds it). `unknown` removes nothing. Never while the plugin holds an open
 * request for that conversation.
 *
 * Kept in the data directory, ids and dates only: `reconcile.json` (the departing
 * conversations, when each was first unknown, the last pass) and `left-removed.json`
 * (the conversations removed for `left`, each kept at most 400 days, so a brief after a
 * person adds the agent back tells it its files there are gone).
 */

import { readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { CallAnswer } from "../wire/client.ts";
import type { SessionStore } from "./store.ts";

/** The feature a companion announces when it serves both housekeeping ops. */
export const RECONCILE_FEATURE = "reconcile";
/** How often a pass runs after the first. */
export const RECONCILE_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** The ids one `conversations.status` asks about. */
export const STATUS_PAGE = 200;
/** How long a conversation removed for `left` is remembered. */
export const LEFT_KEEP_MS = 400 * 24 * 60 * 60 * 1000;
/** How long a conversation reads `unknown` before the doctor names it. */
export const UNKNOWN_REPORT_MS = 30 * 24 * 60 * 60 * 1000;

/** The one platform line a brief carries after its conversation was removed for `left`. */
export const LEFT_LINE =
	"Your working folder for this conversation on this machine was removed when you left it; files that were only there are gone.";

export const RECONCILE_FILE = "reconcile.json";
export const LEFT_REMOVED_FILE = "left-removed.json";

const STATUSES = ["live", "trashed", "purged", "left", "unknown"] as const;
type Status = (typeof STATUSES)[number];
const CANONICAL = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/;

interface Departing {
	readonly status: "purged" | "left";
	/** The session whose removal is owed, until it resolved. */
	readonly sessionId?: string;
}

/** What the last pass found, for the doctor. */
export interface LastPass {
	readonly at: string;
	/** Whether the companion announced `reconcile`. */
	readonly reconcile: boolean;
	/** Whether every page of the pass got an answer. */
	readonly answered: boolean;
	/**
	 * Working folders here with no session, nothing departing, whose conversation Uffici
	 * has answered `unknown` for past {@link UNKNOWN_REPORT_MS}: never removed automatically.
	 * A live, trashed or not-yet-asked conversation's folder is never counted.
	 */
	readonly orphanFolders: number;
}

interface ReconcileFile {
	departing: Record<string, Departing>;
	unknownSince: Record<string, string>;
	lastPass?: LastPass;
}

/** The wire a pass speaks: the companion's features and its calls. */
export interface ReconcileWire {
	readonly features: ReadonlySet<string>;
	call(op: string, params: Readonly<Record<string, unknown>>): Promise<CallAnswer>;
	readonly log: {
		info(message: string, fields: Readonly<Record<string, unknown>>): void;
		warn(message: string, fields: Readonly<Record<string, unknown>>): void;
	};
}

/** The sessions a pass closes and removes. */
export interface ReconcileSessions {
	/**
	 * Closes the conversation's open session and owes its removal, WITHOUT running it: the
	 * pass's one {@link requestRemoval} runs every owed removal in one restart.
	 */
	oweConversationRemoval(conversationId: string): Promise<unknown>;
	/** Closes the conversation's open session and keeps its entry. */
	closeConversation(conversationId: string): Promise<void>;
	/** Runs every owed removal. */
	requestRemoval(): Promise<unknown>;
}

export interface ReconcilerOptions {
	readonly wire: ReconcileWire;
	readonly store: SessionStore;
	readonly sessions: ReconcileSessions;
	readonly dataDir: string;
	/** Whether the plugin holds an open request for the conversation. */
	readonly hasOpenRequest: (conversationId: string) => boolean;
	/** The companion's workspace, from its hello, if known. */
	readonly workspace: () => string | undefined;
	/** The wall clock, in milliseconds since the epoch. */
	readonly now?: () => number;
}

function readJson(path: string): unknown {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return undefined;
	}
}

function writeJson(path: string, value: unknown): void {
	const temporary = `${path}.tmp`;
	writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
	renameSync(temporary, path);
}

/** The reconcile record; an unreadable or malformed file reads empty. */
export function readReconcileFile(dataDir: string): ReconcileFile {
	const raw = readJson(join(dataDir, RECONCILE_FILE)) as Partial<ReconcileFile> | undefined;
	const out: ReconcileFile = { departing: {}, unknownSince: {} };
	if (typeof raw !== "object" || raw === null) return out;
	for (const [id, value] of Object.entries(raw.departing ?? {})) {
		const status = (value as { status?: unknown })?.status;
		const sessionId = (value as { sessionId?: unknown })?.sessionId;
		if (!CANONICAL.test(id) || (status !== "purged" && status !== "left")) continue;
		out.departing[id] = typeof sessionId === "string" ? { status, sessionId } : { status };
	}
	for (const [id, value] of Object.entries(raw.unknownSince ?? {})) {
		if (CANONICAL.test(id) && typeof value === "string" && ISO.test(value))
			out.unknownSince[id] = value;
	}
	const last = raw.lastPass;
	if (
		typeof last === "object" &&
		last !== null &&
		typeof last.at === "string" &&
		typeof last.reconcile === "boolean" &&
		typeof last.answered === "boolean" &&
		Number.isInteger(last.orphanFolders)
	) {
		out.lastPass = last;
	}
	return out;
}

/** The conversations removed for `left`, by when; entries past 400 days are dropped on read. */
export function readLeftRemoved(dataDir: string, now: number): Record<string, string> {
	const raw = readJson(join(dataDir, LEFT_REMOVED_FILE));
	const out: Record<string, string> = {};
	if (typeof raw !== "object" || raw === null) return out;
	for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
		if (!CANONICAL.test(id) || typeof value !== "string" || !ISO.test(value)) continue;
		if (now - Date.parse(value) <= LEFT_KEEP_MS) out[id] = value;
	}
	return out;
}

/** Counts of statuses, for the pass's log line. */
type Counts = Record<Status, number>;

export class Reconciler {
	private readonly options: ReconcilerOptions;
	private readonly now: () => number;
	private running: Promise<void> | undefined;

	constructor(options: ReconcilerOptions) {
		this.options = options;
		this.now = options.now ?? Date.now;
	}

	/** One pass; a pass asked while one runs joins it. */
	pass(): Promise<void> {
		this.running ??= this.run().finally(() => {
			this.running = undefined;
		});
		return this.running;
	}

	/**
	 * The fixed line for a conversation removed for `left`, once: the id is dropped. A
	 * conversation never removed answers undefined.
	 */
	takeLeftLine(conversationId: string): string | undefined {
		const { dataDir } = this.options;
		const removed = readLeftRemoved(dataDir, this.now());
		if (removed[conversationId] === undefined) return undefined;
		delete removed[conversationId];
		try {
			writeJson(join(dataDir, LEFT_REMOVED_FILE), removed);
		} catch {
			// Said once more on the next brief rather than never.
		}
		return LEFT_LINE;
	}

	private async run(): Promise<void> {
		const { wire, store, dataDir } = this.options;
		const record = readReconcileFile(dataDir);
		if (!wire.features.has(RECONCILE_FEATURE)) {
			record.lastPass = this.lastPass(false, false, record, []);
			this.save(record);
			return;
		}
		const held = new Set(store.all().map(([id]) => id));
		const folders = this.folders();
		const ids = [...new Set([...held, ...Object.keys(record.departing), ...folders])].filter((id) =>
			CANONICAL.test(id),
		);
		const { statuses, answered } = await this.statuses(ids);
		const counts: Counts = { live: 0, trashed: 0, purged: 0, left: 0, unknown: 0 };
		const nowIso = new Date(this.now()).toISOString();
		for (const id of ids) {
			const status = statuses.get(id) ?? "unknown";
			counts[status] += 1;
			if (status === "unknown") record.unknownSince[id] ??= nowIso;
			else delete record.unknownSince[id];
			if (this.options.hasOpenRequest(id)) continue;
			if (status === "purged" || status === "left") {
				const entry = store.get(id);
				const previous = record.departing[id];
				record.departing[id] =
					entry !== undefined
						? { status, sessionId: entry.sessionId }
						: previous?.sessionId !== undefined
							? { status, sessionId: previous.sessionId }
							: { status };
				// Recorded before anything is removed: a crash leaves the next pass to finish.
				this.save(record);
				// Without an entry too: a session nobody prompted yet is open and in no map.
				await this.options.sessions.oweConversationRemoval(id);
			} else if (status === "live" || status === "trashed") {
				// Restored, or the agent added back: nothing is removed.
				delete record.departing[id];
				if (status === "trashed") await this.options.sessions.closeConversation(id);
			}
		}
		await this.finishDeparting(record);
		// Only the ids this pass asked about keep a first-unknown date.
		const asked = new Set(ids);
		for (const id of Object.keys(record.unknownSince)) {
			if (!asked.has(id)) delete record.unknownSince[id];
		}
		record.lastPass = this.lastPass(true, answered, record, folders);
		this.save(record);
		wire.log.info("reconcile.pass", { event: "reconcile.pass", answered, ...counts });
	}

	/** Each departing conversation: its session's removal, then its folder, then its record. */
	private async finishDeparting(record: ReconcileFile): Promise<void> {
		const { store, wire, sessions } = this.options;
		const departing = Object.keys(record.departing).filter(
			(id) => !this.options.hasOpenRequest(id),
		);
		if (departing.some((id) => this.owed(record.departing[id]))) await sessions.requestRemoval();
		for (const id of departing) {
			const rec = record.departing[id];
			if (rec === undefined) continue;
			// 🔴 Only once its removal resolved: never on the close's or the adapter's word.
			if (this.owed(rec) || store.get(id) !== undefined) continue;
			const answer = await wire.call("files.remove_folder", { conversationId: id });
			const removed = answer.ok && answer.payload.removed === true;
			if (!removed) {
				const reason = answer.ok ? answer.payload.reason : answer.error.class;
				wire.log.warn("reconcile.folder_kept", {
					event: "reconcile.folder_kept",
					conversationId: id,
					status: rec.status,
					reason: typeof reason === "string" ? reason : "unknown",
				});
				continue;
			}
			delete record.departing[id];
			delete record.unknownSince[id];
			if (rec.status === "left") this.rememberLeft(id);
			this.save(record);
			wire.log.info("reconcile.removed", {
				event: "reconcile.removed",
				conversationId: id,
				status: rec.status,
				sessionStore: rec.sessionId !== undefined,
				folder: true,
				entry: true,
			});
		}
	}

	private owed(rec: Departing | undefined): boolean {
		return rec?.sessionId !== undefined && this.options.store.owed().includes(rec.sessionId);
	}

	private async statuses(
		ids: readonly string[],
	): Promise<{ statuses: Map<string, Status>; answered: boolean }> {
		const statuses = new Map<string, Status>();
		let answered = true;
		for (let at = 0; at < ids.length; at += STATUS_PAGE) {
			const page = ids.slice(at, at + STATUS_PAGE);
			const answer = await this.options.wire.call("conversations.status", {
				conversationIds: page,
			});
			if (!answer.ok) {
				answered = false;
				continue;
			}
			const found = answer.payload.statuses as Record<string, unknown> | undefined;
			for (const id of page) {
				const status = found?.[id];
				if ((STATUSES as readonly unknown[]).includes(status)) statuses.set(id, status as Status);
			}
		}
		return { statuses, answered };
	}

	private rememberLeft(id: string): void {
		const { dataDir } = this.options;
		const removed = readLeftRemoved(dataDir, this.now());
		removed[id] = new Date(this.now()).toISOString();
		try {
			writeJson(join(dataDir, LEFT_REMOVED_FILE), removed);
		} catch {
			// The line is a courtesy: its loss removes nothing more.
		}
	}

	private lastPass(
		reconcile: boolean,
		answered: boolean,
		record: ReconcileFile,
		folders: readonly string[],
	): LastPass {
		return {
			at: new Date(this.now()).toISOString(),
			reconcile,
			answered,
			orphanFolders: this.orphanFolders(record, folders),
		};
	}

	/** The canonical conversation-id folders under the workspace's `conversations/`. */
	private folders(): string[] {
		const workspace = this.options.workspace();
		if (workspace === undefined) return [];
		try {
			return readdirSync(join(workspace, "conversations")).filter((name) => CANONICAL.test(name));
		} catch {
			return [];
		}
	}

	/** Folders no session holds, nothing removes, and Uffici has not known past the window. */
	private orphanFolders(record: ReconcileFile, folders: readonly string[]): number {
		const held = new Set(this.options.store.all().map(([id]) => id));
		const now = this.now();
		return folders.filter((name) => {
			if (held.has(name) || record.departing[name] !== undefined) return false;
			const since = record.unknownSince[name];
			return since !== undefined && now - Date.parse(since) >= UNKNOWN_REPORT_MS;
		}).length;
	}

	private save(record: ReconcileFile): void {
		try {
			writeJson(join(this.options.dataDir, RECONCILE_FILE), record);
		} catch {
			// The next pass asks again; nothing is removed on a record that was not kept.
		}
	}
}
