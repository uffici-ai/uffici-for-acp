/**
 * Machine policy: settings an administrator installed for every copy of the coding
 * agent on the machine override the ones this instance needs, so the instance does not
 * run where they are present. No policy's content is ever read.
 */

import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/** Where a managed policy lives, relative to the file system's root, per system. */
export const POLICY_DIRS: Readonly<Record<string, string>> = {
	linux: "etc/claude-code",
	darwin: "Library/Application Support/ClaudeCode",
};

/** The sentence a brief ends with when a machine policy is present. */
export const MACHINE_POLICY_SENTENCE =
	"This machine has a managed policy for the coding agent this Uffici agent uses, which overrides the settings it needs. It cannot run here.";

/** Whether a machine policy is present under `root` (`/` on a real machine). */
export function machinePolicy(root = "/", system: NodeJS.Platform = process.platform): boolean {
	const relative = POLICY_DIRS[system];
	if (relative === undefined) return false;
	const dir = join(root, relative);
	if (!existsSync(dir)) return false;
	try {
		if (!statSync(dir).isDirectory()) return true;
		return readdirSync(dir).length > 0;
	} catch {
		// Present but unreadable is a policy too: its content is never ours to read.
		return true;
	}
}
