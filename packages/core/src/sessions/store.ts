/**
 * The durable map of conversation id to session id, in the plugin's data directory:
 * ids only, written atomically (a temporary file, then a rename).
 *
 * `owed` holds the sessions whose removal is owed — a released conversation's, a
 * reset's old one, an abandoned open's. An owed session is never resumed: it is in
 * no conversation's entry, and its removal is tried again at every plugin start
 * until `removeSession` succeeded inside a restart that started.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const SESSION_MAP_FILE = "sessions.json";

/** No space was left to write the map. */
export class DiskFull extends Error {
	constructor() {
		super("no space left for the session map");
		this.name = "DiskFull";
	}
}

export interface SessionEntry {
	readonly sessionId: string;
	/**
	 * A digest of the changeable instructions the session's history was last told
	 * (#3259): a hash, never their text. Not what the last open passed: a harness may
	 * keep a resumed session's old instructions until it compacts (#3765). A restart
	 * that loses it says the current ones once more.
	 */
	readonly blockHash?: string;
}

interface MapFile {
	sessions: Record<string, SessionEntry>;
	owed: string[];
}

export interface StoreIo {
	readonly read: (path: string) => string;
	readonly write: (path: string, text: string) => void;
	readonly rename: (from: string, to: string) => void;
}

const defaultIo: StoreIo = {
	read: (path) => readFileSync(path, "utf8"),
	write: (path, text) => writeFileSync(path, text, { mode: 0o600 }),
	rename: renameSync,
};

const ID = /^[A-Za-z0-9_.:-]{1,256}$/;
const HASH = /^[0-9a-f]{64}$/;

function parse(text: string): MapFile | undefined {
	try {
		const raw = JSON.parse(text) as { sessions?: unknown; owed?: unknown };
		const map: MapFile = { sessions: {}, owed: [] };
		if (typeof raw.sessions !== "object" || raw.sessions === null) return undefined;
		for (const [conversationId, entry] of Object.entries(raw.sessions)) {
			const sessionId = (entry as { sessionId?: unknown } | null)?.sessionId;
			if (typeof sessionId !== "string" || !ID.test(sessionId)) return undefined;
			const blockHash = (entry as { blockHash?: unknown }).blockHash;
			if (blockHash !== undefined && (typeof blockHash !== "string" || !HASH.test(blockHash))) {
				return undefined;
			}
			map.sessions[conversationId] =
				blockHash === undefined ? { sessionId } : { sessionId, blockHash };
		}
		if (raw.owed !== undefined) {
			if (!Array.isArray(raw.owed)) return undefined;
			for (const id of raw.owed) {
				if (typeof id !== "string" || !ID.test(id)) return undefined;
				map.owed.push(id);
			}
		}
		return map;
	} catch {
		return undefined;
	}
}

export class SessionStore {
	private map: MapFile = { sessions: {}, owed: [] };
	private readonly path: string;
	/** Whether the file on disk could not be read as a map, so the store started empty. */
	readonly startedFresh: boolean;

	constructor(
		dataDir: string,
		private readonly io: StoreIo = defaultIo,
	) {
		this.path = join(dataDir, SESSION_MAP_FILE);
		let fresh = false;
		let text: string | undefined;
		try {
			text = io.read(this.path);
		} catch {
			text = undefined;
		}
		if (text !== undefined) {
			const parsed = parse(text);
			if (parsed === undefined) fresh = true;
			else this.map = parsed;
		}
		this.startedFresh = fresh;
		try {
			mkdirSync(dataDir, { recursive: true, mode: 0o700 });
		} catch {
			// Written at the first set, which reports a failure.
		}
	}

	get(conversationId: string): SessionEntry | undefined {
		return this.map.sessions[conversationId];
	}

	/** Every conversation's entry. */
	all(): readonly (readonly [string, SessionEntry])[] {
		return Object.entries(this.map.sessions);
	}

	/** The sessions whose removal is owed. */
	owed(): readonly string[] {
		return [...this.map.owed];
	}

	set(conversationId: string, sessionId: string, blockHash?: string): void {
		this.commit((map) => {
			map.sessions[conversationId] =
				blockHash === undefined ? { sessionId } : { sessionId, blockHash };
		});
	}

	/** Records the digest a conversation's session was told by a turn that returned. */
	setBlockHash(conversationId: string, blockHash: string): void {
		const entry = this.map.sessions[conversationId];
		if (entry === undefined || entry.blockHash === blockHash) return;
		this.commit((map) => {
			map.sessions[conversationId] = { sessionId: entry.sessionId, blockHash };
		});
	}

	delete(conversationId: string): void {
		this.commit((map) => {
			delete map.sessions[conversationId];
		});
	}

	/** Moves the conversation's session, or `sessionId`, to the owed list: it is never resumed again. */
	owe(sessionId: string, conversationId?: string): void {
		this.commit((map) => {
			if (conversationId !== undefined && map.sessions[conversationId]?.sessionId === sessionId) {
				delete map.sessions[conversationId];
			}
			if (!map.owed.includes(sessionId)) map.owed.push(sessionId);
		});
	}

	/**
	 * Every session of the instance is gone (a whole-store removal, #3427): every entry is
	 * dropped, so each conversation's next session opens fresh.
	 */
	forgetSessions(): void {
		this.commit((map) => {
			map.sessions = {};
		});
	}

	/** The removal of `sessionId` succeeded. */
	removed(sessionId: string): void {
		this.commit((map) => {
			map.owed = map.owed.filter((id) => id !== sessionId);
		});
	}

	private commit(change: (map: MapFile) => void): void {
		const next = structuredClone(this.map);
		change(next);
		const temporary = `${this.path}.tmp`;
		try {
			this.io.write(temporary, JSON.stringify(next));
			this.io.rename(temporary, this.path);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOSPC" || code === "EDQUOT") throw new DiskFull();
			throw error;
		}
		this.map = next;
	}
}
