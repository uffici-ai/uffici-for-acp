/**
 * The doctor program's body (#3421 requirement 8, #3387 requirement 14): one line for
 * every entry of the core's list and then the package's, in their list order, whatever
 * the lists hold, and a non-zero exit when any line fails. `uffici doctor` runs it as
 * the manifest's `doctor` step and prints its lines under `plugin`.
 *
 * It runs as its own process, so it never sees the running plugin's memory: every line
 * about the running instance reads a file the running plugin wrote.
 */

import type { Instance } from "../harness-package.ts";
import { type DoctorLine, doctorLineProblems } from "./lines.ts";
import { RESET_SETTINGS_FLAG, resetSettings } from "./settings-line.ts";

/** The doctor's exit codes. */
export const DOCTOR_EXIT = { ok: 0, failed: 1, usage: 2 } as const;

/** What the program is handed: its arguments after the script, and where lines go. */
export interface DoctorRun {
	/** `<instanceHome> <dataDir> [--reset-settings]`, as the manifest's step passes them. */
	readonly argv: readonly string[];
	/** The lists in the order they print: the core's, then the package's. */
	readonly lists: (instance: Instance) => readonly (readonly DoctorLine[])[];
	/** Writes one line of output. */
	readonly write: (line: string) => void;
}

/**
 * Runs every line and answers the exit code. A line that throws prints that its check
 * could not run and fails; a malformed or repeated id fails the whole run before any line.
 */
export async function runDoctor(run: DoctorRun): Promise<number> {
	const [home, dataDir, ...rest] = run.argv;
	if (home === undefined || home === "" || dataDir === undefined || dataDir === "") {
		run.write(
			"doctor: the instance home and the data directory are missing — run uffici setup again",
		);
		return DOCTOR_EXIT.usage;
	}
	if (rest.includes(RESET_SETTINGS_FLAG)) {
		run.write(resetSettings(dataDir));
		return DOCTOR_EXIT.ok;
	}
	const instance: Instance = { home, dataDir, machine: {} };
	const lists = run.lists(instance);
	const problems = doctorLineProblems(lists);
	if (problems.length > 0) {
		for (const problem of problems) run.write(`doctor: ${problem}`);
		return DOCTOR_EXIT.failed;
	}
	let failed = false;
	for (const line of lists.flat()) {
		try {
			const answer = await line.run(instance);
			run.write(answer.text);
			if (!answer.ok) failed = true;
		} catch {
			// The error's text may carry a path or a vendor's words: only the line's id is printed.
			run.write(`${line.id}: this check could not run — run uffici setup again`);
			failed = true;
		}
	}
	return failed ? DOCTOR_EXIT.failed : DOCTOR_EXIT.ok;
}
