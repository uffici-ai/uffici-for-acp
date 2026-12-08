/**
 * The copied wire contract holds: every valid golden validates, every invalid one
 * is refused for the reason its name gives, and the counts are the manifest's.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
	disposition,
	FRAME_TYPES,
	MANIFEST,
	OP_SCHEMAS,
	validOp,
	WIRE_DIR,
} from "./support/wire-contract.ts";

const golden = (...parts: string[]) => join(WIRE_DIR, "golden", ...parts);
const jsonIn = (dir: string) =>
	readdirSync(dir)
		.filter((name) => name.endsWith(".json"))
		.sort();

const valid = jsonIn(golden("valid"));
const invalid = jsonIn(golden("invalid"));
const opsValid = jsonIn(golden("ops", "valid"));
const opsInvalid = jsonIn(golden("ops", "invalid"));

describe("the copied wire contract", () => {
	it("holds every schema the manifest names", () => {
		const schemas = readdirSync(join(WIRE_DIR, "schema")).map((name) =>
			name.replace(/\.schema\.json$/, ""),
		);
		expect(schemas.sort()).toEqual([...MANIFEST.schemas].sort());
		expect(schemas).toHaveLength(MANIFEST.totals.schemas);
	});

	it("counts the goldens the manifest counts", () => {
		expect(valid).toHaveLength(MANIFEST.totals.valid);
		expect(invalid).toHaveLength(MANIFEST.totals.invalid);
		const byFrame: Record<string, number> = {};
		for (const name of valid) {
			const type = (JSON.parse(readFileSync(golden("valid", name), "utf8")) as { type: string })
				.type;
			byFrame[type] = (byFrame[type] ?? 0) + 1;
		}
		expect(byFrame).toEqual(MANIFEST.validGoldensByFrame);
		const byReason: Record<string, number> = {};
		for (const name of invalid) {
			const reason = name.split("--")[0] as string;
			byReason[reason] = (byReason[reason] ?? 0) + 1;
		}
		expect(byReason).toEqual({
			...MANIFEST.invalidGoldensByCloseReason,
			...MANIFEST.invalidGoldensByCallDisposition,
		});
	});

	it("counts the op goldens the manifest counts, per op", () => {
		for (const [op, row] of Object.entries(MANIFEST.ops)) {
			for (const dir of row.schemas) expect(OP_SCHEMAS).toContain(`${op}.${dir}`);
			expect(opsValid.filter((name) => name.startsWith(`${op}.`))).toHaveLength(row.validGoldens);
			expect(opsInvalid.filter((name) => name.startsWith(`${op}.`))).toHaveLength(
				row.invalidGoldens,
			);
		}
	});

	it("knows every frame type the manifest counts", () => {
		expect(FRAME_TYPES).toEqual(Object.keys(MANIFEST.validGoldensByFrame).sort());
	});

	it.each(valid)("validates the valid golden %s", (name) => {
		expect(disposition(readFileSync(golden("valid", name), "utf8"))).toBe("valid");
	});

	it.each(invalid)("refuses the invalid golden %s for the reason its name gives", (name) => {
		const reason = name.split("--")[0];
		// An unknown call is a well-formed result whose callId names no call: the
		// contract admits it, and only the connection's state refuses it.
		const expected = reason === "unknown_call" ? "valid" : reason;
		expect(disposition(readFileSync(golden("invalid", name), "utf8"))).toBe(expected);
	});

	it.each(opsValid)("validates the valid op golden %s", (name) => {
		const schema = name.replace(/-[^.]*\.json$/, "");
		expect(validOp(schema, JSON.parse(readFileSync(golden("ops", "valid", name), "utf8")))).toBe(
			true,
		);
	});

	it.each(opsInvalid)("refuses the invalid op golden %s", (name) => {
		const schema = name.replace(/-[^.]*\.json$/, "");
		expect(validOp(schema, JSON.parse(readFileSync(golden("ops", "invalid", name), "utf8")))).toBe(
			false,
		);
	});

	it("refuses a frame over the byte bound, a non-object, and an unknown type", () => {
		expect(disposition(`{"v":1,"type":"post","text":"${"x".repeat(1 << 20)}"}`)).toBe(
			"malformed_frame",
		);
		expect(disposition("[1]")).toBe("malformed_frame");
		expect(disposition("not json")).toBe("malformed_frame");
		expect(disposition('{"v":"1","type":"post"}')).toBe("malformed_frame");
		expect(disposition('{"v":1,"type":"context"}')).toBe("malformed_frame");
		expect(disposition(`{"v":1,"type":"call","payload":"${"x".repeat(262_144)}"}`)).toBe(
			"malformed_frame",
		);
		expect(() => validOp("no.such", {})).toThrow("no op schema");
	});
});
