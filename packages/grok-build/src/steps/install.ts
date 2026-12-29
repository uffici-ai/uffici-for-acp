/**
 * The `install` step: the pinned program downloaded from the vendor's release hosts in
 * order, its archive and its executable each checked against the pin's sha256 before
 * anything is written in place, then its hash recorded and the home laid out. Any
 * failure to fetch or to match is exit 20; nothing half-written is left.
 *
 * Argv: `<instanceHome> <dataDir>`; the plugin directory is the folder this file is in.
 */

import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { layoutHome } from "../home.ts";
import { PROGRAM_DIR, PROGRAM_HASH_FILE, pinnedSystem, programPath, readPin } from "../program.ts";

/** The step's exit codes: each has its sentence in the manifest's `install` step. */
export const INSTALL_EXIT = { download: 20, usage: 2 } as const;

/** The largest archive the step takes, in bytes. */
export const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;
/** How long one download may take. */
export const DOWNLOAD_TIMEOUT_MS = 300_000;

/** Fetches a URL's bytes, or null for any failure. */
export type FetchBytes = (url: string) => Promise<Uint8Array | null>;

export const fetchBytes: FetchBytes = async (url) => {
	try {
		const response = await fetch(url, {
			redirect: "follow",
			signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
		});
		if (!response.ok) return null;
		const length = Number(response.headers.get("content-length") ?? "0");
		if (length > MAX_ARCHIVE_BYTES || response.body === null) return null;
		return await readCapped(response.body, MAX_ARCHIVE_BYTES);
	} catch {
		return null;
	}
};

/** A body's bytes, counted as they arrive: null the moment they pass `cap`. */
export async function readCapped(
	body: ReadableStream<Uint8Array>,
	cap: number,
): Promise<Uint8Array | null> {
	const parts: Uint8Array[] = [];
	let total = 0;
	const reader = body.getReader();
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > cap) {
			await reader.cancel();
			return null;
		}
		parts.push(value);
	}
	const bytes = new Uint8Array(total);
	let at = 0;
	for (const part of parts) {
		bytes.set(part, at);
		at += part.byteLength;
	}
	return bytes;
}

function sha256(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

export interface InstallOptions {
	readonly pluginDir: string;
	readonly instanceHome: string;
	readonly dataDir: string;
	readonly system?: NodeJS.Platform | undefined;
	readonly arch?: string | undefined;
	readonly fetch?: FetchBytes;
}

/** The program's bytes from the first source whose archive and executable match the pin. */
async function download(options: InstallOptions): Promise<Uint8Array | null> {
	const pin = readPin(options.pluginDir);
	const entry = pinnedSystem(pin, options.system, options.arch);
	for (const source of pin.sources) {
		const archive = await (options.fetch ?? fetchBytes)(`${source}/${entry.archive}`);
		if (archive === null || sha256(archive) !== entry.archiveSha256) continue;
		let program: Uint8Array;
		try {
			program = gunzipSync(archive, { maxOutputLength: MAX_ARCHIVE_BYTES });
		} catch {
			continue;
		}
		if (sha256(program) === entry.sha256) return program;
	}
	return null;
}

/** The step: 0, or 20 when no source gave the pinned program. */
export async function install(options: InstallOptions): Promise<number> {
	let program: Uint8Array | null;
	try {
		program = await download(options);
	} catch {
		return INSTALL_EXIT.download;
	}
	if (program === null) return INSTALL_EXIT.download;
	const path = programPath(options.pluginDir);
	mkdirSync(join(options.pluginDir, PROGRAM_DIR), { recursive: true, mode: 0o755 });
	const staged = `${path}.new`;
	rmSync(staged, { force: true });
	writeFileSync(staged, program, { mode: 0o755 });
	chmodSync(staged, 0o755);
	renameSync(staged, path);
	writeFileSync(join(options.pluginDir, PROGRAM_HASH_FILE), `${sha256(program)}\n`);
	layoutHome({ home: options.instanceHome, dataDir: options.dataDir }, options);
	return 0;
}

/** The process's argv after the script: `<instanceHome> <dataDir>`; 2 when either is missing. */
export async function installMain(argv: readonly string[], pluginDir: string): Promise<number> {
	const [instanceHome, dataDir] = argv;
	if (instanceHome === undefined || dataDir === undefined) return INSTALL_EXIT.usage;
	return install({ pluginDir, instanceHome, dataDir });
}
