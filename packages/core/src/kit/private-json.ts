/**
 * The plugin's small private records in its data directory (`sign-in.json`,
 * `session-mode.json`): written whole, owner-only, through a temporary file renamed over
 * the record, so a reader never sees half a file. A disk that refuses costs only the
 * record: the caller's state in memory still holds.
 */

import { chmodSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Writes `value` as `dir/file`; answers whether the record was written. */
export function writePrivateJson(dir: string, file: string, value: unknown): boolean {
	try {
		mkdirSync(dir, { recursive: true });
		const path = join(dir, file);
		const temporary = `${path}.${process.pid}.tmp`;
		writeFileSync(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 });
		chmodSync(temporary, 0o600);
		renameSync(temporary, path);
		return true;
	} catch {
		return false;
	}
}
