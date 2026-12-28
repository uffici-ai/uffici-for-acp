/**
 * The session mode the running plugin last confirmed (#3387 requirement 14's
 * `session_mode`): `confirmMode` runs on every open, and its answer is kept in the data
 * directory when it CHANGES, for the doctor. The doctor opens no session of its own: a
 * second adapter on the instance's home would share the running instance's session store.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { writePrivateJson } from "@uffici-for-acp/core/kit";

/** The record's file in the data directory. */
export const SESSION_MODE_FILE = "session-mode.json";

/** Whether the last open was in the instance's fixed mode, and since when. */
export interface SessionModeRecord {
	readonly confirmed: boolean;
	/** When the answer last changed, ISO 8601. */
	readonly since: string;
}

/** The record, or none when there is none or it cannot be read. */
export function readSessionMode(dataDir: string): SessionModeRecord | undefined {
	try {
		const raw = JSON.parse(readFileSync(join(dataDir, SESSION_MODE_FILE), "utf8")) as unknown;
		if (typeof raw !== "object" || raw === null) return undefined;
		const { confirmed, since } = raw as Record<string, unknown>;
		if (typeof confirmed !== "boolean" || typeof since !== "string") return undefined;
		return { confirmed, since };
	} catch {
		return undefined;
	}
}

/** Keeps `confirmed`, written only when it differs from the record; a refusing disk costs only the record. */
export function recordSessionMode(dataDir: string, confirmed: boolean, now = new Date()): void {
	if (readSessionMode(dataDir)?.confirmed === confirmed) return;
	// A refusing disk costs only the record: the open's own drift record still says it.
	writePrivateJson(dataDir, SESSION_MODE_FILE, { confirmed, since: now.toISOString() });
}
