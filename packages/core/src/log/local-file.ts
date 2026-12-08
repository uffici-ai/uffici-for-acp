/**
 * A local log file a development build keeps on the machine: appended to, readable by
 * its owner alone (`0600`), the previous file kept once as `.1` when it passed
 * `LOCAL_LOG_MAX_BYTES`. A release names none: its lines leave only through the
 * companion, and only as the machine's log-shipping setting allows.
 */

import { chmodSync, existsSync, openSync, renameSync, statSync } from "node:fs";

/** Past this size, opening the file moves it aside to `.1`. */
export const LOCAL_LOG_MAX_BYTES = 10 * 1024 * 1024;

/** Opens `path` for appending at `0600`; rotates it once past the bound. Answers the descriptor. */
export function openLocalLog(path: string): number {
	if (existsSync(path) && statSync(path).size > LOCAL_LOG_MAX_BYTES) {
		renameSync(path, `${path}.1`);
	}
	const fd = openSync(path, "a", 0o600);
	chmodSync(path, 0o600);
	return fd;
}
