/**
 * The `sandbox-check.js` setup step: the check of `../sandbox-check.ts`, its verdict as
 * the step's exit code, whose sentence the manifest names.
 */

import type { SandboxVerdict } from "@uffici-for-acp/core";

import { programPath } from "../program.ts";
import { sandboxCheck } from "../sandbox-check.ts";

export const SANDBOX_CHECK_EXIT: Readonly<Record<SandboxVerdict, number>> = {
	ok: 0,
	cannot_start: 21,
	does_not_confine: 22,
};

export interface SandboxStepOptions {
	readonly pluginDir: string;
	readonly instanceHome: string;
	readonly env?: Readonly<Record<string, string | undefined>>;
	readonly check?: typeof sandboxCheck;
}

export async function sandboxCheckStep(options: SandboxStepOptions): Promise<number> {
	const verdict = await (options.check ?? sandboxCheck)({
		program: programPath(options.pluginDir),
		instanceHome: options.instanceHome,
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
	return sandboxCheckStep({ pluginDir, instanceHome });
}
