/**
 * A plugin directory for the tests: the manifest, the notice, the install manifest and
 * the REAL pinned adapter and program, linked from the workspace's own install. A
 * development directory (`0.0.0`) unless a test names a release version.
 */

import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { Instance } from "@uffici-for-acp/core";

import {
	ADAPTER_PACKAGE,
	hashFile,
	PROGRAM_HASH_FILE,
	PROGRAM_PACKAGE,
	programPackage,
	programPath,
} from "../../src/program.ts";

export const PACKAGE = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

export interface Rig {
	readonly root: string;
	readonly pluginDir: string;
	readonly instance: Instance;
}

/** A package installed beside `from` (pnpm keeps a package's dependencies as its siblings). */
function sibling(from: string, name: string): string {
	const depth = name.split("/").length;
	let root = from;
	for (let i = 0; i < depth; i += 1) root = dirname(root);
	return realpathSync(join(root, name));
}

/** Where the workspace installed a package: the adapter, its program package, the binary's. */
export function installed(name: string): string {
	const require = createRequire(join(PACKAGE, "package.json"));
	const adapterDir = realpathSync(dirname(require.resolve(`${ADAPTER_PACKAGE}/package.json`)));
	if (name === ADAPTER_PACKAGE) return adapterDir;
	const sdkDir = sibling(adapterDir, PROGRAM_PACKAGE);
	return name === PROGRAM_PACKAGE ? sdkDir : sibling(sdkDir, name);
}

export async function makeRig(options: { version?: string } = {}): Promise<Rig> {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "claude-rig-")));
	const pluginDir = join(root, "uffici", "plugins", "uffici-for-acp-claude-code", "1.0.0");
	mkdirSync(join(pluginDir, "node_modules", "@agentclientprotocol"), { recursive: true });
	mkdirSync(join(pluginDir, "node_modules", "@anthropic-ai"), { recursive: true });
	writeFileSync(
		join(pluginDir, "uffici-plugin.json"),
		JSON.stringify({ version: options.version ?? "0.0.0" }),
	);
	writeFileSync(join(pluginDir, "NOTICE.txt"), "the notice\n");
	// The guard's bundle, standing in by importing its source.
	writeFileSync(
		join(pluginDir, "file-guard.js"),
		`import ${JSON.stringify(join(PACKAGE, "src", "bin", "file-guard.ts"))};\n`,
	);
	writeFileSync(
		join(pluginDir, "package.json"),
		readFileSync(join(PACKAGE, "install", "package.json"), "utf8"),
	);
	for (const name of [ADAPTER_PACKAGE, PROGRAM_PACKAGE, programPackage()]) {
		symlinkSync(installed(name), join(pluginDir, "node_modules", name));
	}
	writeFileSync(join(pluginDir, PROGRAM_HASH_FILE), `${await hashFile(programPath(pluginDir))}\n`);
	const instance: Instance = {
		home: join(root, "uffici", "instances", "claude-code"),
		dataDir: join(root, "uffici", "data", "claude-code"),
		machine: {},
	};
	mkdirSync(instance.home, { recursive: true, mode: 0o700 });
	mkdirSync(instance.dataDir, { recursive: true, mode: 0o700 });
	return { root, pluginDir, instance };
}
