/** The interface's member list, its closed vocabularies and its bounds. */

import { describe, expect, it } from "vitest";

import {
	ACTIVITY_KINDS,
	FAILURE_KINDS,
	type HarnessPackage,
	InstanceNotReady,
	LIMITS_HINT_MAX_CHARS,
	limitsHintProblems,
	maxOpenSessionsProblems,
	NOT_READY_REASONS,
	NotImplemented,
	PACKAGE_MEMBERS,
	PERMISSION_KINDS,
	reservedFolderNamesProblems,
} from "../src/harness-package.ts";
import { testPackage } from "./support/test-package.ts";

// ─── Type tests: tsc fails the check when one of these stops holding ────────

type Equals<A, B> =
	(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Members = (typeof PACKAGE_MEMBERS)[number];

const listIsTheInterface: Equals<keyof HarnessPackage, Members> = true;
const sessionExistsIsNotAMember: "sessionExists" extends keyof HarnessPackage ? false : true = true;
const startSettingsRefuseNull: null extends Parameters<HarnessPackage["start"]>[2] ? false : true =
	true;
// biome-ignore lint/complexity/noBannedTypes: the empty object is what an optional member would admit.
const turnLimitMsIsRequired: {} extends Pick<HarnessPackage, "turnLimitMs"> ? false : true = true;

/** The optional members: a package may leave each out, and the test package does. */
const OPTIONAL_MEMBERS: readonly string[] = [
	"logLineFilter",
	"modelCatalog",
	"restartsMessage",
	"adapterStarted",
	"reopenBeforePrompt",
];
// biome-ignore lint/complexity/noBannedTypes: the empty object is what an optional member would admit.
const newMembersAreOptional: {} extends Pick<HarnessPackage, "restartsMessage" | "adapterStarted">
	? true
	: false = true;

describe("HarnessPackage", () => {
	it("lists every member once, in the requirement's order", () => {
		expect([
			listIsTheInterface,
			sessionExistsIsNotAMember,
			startSettingsRefuseNull,
			turnLimitMsIsRequired,
			newMembersAreOptional,
		]).toEqual([true, true, true, true, true]);
		expect(new Set(PACKAGE_MEMBERS).size).toBe(PACKAGE_MEMBERS.length);
		for (const member of [
			"reservedFolderNames",
			"limitsHint",
			"sandboxCheck",
			"beforeFirstPrompt",
			"activityKind",
			"checkBeforePrompt",
			"alignSession",
			"withheldPlatformTools",
			"turnLimitMs",
		]) {
			expect(PACKAGE_MEMBERS).toContain(member);
		}
		expect(PACKAGE_MEMBERS).not.toContain("sessionExists");
		expect(Object.keys(testPackage()).sort()).toEqual(
			// The optional members a package may leave out.
			PACKAGE_MEMBERS.filter((m) => !OPTIONAL_MEMBERS.includes(m)).sort(),
		);
	});

	it("closes its vocabularies", () => {
		expect(PERMISSION_KINDS).toEqual([
			"command",
			"web",
			"edit_outside",
			"read_outside",
			"uffici_tool",
			"network_host",
			"other",
		]);
		expect(FAILURE_KINDS).toEqual([
			"not_signed_in",
			"sign_in_expired",
			"quota",
			"model_error",
			"other",
		]);
		expect(ACTIVITY_KINDS).toEqual(["command", "web", "read", "edit", "search", "other"]);
		expect(NOT_READY_REASONS).toEqual([
			"sign_in_required",
			"machine_policy",
			"mode_refused",
			"confinement_unavailable",
			"drift",
		]);
	});

	it("types an instance fault by its reason, and names a missing member", () => {
		const fault = new InstanceNotReady("drift");
		expect(fault).toBeInstanceOf(Error);
		expect(fault.reason).toBe("drift");
		expect(fault.name).toBe("InstanceNotReady");
		expect(new InstanceNotReady("mode_refused", "custom").message).toBe("custom");
		expect(new NotImplemented("start").message).toBe("not implemented: start");
	});

	it("holds maxOpenSessions to an integer from 1 to 64", () => {
		expect(maxOpenSessionsProblems(1)).toEqual([]);
		expect(maxOpenSessionsProblems(64)).toEqual([]);
		for (const bad of [0, 65, 2.5, Number.NaN]) {
			expect(maxOpenSessionsProblems(bad)).toHaveLength(1);
		}
	});

	it("holds reservedFolderNames to 1–16 single segments of at most 64 characters", () => {
		expect(reservedFolderNamesProblems(["AGENTS.md", "/config.toml"])).toEqual([]);
		expect(reservedFolderNamesProblems([])).toHaveLength(1);
		expect(reservedFolderNamesProblems(Array.from({ length: 17 }, (_, i) => `n${i}`))).toHaveLength(
			1,
		);
		for (const bad of ["a/b", "", "/", ".", "..", "x".repeat(65)]) {
			expect(reservedFolderNamesProblems([bad])).toHaveLength(1);
		}
		expect(reservedFolderNamesProblems([`/${"x".repeat(64)}`])).toEqual([]);
	});

	it("holds limitsHint to 300 characters", () => {
		expect(limitsHintProblems("x".repeat(LIMITS_HINT_MAX_CHARS))).toEqual([]);
		expect(limitsHintProblems("x".repeat(LIMITS_HINT_MAX_CHARS + 1))).toHaveLength(1);
	});
});
