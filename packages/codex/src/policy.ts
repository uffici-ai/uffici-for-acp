/**
 * Machine policy (#3261 requirement 16): a policy an administrator installed for every
 * Codex on the machine overrides the settings this instance needs, so the instance does
 * not run where one is present. No policy's content is ever read.
 */

import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/** Where a machine policy lives, relative to the file system's root. */
export const POLICY_DIR = "etc/codex";

/** macOS managed preferences for Codex, relative to the root: present means managed. */
export const MANAGED_PREFERENCE = "Library/Managed Preferences/com.openai.codex.plist";
export const MANAGED_PREFERENCES_DIR = "Library/Managed Preferences";

/** The sentence a brief ends with when a machine policy is present. */
export const MACHINE_POLICY_SENTENCE =
	"This machine has a managed policy for the coding agent this Uffici agent uses, which overrides the settings it needs. It cannot run here.";

/** Whether `read` failed because the entry is there and this user may not read it. */
function unreadable(thrown: unknown): boolean {
	const code = (thrown as NodeJS.ErrnoException | undefined)?.code;
	return code === "EACCES" || code === "EPERM";
}

function hasFile(dir: string): boolean {
	if (!existsSync(dir)) return false;
	try {
		if (!statSync(dir).isDirectory()) return true;
		return readdirSync(dir).length > 0;
	} catch (thrown) {
		// Present but unreadable is a policy too: its content is never ours to read.
		if (unreadable(thrown)) return true;
		throw thrown;
	}
}

function managedPreference(root: string): boolean {
	if (existsSync(join(root, MANAGED_PREFERENCE))) return true;
	const dir = join(root, MANAGED_PREFERENCES_DIR);
	if (!existsSync(dir)) return false;
	let users: string[];
	try {
		users = readdirSync(dir);
	} catch (thrown) {
		// An unreadable managed-preferences folder cannot be shown to hold no Codex policy.
		if (unreadable(thrown)) return true;
		throw thrown;
	}
	// A per-user managed preference sits one level down, under the user's name.
	return users.some((user) => existsSync(join(dir, user, "com.openai.codex.plist")));
}

/**
 * Whether a machine policy is present under `root` (`/` on a real machine): any entry
 * under `/etc/codex`, or, on macOS, a managed preference for Codex.
 */
export function machinePolicy(root = "/", system: NodeJS.Platform = process.platform): boolean {
	if (hasFile(join(root, POLICY_DIR))) return true;
	return system === "darwin" && managedPreference(root);
}
