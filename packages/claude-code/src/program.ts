/**
 * The locked program and the adapter: where the install from `package-lock.json` puts
 * them inside the plugin directory, the program's hash the install records, and the
 * versions the lock names.
 *
 * The program is the coding agent's own executable, brought by the agent SDK's
 * per-system package; the adapter is told its path, so it never looks for one on the
 * search path or in a person's home.
 */

import { createHash } from "node:crypto";
import { createReadStream, existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The adapter package and the program's package, as the lock names them. */
export const ADAPTER_PACKAGE = "@agentclientprotocol/claude-agent-acp";
export const PROGRAM_PACKAGE = "@anthropic-ai/claude-agent-sdk";

/** The systems this release brings a program for, by `<platform>-<arch>`: the per-system package. */
export const PROGRAM_TARGETS: Readonly<Record<string, string>> = {
	"darwin-arm64": "@anthropic-ai/claude-agent-sdk-darwin-arm64",
	"darwin-x64": "@anthropic-ai/claude-agent-sdk-darwin-x64",
	"linux-arm64": "@anthropic-ai/claude-agent-sdk-linux-arm64",
	"linux-x64": "@anthropic-ai/claude-agent-sdk-linux-x64",
};

/** The file in the plugin directory holding the program's hash. */
export const PROGRAM_HASH_FILE = "program.hash";

/** A system this release has no program for, or an install manifest that pins nothing. */
export class ProgramUnavailable extends Error {
	override name = "ProgramUnavailable";
}

/** The sentence a missing or changed program ends a start with. */
export const PROGRAM_CHANGED_SENTENCE =
	"The coding agent's program is missing or changed since setup installed it. Run setup again.";

/** The per-system package for `system` and `arch`, or a refusal. */
export function programPackage(
	system: NodeJS.Platform = process.platform,
	arch: string = process.arch,
): string {
	const name = PROGRAM_TARGETS[`${system}-${arch}`];
	if (name === undefined) throw new ProgramUnavailable(`no program for ${system}-${arch}`);
	return name;
}

/** The locked program's file inside `pluginDir`. */
export function programPath(
	pluginDir: string,
	system: NodeJS.Platform = process.platform,
	arch: string = process.arch,
): string {
	return join(pluginDir, "node_modules", programPackage(system, arch), "claude");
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

/** Whether the program is the one the install recorded: `ok`, `missing` or `changed`. */
export async function programState(
	pluginDir: string,
	system: NodeJS.Platform = process.platform,
	arch: string = process.arch,
): Promise<"ok" | "missing" | "changed"> {
	let path: string;
	try {
		path = programPath(pluginDir, system, arch);
	} catch {
		return "missing";
	}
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
