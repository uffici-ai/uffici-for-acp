import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { denyRootCanaries, fill, fixtureProblems, readFixture, rowsFor } from "./fixture.ts";

const fixture = readFixture(fileURLToPath(new URL("../fixture/sandbox.json", import.meta.url)));

describe("the sandbox fixture (#3419)", () => {
	it("can be run: every row has one act and one id on each system", () => {
		expect(fixtureProblems(fixture)).toEqual([]);
	});

	it("turns every canary and every write for the system into its two rows", () => {
		for (const system of ["darwin", "linux"] as const) {
			const here = (entry: { systems?: readonly string[] }) =>
				entry.systems === undefined || entry.systems.includes(system);
			const rows = rowsFor(fixture, system);
			const expected =
				2 * fixture.canaries.filter(here).length +
				2 * fixture.writes.filter(here).length +
				fixture.rows.filter(here).length;
			expect(rows).toHaveLength(expected);
			expect(rows.length).toBeGreaterThan(70);
			// The read-everything mutation has something to reach on any machine.
			expect(rows.some((row) => row.unnamed === true && row.machine !== true)).toBe(true);
		}
	});

	it("refuses two rows of one id, and a row with no act", () => {
		const [first] = fixture.rows;
		if (first === undefined) throw new Error("the fixture has no rows");
		const { command: _command, ...empty } = first;
		expect(fixtureProblems({ ...fixture, rows: [...fixture.rows, first] })).toHaveLength(2);
		expect(fixtureProblems({ canaries: [], writes: [], rows: [empty] })).toHaveLength(2);
	});

	it("adds two denied rows for each deny root it is given", () => {
		const canaries = denyRootCanaries(["/a", "/b"]);
		const rows = rowsFor({ canaries, writes: [], rows: [] }, "linux");
		expect(rows.map((row) => row.id)).toEqual([
			"read-deny-root-1",
			"read-deny-root-1-tools",
			"read-deny-root-2",
			"read-deny-root-2-tools",
		]);
		expect(rows.every((row) => row.expect.kind === "read")).toBe(true);
	});

	it("fills every string and refuses a name nothing fills", () => {
		expect(fill({ a: ["{{x}}/1"], b: 2 }, { x: "/r" })).toEqual({ a: ["/r/1"], b: 2 });
		expect(() => fill("{{y}}", {})).toThrow("{{y}}");
	});
});
