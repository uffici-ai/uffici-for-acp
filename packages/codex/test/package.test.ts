/** The Codex package: its kind, its exact member list, and members not written yet. */

import {
	CORE_DOCTOR_LINES,
	doctorLineProblems,
	type HarnessPackage,
	NotImplemented,
	PACKAGE_MEMBERS,
} from "@uffici-for-acp/core";
import { describe, expect, it } from "vitest";

import { CODEX_DOCTOR_LINES, CODEX_KIND, codexPackage } from "../src/index.ts";

// ─── Type tests: tsc fails the check when one of these stops holding ────────

type Equals<A, B> =
	(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

/** The package carries exactly the interface's members: none missing, none invented. */
const exactMembers: Equals<keyof typeof codexPackage, (typeof PACKAGE_MEMBERS)[number]> = true;
const isAHarnessPackage: HarnessPackage = codexPackage;

/** The members #3261 writes; every other one still throws. */
const IMPLEMENTED: readonly string[] = [
	"kind",
	"start",
	"layoutHome",
	"doctorChecks",
	"disableOwnMemory",
	"versions",
	"adapterStarted",
	"detectDrift",
	"sandboxCheck",
	"maxOpenSessions",
	"sessionOptions",
	"confirmMode",
	"reservedFolderNames",
	"prepareFolder",
	"removeSession",
	"clearInstance",
	"withheldPlatformTools",
	"settingsDeclaration",
	"applySettings",
	"settingsInForce",
	"modelCatalog",
	// The trial's reduced members: #3387, #3388 and #3431 own what is still owed of each.
	"ignoredNotifications",
	"checkBeforePrompt",
	"alignSession",
	"reopenBeforePrompt",
	"turnLimitMs",
	"signInState",
	"contextWindowTokens",
	"beforeFirstPrompt",
	"stopTurn",
	"classifyPermissionRequest",
	"answerUnexpectedRequest",
	"classifyFailure",
	"restartsMessage",
	"activityKind",
	"limitsHint",
	"reservedPromptPrefixes",
	"mapQuestion",
	"logLineFilter",
];

describe("the Codex package", () => {
	it("is kind codex", () => {
		expect(exactMembers).toBe(true);
		expect(isAHarnessPackage.kind).toBe("codex");
		expect(CODEX_KIND).toBe("codex");
	});

	it("carries exactly the interface's members at run time too", () => {
		expect(Object.keys(codexPackage).sort()).toEqual([...PACKAGE_MEMBERS].sort());
	});

	it.each(PACKAGE_MEMBERS.filter((member) => !IMPLEMENTED.includes(member)))(
		"throws 'not implemented' from %s",
		(member) => {
			const read = () => {
				const value: unknown = (codexPackage as Record<string, unknown>)[member];
				if (typeof value === "function") (value as () => unknown)();
				return value;
			};
			expect(read).toThrow(NotImplemented);
			expect(read).toThrow(`not implemented: ${member}`);
		},
	);

	it("uses no doctor line id the core uses", () => {
		expect(doctorLineProblems([CORE_DOCTOR_LINES, CODEX_DOCTOR_LINES])).toEqual([]);
	});
});
