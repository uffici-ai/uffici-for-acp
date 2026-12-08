/**
 * The customer's lock (#3261 requirement 4): `install/package-lock.json`, made by
 * `pnpm run lock:codex`, pins exactly the declared adapter and program, every entry
 * from the one registry with an integrity hash, and agrees with the child's own lock
 * — the development dependency the probe runs — byte for byte on each integrity.
 */

import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { ADAPTER_PACKAGE, PROGRAM_PACKAGE } from "../src/program.ts";

const INSTALL = new URL("../install/", import.meta.url);
const CHILD_LOCK = new URL("../../../pnpm-lock.yaml", import.meta.url);

/** The pinned versions: the adapter, the program and the ACP library under the adapter. */
export const ADAPTER_VERSION = "2.13.0";
export const PROGRAM_VERSION = "0.172.0";
export const ACP_LIBRARY_VERSION = "2.12.0";
/** The program's six platform entries. */
export const PLATFORMS = [
	"darwin-arm64",
	"darwin-x64",
	"linux-arm64",
	"linux-x64",
	"win32-arm64",
	"win32-x64",
] as const;

interface LockEntry {
	version?: string;
	resolved?: string;
	integrity?: string;
	optional?: boolean;
}
interface Lock {
	lockfileVersion: number;
	packages: Record<string, LockEntry & { dependencies?: Record<string, string> }>;
}

const lock = JSON.parse(readFileSync(new URL("package-lock.json", INSTALL), "utf8")) as Lock;
const manifest = JSON.parse(readFileSync(new URL("package.json", INSTALL), "utf8")) as {
	private?: boolean;
	dependencies: Record<string, string>;
	overrides?: Record<string, string>;
};

/** Every way a lock breaks the rules; empty when it holds. */
export function lockOffences(l: Lock): string[] {
	const offences: string[] = [];
	const entries = Object.entries(l.packages).filter(([path]) => path !== "");
	if (entries.length === 0) offences.push("the lock has no entries");
	for (const [path, entry] of entries) {
		if (!entry.integrity?.startsWith("sha512-")) offences.push(`${path} has no integrity hash`);
		if (!entry.resolved?.startsWith("https://registry.npmjs.org/")) {
			offences.push(`${path} resolves to another host`);
		}
	}
	const at = (name: string) => l.packages[`node_modules/${name}`]?.version;
	if (at(ADAPTER_PACKAGE) !== ADAPTER_VERSION)
		offences.push(`the adapter is not ${ADAPTER_VERSION}`);
	if (at(PROGRAM_PACKAGE) !== PROGRAM_VERSION)
		offences.push(`the program is not ${PROGRAM_VERSION}`);
	if (at("@agentclientprotocol/sdk") !== ACP_LIBRARY_VERSION) {
		offences.push(`the ACP library is not ${ACP_LIBRARY_VERSION}`);
	}
	for (const platform of PLATFORMS) {
		if (at(`${PROGRAM_PACKAGE}-${platform}`) !== `${PROGRAM_VERSION}-${platform}`) {
			offences.push(`the ${platform} entry is not ${PROGRAM_VERSION}-${platform}`);
		}
	}
	return offences;
}

/** The integrity the child's pnpm lock records for `name@version`, or undefined. */
function childIntegrity(name: string, version: string): string | undefined {
	const text = readFileSync(CHILD_LOCK, "utf8");
	const key = `\n  '${name}@${version}':\n    resolution: {integrity: `;
	const at = text.indexOf(key);
	if (at < 0) return undefined;
	const start = at + key.length;
	return text.slice(start, text.indexOf("}", start));
}

describe("the install manifest and its lock", () => {
	it("pins the two packages exactly, with no workspace specifier and no range", () => {
		expect(manifest.private).toBe(true);
		expect(manifest.dependencies).toEqual({
			[ADAPTER_PACKAGE]: ADAPTER_VERSION,
			[PROGRAM_PACKAGE]: PROGRAM_VERSION,
		});
		expect(manifest.overrides).toEqual({ "@agentclientprotocol/sdk": ACP_LIBRARY_VERSION });
	});

	it("pins the declared versions, every entry from the one registry with its integrity", () => {
		expect(lock.lockfileVersion).toBe(3);
		expect(lockOffences(lock)).toEqual([]);
	});

	it("fails a lock that drifts, loses a hash or leaves the registry", () => {
		const broken: Lock = structuredClone(lock);
		const adapter = broken.packages[`node_modules/${ADAPTER_PACKAGE}`] as LockEntry;
		adapter.version = "2.13.1";
		delete adapter.integrity;
		(broken.packages[`node_modules/${PROGRAM_PACKAGE}-linux-x64`] as LockEntry).resolved =
			"https://example.com/codex.tgz";
		expect(lockOffences(broken)).toEqual([
			`node_modules/${ADAPTER_PACKAGE} has no integrity hash`,
			`node_modules/${PROGRAM_PACKAGE}-linux-x64 resolves to another host`,
			`the adapter is not ${ADAPTER_VERSION}`,
		]);
		expect(lockOffences({ lockfileVersion: 3, packages: { "": {} } })).toContain(
			"the lock has no entries",
		);
	});

	it("agrees with the child's own lock on the adapter, the program and every platform entry", () => {
		const pairs: [string, string, string][] = [
			[`node_modules/${ADAPTER_PACKAGE}`, ADAPTER_PACKAGE, ADAPTER_VERSION],
			[`node_modules/${PROGRAM_PACKAGE}`, PROGRAM_PACKAGE, PROGRAM_VERSION],
			...PLATFORMS.map((platform): [string, string, string] => [
				`node_modules/${PROGRAM_PACKAGE}-${platform}`,
				PROGRAM_PACKAGE,
				`${PROGRAM_VERSION}-${platform}`,
			]),
		];
		for (const [path, name, version] of pairs) {
			const child = childIntegrity(name, version);
			expect(child, `${name}@${version} in the child's lock`).toMatch(/^sha512-/);
			expect(lock.packages[path]?.integrity, path).toBe(child);
		}
	});
});
