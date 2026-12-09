/**
 * A plugin directory as the install leaves it, with a stand-in program: a shell
 * script, never Codex. Nothing here runs a real adapter or a real program.
 */

import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { Instance } from "@uffici-for-acp/core";

import { adapterEntry, hashFile, PROGRAM_HASH_FILE, programPath } from "../../src/program.ts";

const PACKAGE = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

/** A stand-in program that runs what follows `sandbox --` unconfined. */
export const UNCONFINED_PROGRAM = '#!/bin/sh\nshift 2\nexec "$@"\n';
/**
 * A stand-in program whose sandbox check passes: it reports the markers a confining
 * sandbox would, reading nothing. For a run that needs a ready instance on a machine
 * whose real sandbox the test does not exercise.
 */
export const CONFINING_PROGRAM = "#!/bin/sh\necho UFFICI_SANDBOX_STARTED\necho UFFICI_INSIDE_OK\n";
/**
 * A stand-in program that honours the configuration the way Linux's sandbox does
 * (#3519): bubblewrap runs the program from inside the sandbox, so unless
 * `$CODEX_HOME/config.toml` grants read to the program's own folder it fails with
 * bubblewrap's own words on its standard error; granted, it reports a confining check.
 */
export const CONFIG_HONOURING_PROGRAM = [
	"#!/bin/sh",
	'dir=$(cd "$(dirname "$0")" && pwd -P)',
	`line=$(printf '"%s" = "read"' "$dir")`,
	'if ! grep -qF "$line" "$CODEX_HOME/config.toml" 2>/dev/null; then',
	'  echo "bwrap: execvp $dir/codex: No such file or directory" >&2',
	"  exit 1",
	"fi",
	"echo UFFICI_SANDBOX_STARTED",
	"echo UFFICI_INSIDE_OK",
	"",
].join("\n");
/** A stand-in program whose sandbox never starts. */
export const BROKEN_PROGRAM = "#!/bin/sh\nexit 1\n";

export interface Rig {
	readonly root: string;
	readonly pluginDir: string;
	readonly ufficiHome: string;
	readonly instance: Instance;
	readonly system: "darwin" | "linux";
	readonly arch: string;
}

/** A Uffici home holding an installed plugin directory and an instance home, all fresh. */
export async function makeRig(
	options: { system?: "darwin" | "linux"; arch?: string; program?: string; version?: string } = {},
): Promise<Rig> {
	const system = options.system ?? "darwin";
	const arch = options.arch ?? "arm64";
	const root = realpathSync(mkdtempSync(join(tmpdir(), "codex-rig-")));
	const ufficiHome = join(root, "uffici");
	const pluginDir = join(ufficiHome, "plugins", "uffici-for-acp-codex", "1.0.0");
	mkdirSync(pluginDir, { recursive: true });
	writeFileSync(
		join(pluginDir, "uffici-plugin.json"),
		JSON.stringify({ version: options.version ?? "1.0.0" }),
	);
	writeFileSync(join(pluginDir, "NOTICE.txt"), "the notice\n");
	writeFileSync(
		join(pluginDir, "package.json"),
		readFileSync(join(PACKAGE, "install", "package.json"), "utf8"),
	);
	const program = programPath(pluginDir, system, arch);
	mkdirSync(dirname(program), { recursive: true });
	writeFileSync(program, options.program ?? UNCONFINED_PROGRAM);
	chmodSync(program, 0o755);
	writeFileSync(join(dirname(program), "codex-code-mode-host"), "");
	writeFileSync(join(pluginDir, PROGRAM_HASH_FILE), `${await hashFile(program)}\n`);
	const entry = adapterEntry(pluginDir);
	mkdirSync(dirname(entry), { recursive: true });
	writeFileSync(entry, "");
	for (const [name, version] of [
		["@openai/codex", "0.172.0"],
		["@agentclientprotocol/codex-acp", "2.13.0"],
	] as const) {
		mkdirSync(join(pluginDir, "node_modules", name), { recursive: true });
		writeFileSync(
			join(pluginDir, "node_modules", name, "package.json"),
			JSON.stringify({ version }),
		);
	}
	const instance: Instance = {
		home: join(ufficiHome, "instances", "codex"),
		dataDir: join(ufficiHome, "plugin-data", "codex"),
		machine: {},
	};
	return { root, pluginDir, ufficiHome, instance, system, arch };
}

/** The home options a rig's members take, with no machine policy. */
export function rigOptions(rig: Rig, extra: { env?: Record<string, string> } = {}) {
	const policyRoot = join(rig.root, "policy-root");
	mkdirSync(policyRoot, { recursive: true });
	return {
		pluginDir: rig.pluginDir,
		system: rig.system,
		arch: rig.arch,
		policyRoot,
		env: extra.env ?? {},
		node: "/usr/bin/node-stand-in",
	};
}
