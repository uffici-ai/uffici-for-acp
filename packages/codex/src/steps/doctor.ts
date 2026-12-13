/**
 * The manifest's `doctor` step (#3421 requirement 8, #3387 requirement 14): `uffici doctor`
 * runs it and prints its lines under `plugin`. The core's lines first — the harness
 * settings, approvals and the reconcile pass — then the package's, each once, in order; a
 * failing line makes the exit non-zero. `--reset-settings` is the core's (#3431).
 *
 * Argv: `<instanceHome> <dataDir> [--reset-settings]`; the plugin directory is the folder
 * this file is in. It starts no adapter and reads no sign-in file.
 */

import { coreDoctorLines, runDoctor } from "@uffici-for-acp/core";

import { createCodexPackage } from "../index.ts";
import { SETTINGS_DECLARATION } from "../settings.ts";

export interface DoctorStepOptions {
	readonly env?: Readonly<Record<string, string | undefined>>;
	/** Where machine policy is looked for; `/` on a machine. */
	readonly policyRoot?: string;
	readonly write?: (line: string) => void;
	/** The system and architecture the program is for; this machine's, replaced in a test. */
	readonly system?: NodeJS.Platform;
	readonly arch?: string;
}

/** The step: every line printed, the run's exit code answered. */
export async function doctorMain(
	argv: readonly string[],
	pluginDir: string,
	options: DoctorStepOptions = {},
): Promise<number> {
	const pkg = createCodexPackage({
		pluginDir,
		env: options.env ?? process.env,
		...(options.policyRoot === undefined ? {} : { policyRoot: options.policyRoot }),
		...(options.system === undefined ? {} : { system: options.system }),
		...(options.arch === undefined ? {} : { arch: options.arch }),
	});
	return runDoctor({
		argv,
		lists: () => [coreDoctorLines(SETTINGS_DECLARATION), pkg.doctorChecks()],
		write: options.write ?? ((line) => process.stdout.write(`${line}\n`)),
	});
}
