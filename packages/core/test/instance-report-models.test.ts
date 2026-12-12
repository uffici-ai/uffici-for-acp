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
