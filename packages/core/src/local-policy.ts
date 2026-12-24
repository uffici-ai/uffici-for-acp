/**
 * The machine owner's local policy (#3687): `policy.json` in the Uffici home, written by
 * `uffici setup` from the answers given at the terminal (or by the owner), and never by
 * anything Uffici sends. The settings block reaches this machine unsigned, so this file is
 * what caps it: a value above the cap is refused and the setting runs its default.
 *
 * Generic over the declaration, like the settings themselves: with a policy present, every
 * setting of the `advanced` group is capped, one the file does not name to its default.
 * With no file nothing is capped. A file that cannot be trusted — malformed, writable by
 * another user, not a regular file — caps everything to the defaults.
 *
 * Nothing here answers a path but {@link localPolicyFile}, the file's own.
 */

import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import type { SettingDeclaration } from "./harness-package.ts";

/** The file's name in the Uffici home: the companion's `setup.PolicyFile`. */
export const LOCAL_POLICY_FILE = "policy.json";
/** The one version of the file this plugin reads. */
export const LOCAL_POLICY_VERSION = 1;
/** The settings group a policy caps even when the file does not name the setting. */
const CAPPED_GROUP = "advanced";

/** One setting's cap: the values allowed beside the default, or the folders entries sit under. */
export type SettingCap =
	| { readonly allow: readonly string[] }
	| { readonly under: readonly string[] };

export type LocalPolicy =
	| { readonly state: "none" }
	| { readonly state: "untrusted" }
	| { readonly state: "set"; readonly caps: ReadonlyMap<string, SettingCap> };

/**
 * The policy file for a plugin data directory: the companion hands every plugin
 * `<home>/plugin-data/<id>`, so the home is two folders up.
 */
export function localPolicyFile(dataDir: string): string {
	return join(dirname(dirname(resolve(dataDir))), LOCAL_POLICY_FILE);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function strings(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function capOf(value: unknown): SettingCap | undefined {
	if (!isRecord(value) || Object.keys(value).length !== 1) return undefined;
	if (strings(value.allow)) return { allow: value.allow };
	if (strings(value.under) && value.under.every((path) => isAbsolute(path))) {
		return { under: value.under };
	}
	return undefined;
}

function parsePolicy(text: string): LocalPolicy {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return { state: "untrusted" };
	}
	if (
		!isRecord(parsed) ||
		parsed.version !== LOCAL_POLICY_VERSION ||
		!isRecord(parsed.settings) ||
		Object.keys(parsed).length !== 2
	) {
		return { state: "untrusted" };
	}
	const caps = new Map<string, SettingCap>();
	for (const [key, value] of Object.entries(parsed.settings)) {
		const cap = capOf(value);
		if (cap === undefined) return { state: "untrusted" };
		caps.set(key, cap);
	}
	return { state: "set", caps };
}

/** Reads the policy: absent is `none`; anything but the owner's own readable file is `untrusted`. */
export function readLocalPolicy(dataDir: string): LocalPolicy {
	if (dataDir === "") return { state: "none" };
	let fd: number;
	try {
		// Never through a link, and never blocking on a pipe left in its place.
		fd = openSync(
			localPolicyFile(dataDir),
			constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		);
	} catch (thrown) {
		return (thrown as NodeJS.ErrnoException).code === "ENOENT"
			? { state: "none" }
			: { state: "untrusted" };
	}
	try {
		const stat = fstatSync(fd);
		const owned = stat.uid === 0 || stat.uid === process.getuid?.();
		if (!stat.isFile() || !owned || (stat.mode & 0o022) !== 0) return { state: "untrusted" };
		return parsePolicy(readFileSync(fd, "utf8"));
	} catch {
		return { state: "untrusted" };
	} finally {
		closeSync(fd);
	}
}

/** Where `path` really is; for a missing one, its nearest existing parent's real path and the rest. */
function realPath(path: string): string {
	const full = resolve(path);
	try {
		// Native: spelled as on disk, whatever the letter case typed (macOS ignores case).
		return realpathSync.native(full);
	} catch {
		const parent = dirname(full);
		return parent === full ? full : join(realPath(parent), basename(full));
	}
}

function within(child: string, parent: string): boolean {
	const rel = relative(parent, child);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** Whether the policy lets `value` run for a declared setting. The default always may. */
export function policyAllows(
	policy: LocalPolicy,
	declaration: SettingDeclaration,
	value: unknown,
): boolean {
	if (policy.state === "none") return true;
	if (JSON.stringify(value) === JSON.stringify(declaration.default)) return true;
	const cap = policy.state === "set" ? policy.caps.get(declaration.key) : undefined;
	if (cap === undefined) {
		return policy.state === "set" && declaration.group !== CAPPED_GROUP;
	}
	if ("allow" in cap) return typeof value === "string" && cap.allow.includes(value);
	if (!strings(value)) return false;
	const roots = cap.under.map(realPath);
	return value.every((entry) => {
		const real = realPath(entry);
		return roots.some((root) => within(real, root));
	});
}
