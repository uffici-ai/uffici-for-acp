/**
 * What the probe takes from the plugin's own code (#3261): the instance configuration
 * under the default settings for this system, the mode and its comparison, the tool seam,
 * the folder's preparation, the adapter's environment and the tools a session is offered. One stand-in remains,
 * named beside it.
 */

import { createRequire } from "node:module";
import { platform } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
	buildInstanceConfig,
	DEFAULT_SETTINGS,
	EXPECTED_TOOLS,
	FIXED_MODE,
	type InstanceSystem,
} from "../../src/config.ts";
import { ADAPTER_ENV_NAMES, adapterEnv } from "../../src/env.ts";
import { prepareFolder, RESERVED_FOLDER_NAMES } from "../../src/folder.ts";
import { modeConfirmed } from "../../src/mode.ts";
import { programTarget } from "../../src/program.ts";
import { TOOL_SEAM } from "../../src/session-options.ts";
import type { TomlTable } from "./rig.ts";

export {
	ADAPTER_ENV_NAMES,
	adapterEnv as instanceAdapterEnv,
	EXPECTED_TOOLS,
	FIXED_MODE,
	modeConfirmed,
	prepareFolder,
	TOOL_SEAM,
};

/** The Codex package's directory. */
const PACKAGE_DIR = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

/** The probe's stand-in for the Uffici home: no extra folder is written, so none is checked against it. */
const PROBE_UFFICI_HOME = "/nonexistent-uffici-home";

/**
 * The directory holding the pinned program on this machine, from the development
 * dependency the probe runs; a path that does not exist where the platform entry is
 * not installed (the fixture's stub never reads it).
 */
export function probeProgramDir(): string {
	try {
		const { platformPackage, triple } = programTarget();
		const fromPackage = createRequire(join(PACKAGE_DIR, "package.json"));
		const fromCodex = createRequire(fromPackage.resolve("@openai/codex/package.json"));
		return join(
			dirname(fromCodex.resolve(`${platformPackage}/package.json`)),
			"vendor",
			triple,
			"bin",
		);
	} catch {
		return "/nonexistent-codex-program";
	}
}

/** The instance configuration under the default settings, as the plugin writes it on `os`. */
export function probeInstanceConfig(os: NodeJS.Platform = platform()): TomlTable {
	const system: InstanceSystem = os === "linux" ? "linux" : "darwin";
	return buildInstanceConfig(DEFAULT_SETTINGS, {
		system,
		programDir: probeProgramDir(),
		ufficiHome: PROBE_UFFICI_HOME,
		instanceHome: join(PROBE_UFFICI_HOME, "instances", "codex"),
		dataDir: join(PROBE_UFFICI_HOME, "plugin-data", "codex"),
	}).config as TomlTable;
}

/** The adapter's environment beside the mode, from the plugin's own builder. */
export const PROBE_SEAM_ENV: Readonly<Record<string, string>> = {
	DISABLE_MCP_CONFIG_FILTERING: adapterEnv({}, { codexHome: "", osHome: "" })
		.DISABLE_MCP_CONFIG_FILTERING as string,
};

/** The Codex package's `reservedFolderNames`. */
export const PROBE_RESERVED_FOLDER_NAMES: readonly string[] = RESERVED_FOLDER_NAMES;

/** The variable that names the mode. */
export const MODE_VARIABLE = "INITIAL_AGENT_MODE";

/**
 * The prefixes a prompt block must never start with: the stand-in for the Codex
 * package's `reservedPromptPrefixes` (#3388), the slash command #3290 proved runs
 * unfenced.
 */
export const PROBE_RESERVED_PREFIXES: readonly string[] = ["/"];
