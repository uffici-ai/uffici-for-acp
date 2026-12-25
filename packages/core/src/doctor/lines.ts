/**
 * Doctor lines: the checks a person reads when they ask the plugin what is wrong.
 *
 * The core keeps its own ordered list here; a harness package returns its own from
 * `doctorChecks`. A line is added to one of the two lists by its id, and an id is
 * never used twice across them.
 */

import { approvalsLine } from "../approvals/gate.ts";
import type { Instance, SettingDeclaration } from "../harness-package.ts";
import { localPolicyLine } from "./policy-line.ts";
import { reconcileDoctorLines } from "./reconcile-lines.ts";
import { harnessSettingsLine } from "./settings-line.ts";

/** One check and the line it prints. */
export interface DoctorLine {
	/** Matches {@link DOCTOR_LINE_ID}. */
	readonly id: string;
	run(instance: Instance): Promise<{ readonly ok: boolean; readonly text: string }>;
}

/** The shape of a line's id. */
export const DOCTOR_LINE_ID = /^[a-z][a-z0-9_]{0,31}$/;

/** The core's own lines for a package's settings declaration, in the order they print. */
export function coreDoctorLines(declaration: readonly SettingDeclaration[]): readonly DoctorLine[] {
	return [
		harnessSettingsLine(declaration),
		localPolicyLine(declaration),
		approvalsLine(declaration),
		...reconcileDoctorLines(),
	];
}

/** The core's own lines, in the order they print (against an empty declaration). */
export const CORE_DOCTOR_LINES: readonly DoctorLine[] = coreDoctorLines([]);

/** Every malformed id, and every id that appears more than once across `lists`. */
export function doctorLineProblems(lists: readonly (readonly DoctorLine[])[]): string[] {
	const problems: string[] = [];
	const seen = new Set<string>();
	for (const line of lists.flat()) {
		if (!DOCTOR_LINE_ID.test(line.id)) {
			problems.push(`doctor line id ${JSON.stringify(line.id)} does not match ${DOCTOR_LINE_ID}`);
		}
		if (seen.has(line.id)) {
			problems.push(`doctor line id ${JSON.stringify(line.id)} appears twice`);
		}
		seen.add(line.id);
	}
	return problems;
}
