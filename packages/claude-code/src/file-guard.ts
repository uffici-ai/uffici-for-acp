/**
 * The guard on the program's own file tools: a `PreToolUse` hook the settings file names.
 * A path inside the working folder is allowed, anything else denied with a sentence the
 * model reads. Under Uffici's approval setting `never` the program must never ask, so a
 * tool outside the folder is refused here, before the program's permission check.
 *
 * The working folder is the session's project folder (`CLAUDE_PROJECT_DIR`), never the
 * shell's current folder, which a command can move. Paths are compared after walking every
 * segment as the kernel does (`realOf`), each link followed before the next `..`, so a
 * link cannot carry a tool out. Stated limit: the check and the tool's own file access
 * are two steps, so a command running at the same time could swap a link between them.
 */

import { lstatSync, readlinkSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";

/** The tools the guard judges; the settings file's hook matcher is built from them. */
export const GUARDED_TOOLS = ["Read", "Write", "Edit", "Glob", "Grep", "NotebookEdit"] as const;

/** The sentence a denied call answers the model with. */
export const OUTSIDE_FOLDER_REASON =
	"This agent reads and writes only inside its working folder. That path is outside it.";

/** The sentence when the working folder is unknown: everything is refused. */
export const NO_FOLDER_REASON =
	"This agent's working folder is unknown, so its file tools are off.";

export type GuardDecision =
	| { readonly decision: "allow" }
	| { readonly decision: "deny"; readonly reason: string };

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The fixed prefix of a glob pattern: its segments before the first wildcard. */
function globPrefix(pattern: string): string {
	const fixed: string[] = [];
	for (const segment of pattern.split("/")) {
		if (/[*?[\]{}]/.test(segment)) break;
		fixed.push(segment);
	}
	return fixed.join("/") || "/";
}

/** Whether a glob climbs: a `..` segment, or one inside a brace alternative. */
function globClimbs(pattern: string): boolean {
	return pattern
		.split(/[\\/]/)
		.some((segment) => segment === ".." || /(^|[{,])\.\.([,}]|$)/.test(segment));
}

/** What a climbing relative glob is judged as: the folder's parent, always outside it. */
const CLIMBING_GLOB = "..";

/**
 * Every path the call names, for the tool it is: `file_path`, `notebook_path` and `path`,
 * and for `Glob` its pattern's own place when it is absolute; a pattern that climbs,
 * absolute or not (a `..` inside braces too), is never resolved: it is refused as `..`. `Grep`'s pattern is a regular
 * expression, never a path. An empty list names the folder itself.
 */
export function namedPaths(toolName: unknown, input: Record<string, unknown>): string[] {
	const paths: string[] = [];
	for (const key of ["file_path", "notebook_path", "path"]) {
		const value = input[key];
		if (typeof value === "string" && value !== "") paths.push(value);
	}
	const pattern = input.pattern;
	if (toolName === "Glob" && typeof pattern === "string") {
		// A home-relative pattern is judged as its `~`, which `judge` refuses.
		if (pattern === "~" || pattern.startsWith("~/")) paths.push("~");
		else if (globClimbs(pattern)) paths.push(CLIMBING_GLOB);
		else if (isAbsolute(pattern)) paths.push(globPrefix(pattern));
	}
	return paths;
}

/** How many links one path may pass through before it is refused, as the kernel does. */
const MAX_LINKS = 40;

/**
 * The real path of an absolute `path`, walked the way the kernel walks it: one segment at a
 * time from the root, each link replaced by its target BEFORE the next segment, so a `..`
 * always leaves the place a link led to, never the text before it. A segment that does not
 * exist is kept as written (a file a tool may create). Past `MAX_LINKS` links, or on a
 * segment it cannot inspect, the answer is `undefined`, never a guess.
 */
export function realOf(path: string): string | undefined {
	// `/` alone: on Linux and macOS a backslash is a character of a name, never a separator.
	const pending = path.split("/").reverse();
	let real: string = sep;
	let links = 0;
	let missing = false;
	while (pending.length > 0) {
		const segment = pending.pop() as string;
		if (segment === "" || segment === ".") continue;
		if (segment === "..") {
			// The parent of a real path is real; what is below it is looked at again.
			real = dirname(real);
			missing = false;
			continue;
		}
		const candidate = join(real, segment);
		if (!missing) {
			let stat: ReturnType<typeof lstatSync> | undefined;
			try {
				stat = lstatSync(candidate, { throwIfNoEntry: false });
			} catch {
				return undefined;
			}
			if (stat === undefined) missing = true;
			else if (stat.isSymbolicLink()) {
				links += 1;
				if (links > MAX_LINKS) return undefined;
				let target: string;
				try {
					target = readlinkSync(candidate);
				} catch {
					return undefined;
				}
				if (isAbsolute(target)) real = sep;
				pending.push(...target.split("/").reverse());
				continue;
			}
		}
		real = candidate;
	}
	return real;
}

/** Whether `path` is `folder` or below it, both already real. */
export function isInside(path: string, folder: string): boolean {
	return path === folder || path.startsWith(folder.endsWith(sep) ? folder : folder + sep);
}

/** Judges one hook input: the tool's name, its input and the session's folder. */
export function judge(hookInput: unknown, folder: string | undefined): GuardDecision {
	if (folder === undefined || folder === "" || !isAbsolute(folder)) {
		return { decision: "deny", reason: NO_FOLDER_REASON };
	}
	const input = isObject(hookInput) && isObject(hookInput.tool_input) ? hookInput.tool_input : {};
	const toolName = isObject(hookInput) ? hookInput.tool_name : undefined;
	const realFolder = realOf(folder);
	if (realFolder === undefined) return { decision: "deny", reason: NO_FOLDER_REASON };
	for (const named of namedPaths(toolName, input)) {
		// `~` is a folder name to the guard and a home to a program that expands it: refused.
		if (named === "~" || named.startsWith("~/")) {
			return { decision: "deny", reason: OUTSIDE_FOLDER_REASON };
		}
		const joined = isAbsolute(named) ? named : `${realFolder}${sep}${named}`;
		// Both readings must stay inside: the kernel's (each link before the `..` after it) and
		// the text's (`..` removed first), since a tool may resolve its path either way.
		for (const reading of [joined, resolve(joined)]) {
			const target = realOf(reading);
			if (target === undefined || !isInside(target, realFolder)) {
				return { decision: "deny", reason: OUTSIDE_FOLDER_REASON };
			}
		}
	}
	return { decision: "allow" };
}

/** The hook's answer on stdout, in the program's `PreToolUse` shape. */
export function hookOutput(decision: GuardDecision): string {
	return JSON.stringify({
		hookSpecificOutput: {
			hookEventName: "PreToolUse",
			permissionDecision: decision.decision,
			...(decision.decision === "deny" ? { permissionDecisionReason: decision.reason } : {}),
		},
	});
}
