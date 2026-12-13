/**
 * The approvals a conversation has open (#3418 requirement 8): approval ids only, at
 * most {@link OPEN_APPROVALS_MAX} per conversation, newest last, kept in the plugin's
 * data directory so a restart loses nothing a later request needs (requirement 10).
 *
 * 🔴 Ids only. No command text is ever held here — not in memory between requests,
 * not on disk: the text an approval was opened for comes back from the platform only
 * for the comparison at the moment of use.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const OPEN_APPROVALS_FILE = "approvals.json";
/** A sixth id pushes the oldest out. */
export const OPEN_APPROVALS_MAX = 5;
/** How many conversations the file keeps a list for; the longest untouched goes first. */
export const OPEN_APPROVALS_CONVERSATIONS_MAX = 256;

/** An approval id as the wire spells one. */
export const APPROVAL_ID =
	/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
/** A conversation id as the map keys it. */
const CONVERSATION_ID = /^[A-Za-z0-9_.:-]{1,256}$/;

/** What the gate last saw of approvals' availability, for the doctor (requirement 11). */
export const AVAILABILITIES = ["available", "companion", "platform", "host"] as const;
export type Availability = (typeof AVAILABILITIES)[number];

export interface OpenListIo {
	readonly read: (path: string) => string;
	readonly write: (path: string, text: string) => void;
	readonly rename: (from: string, to: string) => void;
}

const defaultIo: OpenListIo = {
	read: (path) => readFileSync(path, "utf8"),
	write: (path, text) => writeFileSync(path, text, { mode: 0o600 }),
	rename: renameSync,
};

/** The file's availability, when it carries a known one. */
function availabilityOf(text: string): Availability | undefined {
	try {
		const raw = JSON.parse(text) as { availability?: unknown };
		return AVAILABILITIES.find((value) => value === raw.availability);
	} catch {
		return undefined;
	}
}

/** What the doctor reads: the gate's last observation, or `undefined`. */
export function readAvailability(
	dataDir: string,
	io: OpenListIo = defaultIo,
): Availability | undefined {
	try {
		return availabilityOf(io.read(join(dataDir, OPEN_APPROVALS_FILE)));
	} catch {
		return undefined;
	}
}

/** The file's shape: per conversation, its ids oldest first. Anything else reads as empty. */
function parse(text: string): Map<string, string[]> {
	const lists = new Map<string, string[]>();
	try {
		const raw = JSON.parse(text) as { open?: unknown };
		if (typeof raw.open !== "object" || raw.open === null || Array.isArray(raw.open)) return lists;
		for (const [conversationId, ids] of Object.entries(raw.open)) {
			if (!CONVERSATION_ID.test(conversationId) || !Array.isArray(ids)) continue;
			const kept = ids.filter((id): id is string => typeof id === "string" && APPROVAL_ID.test(id));
			if (kept.length > 0) lists.set(conversationId, kept.slice(-OPEN_APPROVALS_MAX));
		}
	} catch {
		// An unreadable file starts the list empty: an approval it named is asked for again.
	}
	return lists;
}

export class OpenApprovals {
	private lists: Map<string, string[]>;
	private availability: Availability | undefined;
	private readonly path: string;

	constructor(
		private readonly dataDir: string,
		private readonly io: OpenListIo = defaultIo,
	) {
		this.path = join(dataDir, OPEN_APPROVALS_FILE);
		let text: string | undefined;
		try {
			text = io.read(this.path);
		} catch {
			text = undefined;
		}
		this.lists = text === undefined ? new Map() : parse(text);
		this.availability = text === undefined ? undefined : availabilityOf(text);
	}

	/** Records what the gate saw of approvals' availability; written only on a change. */
	setAvailability(availability: Availability): void {
		if (this.availability === availability) return;
		this.availability = availability;
		this.commit(() => {});
	}

	/** The conversation's ids, NEWEST first. */
	newestFirst(conversationId: string): string[] {
		return [...(this.lists.get(conversationId) ?? [])].reverse();
	}

	/** Adds an id (moved to newest when already there); a sixth pushes the oldest out. */
	add(conversationId: string, approvalId: string): void {
		if (!CONVERSATION_ID.test(conversationId) || !APPROVAL_ID.test(approvalId)) return;
		this.commit((lists) => {
			const ids = (lists.get(conversationId) ?? []).filter((id) => id !== approvalId);
			ids.push(approvalId);
			lists.delete(conversationId);
			lists.set(conversationId, ids.slice(-OPEN_APPROVALS_MAX));
			while (lists.size > OPEN_APPROVALS_CONVERSATIONS_MAX) {
				const oldest = lists.keys().next().value as string;
				lists.delete(oldest);
			}
		});
	}

	/** Removes an id from the conversation's list. */
	remove(conversationId: string, approvalId: string): void {
		const ids = this.lists.get(conversationId);
		if (ids === undefined || !ids.includes(approvalId)) return;
		this.commit((lists) => {
			const left = (lists.get(conversationId) ?? []).filter((id) => id !== approvalId);
			if (left.length === 0) lists.delete(conversationId);
			else lists.set(conversationId, left);
		});
	}

	/**
	 * Written atomically, a temporary file then a rename. A write that fails keeps the
	 * change in memory: this process still claims, and a restart asks again.
	 */
	private commit(change: (lists: Map<string, string[]>) => void): void {
		const next = new Map([...this.lists].map(([key, ids]) => [key, [...ids]]));
		change(next);
		this.lists = next;
		const temporary = `${this.path}.tmp`;
		try {
			mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
			this.io.write(
				temporary,
				JSON.stringify({
					open: Object.fromEntries(next),
					...(this.availability === undefined ? {} : { availability: this.availability }),
				}),
			);
			this.io.rename(temporary, this.path);
		} catch (error) {
			throw new OpenListUnwritable(error instanceof Error ? error.name : "unknown");
		}
	}
}

/** The list could not be written; the change is kept in memory. Names no path. */
export class OpenListUnwritable extends Error {
	readonly errorName: string;
	constructor(errorName: string) {
		super("the open approvals could not be written");
		this.name = "OpenListUnwritable";
		this.errorName = errorName;
	}
}
