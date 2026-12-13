/**
 * The instance's session store (#3388 requirement 6, #3427): the closed list of names
 * in the Codex home that hold a conversation's history. Removing one session removes
 * ALL of them: the adapter's own delete only archives a session (its rollout stays under
 * `archived_sessions/`), and the shared databases hold every session's rows, so the files
 * are deleted — WAL, shared memory and journal included — never rows.
 *
 * Never the sign-in file, its locks or `config.toml`: those are not history. Removed by
 * name, never by reading anything, and never through a link (a link is removed itself).
 */

import { rmSync } from "node:fs";
import { join } from "node:path";

/** Every name in the Codex home that holds session history. */
export const SESSION_STORE_NAMES: readonly string[] = [
	"sessions",
	"archived_sessions",
	"session_index.jsonl",
	"state_5.sqlite",
	"thread_history_1.sqlite",
	"logs_2.sqlite",
	"memories_1.sqlite",
	"goals_1.sqlite",
	"queue_1.sqlite",
	"shell_snapshots",
	"tmp",
];

/** The files SQLite keeps beside a database. */
const SQLITE_SIDECARS = ["-wal", "-shm", "-journal"] as const;

/** Every path removed for the session store, the sidecars included. */
export function sessionStorePaths(codexHome: string): string[] {
	const paths: string[] = [];
	for (const name of SESSION_STORE_NAMES) {
		paths.push(join(codexHome, name));
		if (name.endsWith(".sqlite")) {
			for (const sidecar of SQLITE_SIDECARS) paths.push(join(codexHome, `${name}${sidecar}`));
		}
	}
	return paths;
}

/** Removes the whole session store; an absent entry is already removed. */
export function removeSessionStore(codexHome: string): void {
	for (const path of sessionStorePaths(codexHome)) rmSync(path, { recursive: true, force: true });
}
