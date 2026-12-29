/**
 * One program home per conversation. The program keeps its session store in its home and
 * lets a session read that home, so two conversations sharing one would let either read
 * the other's history. Each conversation's folder gets its own, named by a digest of the
 * folder's path, holding a fresh copy of the instance's three files on every start.
 */

import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, lstatSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

/** The instance folder's entries the homes are kept in and copied from. */
export const HOMES_DIR = "grok-homes";
export const TEMPLATE_DIR = "grok-template";
/** The folder the process answering outside any session runs in. */
export const LOBBY_DIR = "lobby";

/** The three files every home takes from the template, written whole on every start. */
export const TEMPLATE_FILES = ["config.toml", "requirements.toml", "sandbox.toml"] as const;

/** The program's marker files a stopped process can leave behind in its home. */
const LEFTOVER_PREFIXES = ["sandbox-blocked", "sandbox-bwrap-sentinel"];

/**
 * Removes `path` and everything under it, never following a link. The program leaves the
 * placeholder it binds over a denied folder (`sandbox-blocked-dir.<pid>`) with no
 * permissions at all, which a plain recursive remove cannot open: every folder under
 * `path` is made the owner's again first, then removed.
 */
export function removeTree(path: string): void {
	const stat = lstatSync(path, { throwIfNoEntry: false });
	if (stat === undefined) return;
	if (stat.isSymbolicLink() || !stat.isDirectory()) {
		rmSync(path, { force: true });
		return;
	}
	try {
		rmSync(path, { recursive: true, force: true });
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code !== "EACCES" && code !== "EPERM") throw error;
		openFolders(path);
		rmSync(path, { recursive: true, force: true });
	}
}

function openFolders(dir: string): void {
	chmodSync(dir, 0o700);
	for (const name of readdirSync(dir)) {
		const path = join(dir, name);
		const stat = lstatSync(path, { throwIfNoEntry: false });
		if (stat?.isDirectory() === true && !stat.isSymbolicLink()) openFolders(path);
	}
}

/** The home's name for a conversation's folder: 16 hex of the path's sha256. */
export function homeName(cwd: string): string {
	return createHash("sha256").update(cwd).digest("hex").slice(0, 16);
}

/** The home for a conversation's folder, under the instance folder. */
export function homePath(instanceHome: string, cwd: string): string {
	return join(instanceHome, HOMES_DIR, homeName(cwd));
}

/**
 * The conversation's home, ready for a process: created owner-only, the template's files
 * copied over whatever was there, and the program's leftover markers removed.
 */
export function prepareHome(instanceHome: string, cwd: string): string {
	const home = homePath(instanceHome, cwd);
	mkdirSync(home, { recursive: true, mode: 0o700 });
	for (const name of TEMPLATE_FILES) {
		copyFileSync(join(instanceHome, TEMPLATE_DIR, name), join(home, name));
	}
	for (const entry of readdirSync(home)) {
		if (LEFTOVER_PREFIXES.some((prefix) => entry.startsWith(prefix))) {
			removeTree(join(home, entry));
		}
	}
	return home;
}
