// What a probe run expects on each platform (#3249): the base facts are one macOS run's,
// the fixture's stub adapter behaves as they say, and a REAL run on Linux saw two things
// differently on the first hosted run — a detached background process does not outlive
// its command, and Codex writes its bundled skills under skills/ without listing them.
import { describe, expect, it } from "vitest";

import { factsForRun, readFacts, unrecordedHomeNames } from "./contract.ts";

describe("the probe's facts per platform", () => {
	const base = readFacts();

	it("a fixture run expects the base on every platform, whatever its overlay says", () => {
		expect(base.platforms?.linux).toBeDefined();
		for (const system of ["linux", "darwin"] as const) {
			expect(factsForRun(true, system)).toEqual(base);
		}
	});

	it("a real run on macOS expects the base: the detached process outlives everything", () => {
		const facts = factsForRun(false, "darwin");
		expect(facts.allowedBackground.detached.afterGroupKill).toBe(true);
		expect(facts.keyEffects["skills.bundled.enabled"]?.check).toBe("no-skills-listed");
		expect(unrecordedHomeNames(["skills/", "skills/.system/x/SKILL.md"], facts)).toEqual([
			"skills/",
			"skills/.system/x/SKILL.md",
		]);
	});

	it("a real run on Linux expects what Linux saw, and keeps every other fact", () => {
		const facts = factsForRun(false, "linux");
		for (const stage of [
			"afterTurn",
			"afterCancel",
			"afterAdapterExit",
			"afterGroupKill",
		] as const) {
			expect(facts.allowedBackground.detached[stage]).toBe(false);
			expect(facts.allowedBackground.plain[stage]).toBe(false);
		}
		// The key still keeps skills out of the model; only the files are allowed.
		expect(facts.keyEffects["skills.bundled.enabled"]?.check).toBe("no-skills-to-model");
		expect(facts.keyEffects["agents.enabled"]).toEqual(base.keyEffects["agents.enabled"]);
		expect(facts.homeWrites).toEqual(base.homeWrites);
		expect(
			unrecordedHomeNames(["skills/", "skills/.system/x/SKILL.md", "sessions/"], facts),
		).toEqual([]);
		expect(unrecordedHomeNames(["plugins-clone/"], facts)).toEqual(["plugins-clone/"]);
	});
});
