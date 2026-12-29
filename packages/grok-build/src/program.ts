/**
 * The pinned program: one executable per system, downloaded by the install step from the
 * vendor's release host and checked against the hashes `program.json` pins, both of the
 * archive and of the executable. It sits inside the plugin directory, so it is never
 * looked for on the search path or in a person's home, and the hash the install recorded
 * is compared on every start.
 *
 * This module imports only node built-ins: the install step is bundled from it.
 */

import { createHash } from "node:crypto";
import { createReadStream, existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The pin, as `program.json` holds it. */
export interface ProgramPin {
	readonly version: string;
	/** The release hosts, tried in order. */
	readonly sources: readonly string[];
	readonly systems: Readonly<
		Record<
			string,
			{ readonly archive: string; readonly archiveSha256: string; readonly sha256: string }
		>
	>;
}

/** The pin's file, beside the bundle in the plugin directory. */
export const PROGRAM_PIN_FILE = "program.json";
/** The program's folder and file inside the plugin directory. */
export const PROGRAM_DIR = "program";
export const PROGRAM_FILE = "grok";
/** The file in the plugin directory holding the program's hash. */
export const PROGRAM_HASH_FILE = "program.hash";

/** A system this release has no program for, or a pin that names nothing. */
export class ProgramUnavailable extends Error {
	override name = "ProgramUnavailable";
}

/** The sentence a missing or changed program ends a start with. */
export const PROGRAM_CHANGED_SENTENCE =
	"The coding agent's program is missing or changed since setup installed it. Run setup again.";

/** The pin in `pluginDir`. */
export function readPin(pluginDir: string): ProgramPin {
	let pin: ProgramPin;
	try {
		pin = JSON.parse(readFileSync(join(pluginDir, PROGRAM_PIN_FILE), "utf8")) as ProgramPin;
	} catch {
		throw new ProgramUnavailable("the plugin holds no program pin");
	}
	if (typeof pin.version !== "string" || typeof pin.systems !== "object" || pin.systems === null) {
		throw new ProgramUnavailable("the program pin names nothing");
	}
	return pin;
}

/** The pin's entry for `system` and `arch`, or a refusal. */
export function pinnedSystem(
	pin: ProgramPin,
	system: NodeJS.Platform = process.platform,
	arch: string = process.arch,
): ProgramPin["systems"][string] {
	const entry = pin.systems[`${system}-${arch}`];
	if (entry === undefined) throw new ProgramUnavailable(`no program for ${system}-${arch}`);
	return entry;
}

/** The program's file inside `pluginDir`. */
export function programPath(pluginDir: string): string {
	return join(pluginDir, PROGRAM_DIR, PROGRAM_FILE);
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
 * Whether the program is the one the install recorded AND the pin names: `ok`,
 * `missing` or `changed`.
 */
export async function programState(
	pluginDir: string,
	system: NodeJS.Platform = process.platform,
	arch: string = process.arch,
): Promise<"ok" | "missing" | "changed"> {
	let expected: string;
	try {
		expected = pinnedSystem(readPin(pluginDir), system, arch).sha256;
	} catch {
		return "missing";
	}
	const path = programPath(pluginDir);
	const recorded = recordedProgramHash(pluginDir);
	if (!existsSync(path) || recorded === null) return "missing";
	if (recorded !== expected) return "changed";
	return (await hashFile(path)) === expected ? "ok" : "changed";
}

/** The version the pin names. */
export function pinnedVersion(pluginDir: string): string {
	return readPin(pluginDir).version;
}
