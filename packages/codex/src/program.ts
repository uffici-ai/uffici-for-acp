/**
 * The locked program and the adapter (#3261 requirements 4, 5, 18): where the install
 * from `package-lock.json` puts them inside the plugin directory, the program's hash
 * the install records, and the versions the lock names.
 *
 * NEVER a program on the search path or in a person's home: every path here is under
 * the plugin directory.
 */

import { createHash } from "node:crypto";
import { createReadStream, existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { InstanceSystem } from "./config.ts";

/** One system's program: the platform entry the lock installs and its target triple. */
export interface ProgramTarget {
	readonly platformPackage: string;
	readonly triple: string;
}

/** The four systems this release supports, by `<platform>-<arch>`. */
export const PROGRAM_TARGETS: Readonly<Record<string, ProgramTarget>> = {
	"darwin-arm64": { platformPackage: "@openai/codex-darwin-arm64", triple: "aarch64-apple-darwin" },
	"darwin-x64": { platformPackage: "@openai/codex-darwin-x64", triple: "x86_64-apple-darwin" },
	"linux-arm64": {
		platformPackage: "@openai/codex-linux-arm64",
		triple: "aarch64-unknown-linux-musl",
	},
	"linux-x64": { platformPackage: "@openai/codex-linux-x64", triple: "x86_64-unknown-linux-musl" },
};

/** The files the program's directory holds, and nothing else: the program and its helper. */
export const PROGRAM_DIR_FILES: readonly string[] = ["codex", "codex-code-mode-host"];

/** The file in the plugin directory holding the program's hash, beside the version it describes. */
export const PROGRAM_HASH_FILE = "program.hash";

/** The adapter package and the program package, as the lock names them. */
export const ADAPTER_PACKAGE = "@agentclientprotocol/codex-acp";
export const PROGRAM_PACKAGE = "@openai/codex";

/** A program this system has no target for, or a program the install did not bring. */
export class ProgramUnavailable extends Error {
	override name = "ProgramUnavailable";
}

/** The sentence a missing or changed program ends a start with. */
export const PROGRAM_CHANGED_SENTENCE =
	"The coding agent's program is missing or changed since setup installed it. Run setup again.";

/** The target for `system` and `arch`, or a refusal. */
export function programTarget(
	system: NodeJS.Platform = process.platform,
	arch: string = process.arch,
): ProgramTarget {
	const target = PROGRAM_TARGETS[`${system}-${arch}`];
	if (target === undefined) throw new ProgramUnavailable(`no program for ${system}-${arch}`);
	return target;
}

/** The system a target serves, as the instance configuration names it. */
export function instanceSystem(system: NodeJS.Platform = process.platform): InstanceSystem {
	if (system === "darwin" || system === "linux") return system;
	throw new ProgramUnavailable(`no program for ${system}`);
}

/** The locked program's file inside `pluginDir`. */
export function programPath(
	pluginDir: string,
	system: NodeJS.Platform = process.platform,
	arch: string = process.arch,
): string {
	const { platformPackage, triple } = programTarget(system, arch);
	return join(pluginDir, "node_modules", platformPackage, "vendor", triple, "bin", "codex");
}

/** The directory holding the program file: the Linux profile's one extra read root. */
export function programDir(
	pluginDir: string,
	system: NodeJS.Platform = process.platform,
	arch: string = process.arch,
): string {
	return dirname(programPath(pluginDir, system, arch));
}

/** The adapter's entry, run with the recorded Node runtime. */
export function adapterEntry(pluginDir: string): string {
	return join(pluginDir, "node_modules", ADAPTER_PACKAGE, "dist", "index.js");
}

/** The plugin directory: the folder the running bundle sits in. */
export function pluginDirectory(url: string = import.meta.url): string {
	return dirname(fileURLToPath(url));
}

/** The sha256 of a file, hex, read as a stream. */
export async function hashFile(path: string): Promise<string> {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
	return hash.digest("hex");
}

/** The program's hash as the install recorded it, or null when none was. */
export function recordedProgramHash(pluginDir: string): string | null {
	const file = join(pluginDir, PROGRAM_HASH_FILE);
	return existsSync(file) ? readFileSync(file, "utf8").trim() : null;
}

/**
 * Whether the program is the one the install recorded: `ok`, `missing` (no file, or
 * no record of one) or `changed`.
 */
export async function programState(
	pluginDir: string,
	system: NodeJS.Platform = process.platform,
	arch: string = process.arch,
): Promise<"ok" | "missing" | "changed"> {
	const path = programPath(pluginDir, system, arch);
	const recorded = recordedProgramHash(pluginDir);
	if (!existsSync(path) || recorded === null) return "missing";
	return (await hashFile(path)) === recorded ? "ok" : "changed";
}

/** The versions the plugin directory's install manifest pins: the adapter's and the program's. */
export function lockedVersions(pluginDir: string): { adapter: string; program: string } {
	const manifest = JSON.parse(readFileSync(join(pluginDir, "package.json"), "utf8")) as {
		dependencies?: Record<string, string>;
	};
	const adapter = manifest.dependencies?.[ADAPTER_PACKAGE];
	const program = manifest.dependencies?.[PROGRAM_PACKAGE];
	if (adapter === undefined || program === undefined) {
		throw new ProgramUnavailable("the install manifest does not pin the adapter and the program");
	}
	return { adapter, program };
}

/** The version a package installed into `pluginDir` declares, or null when it is not there. */
export function installedVersion(pluginDir: string, name: string): string | null {
	const manifest = join(pluginDir, "node_modules", name, "package.json");
	if (!existsSync(manifest)) return null;
	return (JSON.parse(readFileSync(manifest, "utf8")) as { version?: string }).version ?? null;
}
