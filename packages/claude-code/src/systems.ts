/**
 * The systems a Claude agent is offered on: an allow-list, never a
 * deny list. Every other system is refused by the `preflight` step, before a pairing code
 * is spent. A system proven by a hosted job stays only while that job passes; one verified
 * by hand says so.
 *
 * This module imports only node built-ins: `preflight.js` is bundled from it and runs
 * before anything is installed.
 */

import { readFileSync } from "node:fs";
import { release } from "node:os";

/** One supported system. `osRelease` is matched against `/etc/os-release` on Linux. */
export interface SupportedSystem {
	readonly platform: NodeJS.Platform;
	readonly arch: NodeJS.Architecture;
	readonly osRelease?: { readonly ID: string; readonly VERSION_ID: string };
	/** How its confinement was shown: by the hosted sandbox job, or by hand. */
	readonly verified: "hosted" | "by_hand";
}

/**
 * macOS on Apple silicon, Ubuntu 24.04 on amd64 and Debian 13 on amd64; no Linux under
 * WSL. Every one is verified BY HAND for this kind today: no hosted run judges the Claude
 * Agent instance on a system yet (Codex's hosted sandbox probe covers Codex alone).
 */
export const SUPPORTED_SYSTEMS: readonly SupportedSystem[] = [
	{ platform: "darwin", arch: "arm64", verified: "by_hand" },
	{
		platform: "linux",
		arch: "x64",
		osRelease: { ID: "ubuntu", VERSION_ID: "24.04" },
		verified: "by_hand",
	},
	{
		platform: "linux",
		arch: "x64",
		osRelease: { ID: "debian", VERSION_ID: "13" },
		verified: "by_hand",
	},
];

/**
 * The sentence the `preflight` step's exit 23 prints. It names the Node.js build because an
 * x64 one under Rosetta reports an Apple silicon Mac as Intel.
 */
export const UNSUPPORTED_SYSTEM_SENTENCE =
	"Claude agents are offered on macOS on Apple silicon with an arm64 Node.js, and on Ubuntu 24.04 or Debian 13 on amd64, only. This system is not one of them.";

/** What `supportedSystem` reads; each defaults to this machine. */
export interface SystemFacts {
	readonly platform?: NodeJS.Platform;
	readonly arch?: NodeJS.Architecture;
	/** The text of `/etc/os-release`, or `null` when it cannot be read. */
	readonly osReleaseText?: string | null;
	/** The kernel release (`uname -r`): a WSL kernel names `microsoft`. */
	readonly kernelRelease?: string;
}

/** `/etc/os-release`'s `KEY=value` lines, quotes removed. */
export function parseOsRelease(text: string): Record<string, string> {
	const fields: Record<string, string> = {};
	for (const line of text.split("\n")) {
		const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
		if (match === null) continue;
		const value = (match[2] ?? "").trim();
		fields[match[1] as string] = value.replace(/^(["'])(.*)\1$/, "$2");
	}
	return fields;
}

function readOsRelease(): string | null {
	try {
		return readFileSync("/etc/os-release", "utf8");
	} catch {
		return null;
	}
}

/** Whether this system is on {@link SUPPORTED_SYSTEMS}. */
export function supportedSystem(facts: SystemFacts = {}): boolean {
	const platform = facts.platform ?? process.platform;
	const arch = facts.arch ?? process.arch;
	const candidates = SUPPORTED_SYSTEMS.filter(
		(system) => system.platform === platform && system.arch === arch,
	);
	if (candidates.length === 0) return false;
	if (platform !== "linux") return true;
	if (/microsoft/i.test(facts.kernelRelease ?? release())) return false;
	const text = facts.osReleaseText === undefined ? readOsRelease() : facts.osReleaseText;
	if (text === null) return false;
	const fields = parseOsRelease(text);
	return candidates.some(
		({ osRelease }) => osRelease?.ID === fields.ID && osRelease?.VERSION_ID === fields.VERSION_ID,
	);
}
