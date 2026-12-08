/**
 * 🔴 The folder stays plain (#3261 requirement 15): every name Codex gives meaning to
 * inside a working folder is removed before every open and every prompt, so a
 * configuration layer, a repository or a credential planted there from outside the
 * sandbox never reaches a session. Codex marks every session's folder trusted, so a
 * `.codex/config.toml` in it would otherwise be honoured (#3386 d-1, d-4).
 */

import { lstat, readdir, realpath, rm, unlink } from "node:fs/promises";
import { join } from "node:path";

/** The names removed from a folder, compared case-insensitively, at any depth. */
export const RESERVED_FOLDER_NAMES: readonly string[] = [".codex", ".git", ".agents", ".aws"];

/** How deep the walk goes. */
export const MAX_FOLDER_DEPTH = 16;

const RESERVED = new Set(RESERVED_FOLDER_NAMES.map((name) => name.toLowerCase()));

/** Whether a file system call failed because the entry is no longer there. */
function gone(thrown: unknown): boolean {
	return (thrown as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

async function walk(dir: string, depth: number): Promise<number> {
	if (depth >= MAX_FOLDER_DEPTH) return 0;
	let removed = 0;
	let names: string[];
	try {
		names = await readdir(dir);
	} catch (thrown) {
		// A folder the agent removed while the walk ran holds nothing left to prepare.
		if (gone(thrown)) return removed;
		throw thrown;
	}
	for (const name of names) {
		const path = join(dir, name);
		let stat: Awaited<ReturnType<typeof lstat>>;
		try {
			stat = await lstat(path);
		} catch (thrown) {
			if (gone(thrown)) continue;
			throw thrown;
		}
		if (RESERVED.has(name.toLowerCase())) {
			// A link is unlinked itself, never followed; anything else goes whole.
			if (stat.isSymbolicLink()) await unlink(path);
			else await rm(path, { recursive: true, force: true });
			removed += 1;
		} else if (stat.isDirectory()) {
			removed += await walk(path, depth + 1);
		}
	}
	return removed;
}

/**
 * Removes every reserved name inside `folder`'s real path, never descending through a
 * link, and answers how many it removed.
 */
export async function prepareFolder(folder: string): Promise<{ readonly removed: number }> {
	const root = await realpath(folder);
	return { removed: await walk(root, 0) };
}
