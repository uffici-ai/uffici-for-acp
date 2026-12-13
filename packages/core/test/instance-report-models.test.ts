/** The catalog's bounds on `instance.report` (#3605): dropped and named, never a refusal. */

import { describe, expect, it } from "vitest";

import { boundInstanceReport } from "../src/wire/instance-report.ts";
import { validOpPayload } from "../src/wire/schema.ts";

describe("boundInstanceReport's models", () => {
	it("carries the catalog only beside the companion's instanceModels", () => {
		const models = [{ id: "a", efforts: ["low"] }];
		expect(boundInstanceReport({ signInState: "unknown", models }).payload).toEqual({
			signInState: "unknown",
		});
		const { payload, dropped } = boundInstanceReport({ signInState: "unknown", models }, true);
		expect(payload).toEqual({ signInState: "unknown", models });
		expect(dropped).toEqual([]);
		expect(validOpPayload("instance.report", "request", payload)).toBe(true);
	});

	it("drops a 33rd model, a bad or repeated id, and a bad, repeated or ninth effort", () => {
		const many = Array.from({ length: 33 }, (_, i) => ({ id: `m${i}`, efforts: ["low"] }));
		const over = boundInstanceReport({ signInState: "unknown", models: many }, true);
		expect((over.payload.models as unknown[]).length).toBe(32);
		expect(over.dropped).toEqual(["models"]);
		const efforts = ["low", "Low", "low", "a", "b", "c", "d", "e", "f", "g", "h"];
		const { payload, dropped } = boundInstanceReport(
			{
				signInState: "unknown",
				models: [
					{ id: "has space", efforts: [] },
					{ id: "x", efforts },
					{ id: "x", efforts: [] },
				],
			},
			true,
		);
		expect(payload.models).toEqual([
			{ id: "x", efforts: ["low", "a", "b", "c", "d", "e", "f", "g"] },
		]);
		expect(dropped).toEqual(["models.efforts", "models.id"]);
		expect(validOpPayload("instance.report", "request", payload)).toBe(true);
		// Only the id and the efforts leave: anything else a package kept stays behind.
		const extra = boundInstanceReport(
			{
				signInState: "unknown",
				models: [{ id: "x", efforts: [], name: "Vendor text" } as never],
			},
			true,
		);
		expect(extra.payload.models).toEqual([{ id: "x", efforts: [] }]);
		// A catalog emptied by the bounds is not sent at all.
		expect(
			boundInstanceReport({ signInState: "unknown", models: [{ id: "a b", efforts: [] }] }, true)
				.payload,
		).toEqual({ signInState: "unknown" });
	});
});

describe("boundInstanceReport's catalogRefresh (#3606)", () => {
	it("carries it only beside both instanceModels and catalogRefresh", () => {
		const report = { signInState: "unknown" as const, catalogRefresh: { answered: 3 } };
		expect(boundInstanceReport(report).payload.catalogRefresh).toBeUndefined();
		expect(boundInstanceReport(report, true).payload.catalogRefresh).toBeUndefined();
		expect(boundInstanceReport(report, false, true).payload.catalogRefresh).toBeUndefined();
		const { payload, dropped } = boundInstanceReport(report, true, true);
		expect(payload).toEqual({ signInState: "unknown", catalogRefresh: { answered: 3 } });
		// The machine's own verdict rides beside the id; anything but a boolean does not.
		expect(
			boundInstanceReport(
				{ signInState: "unknown", catalogRefresh: { answered: 3, changed: true } },
				true,
				true,
			).payload.catalogRefresh,
		).toEqual({ answered: 3, changed: true });
		expect(
			boundInstanceReport(
				{
					signInState: "unknown",
					catalogRefresh: { answered: 3, changed: "yes" as unknown as boolean },
				},
				true,
				true,
			).payload.catalogRefresh,
		).toEqual({ answered: 3 });
		expect(dropped).toEqual([]);
		expect(validOpPayload("instance.report", "request", payload)).toBe(true);
		const before = boundInstanceReport({ signInState: "unknown", catalogRefresh: {} }, true, true);
		expect(before.payload.catalogRefresh).toEqual({});
		expect(validOpPayload("instance.report", "request", before.payload)).toBe(true);
	});

	it("drops an answered id outside the bounds, naming it", () => {
		for (const answered of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
			const { payload, dropped } = boundInstanceReport(
				{ signInState: "unknown", catalogRefresh: { answered } },
				true,
				true,
			);
			expect(payload.catalogRefresh).toEqual({});
			expect(dropped).toEqual(["catalogRefresh.answered"]);
			expect(validOpPayload("instance.report", "request", payload)).toBe(true);
		}
	});
});
