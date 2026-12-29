/**
 * A plugin directory for the tests: the manifest, the notice, the multiplexer's bundle
 * and a stand-in program pinned by its own hash, so a start's checks pass without the
 * vendor's executable. A development directory (`0.0.0`) unless a test names a release
 * version.
 */

import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Instance } from "@uffici-for-acp/core";
import { MUX_BUNDLE, NOTICE_FILE } from "../../src/home.ts";
import {
	PROGRAM_DIR,
	PROGRAM_FILE,
	PROGRAM_HASH_FILE,
	PROGRAM_PIN_FILE,
} from "../../src/program.ts";

export interface Rig {
	readonly root: string;
	readonly pluginDir: string;
	readonly instance: Instance;
}

/** The stand-in program's bytes. */
export const PROGRAM_BYTES = "#!/bin/sh\nexit 0\n";

export function makeRig(options: { version?: string } = {}): Rig {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "grok-rig-")));
	const pluginDir = join(root, "uffici", "plugins", "uffici-for-acp-grok-build", "1.0.0");
	mkdirSync(join(pluginDir, PROGRAM_DIR), { recursive: true });
	writeFileSync(
		join(pluginDir, "uffici-plugin.json"),
		JSON.stringify({ version: options.version ?? "0.0.0" }),
	);
	writeFileSync(join(pluginDir, NOTICE_FILE), "the notice\n");
	writeFileSync(join(pluginDir, MUX_BUNDLE), "// the multiplexer\n");
	writeFileSync(join(pluginDir, PROGRAM_DIR, PROGRAM_FILE), PROGRAM_BYTES, { mode: 0o755 });
	const sha256 = createHash("sha256").update(PROGRAM_BYTES).digest("hex");
	writeFileSync(
		join(pluginDir, PROGRAM_PIN_FILE),
		JSON.stringify({
			version: "1.0.122",
			sources: ["https://example.invalid"],
			systems: {
				[`${process.platform}-${process.arch}`]: { archive: "a", archiveSha256: "b", sha256 },
			},
		}),
	);
	writeFileSync(join(pluginDir, PROGRAM_HASH_FILE), `${sha256}\n`);
	const instance: Instance = {
		home: join(root, "uffici", "instances", "grok-build"),
		dataDir: join(root, "uffici", "data", "grok-build"),
		machine: {},
	};
	mkdirSync(instance.home, { recursive: true, mode: 0o700 });
	mkdirSync(instance.dataDir, { recursive: true, mode: 0o700 });
	return { root, pluginDir, instance };
}
