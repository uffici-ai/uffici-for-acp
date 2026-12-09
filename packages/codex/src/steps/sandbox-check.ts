/**
 * The install's `sandbox-check.js` step (#3261 requirement 3): the sandbox check with
 * the installed program. Exit 21 when the sandbox cannot start, 22 when it started
 * and did not confine.
 *
 * Before the check it sets aside, in the data directory, whatever the Codex home holds in
 * neither closed list (#3515) — the one drift a start cannot repair — and prints each
 * name it moved, so running setup again repairs the home as the guide says.
 *
 * Argv: `<instanceHome> <dataDir>`; the plugin directory is the folder this file is in.
 */

import type { SandboxVerdict } from "@uffici-for-acp/core";

import { homePaths, SET_ASIDE_DIR, setAsideUnknown } from "../home.ts";
import { programPath } from "../program.ts";
import { sandboxCheck } from "../sandbox-check.ts";

/** The step's exit codes: each has its sentence in the manifest's `install` step. */
export const SANDBOX_CHECK_EXIT: Readonly<Record<SandboxVerdict, number>> = {
	ok: 0,
	cannot_start: 21,
	does_not_confine: 22,
};

export interface SandboxStepOptions {
	readonly pluginDir: string;
	readonly instanceHome: string;
	readonly dataDir: string;
	readonly env?: Readonly<Record<string, string | undefined>>;
	readonly check?: typeof sandboxCheck;
	/** Where the step says what it set aside; standard output. */
	readonly print?: (line: string) => void;
	/** Moves one entry; `renameSync`, replaced in a test. */
	readonly move?: (from: string, to: string) => void;
}

/** The step: the check's verdict as an exit code. */
export async function sandboxCheckStep(options: SandboxStepOptions): Promise<number> {
	const instance = { home: options.instanceHome, dataDir: options.dataDir };
	const paths = homePaths(instance);
	const print = options.print ?? ((line: string) => process.stdout.write(`${line}\n`));
	const { moved, stuck } = setAsideUnknown(instance, new Date(), options.move);
	for (const name of moved) {
		print(
			`Moved "${name}" out of this agent's Codex home into ${SET_ASIDE_DIR}/ in its data folder: setup did not put it there.`,
		);
	}
	for (const name of stuck) {
		print(
			`Could not move "${name}" out of this agent's Codex home (${paths.codexHome}): move it out by hand, then run setup again. The agent cannot start while it is there.`,
		);
	}
	const verdict = await (options.check ?? sandboxCheck)({
		program: programPath(options.pluginDir),
		instanceHome: options.instanceHome,
		codexHome: paths.codexHome,
		osHome: paths.osHome,
		dataDir: options.dataDir,
		path: (options.env ?? process.env).PATH,
	});
	return SANDBOX_CHECK_EXIT[verdict];
}

/** The process's argv after the script: `<instanceHome> <dataDir>`; 2 when either is missing. */
export async function sandboxCheckMain(
	argv: readonly string[],
	pluginDir: string,
): Promise<number> {
	const [instanceHome, dataDir] = argv;
	if (instanceHome === undefined || dataDir === undefined) return 2;
	return sandboxCheckStep({ pluginDir, instanceHome, dataDir });
}
