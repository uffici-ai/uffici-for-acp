/**
 * The client's own reading of the wire — its runtime validator and its frame
 * judge — agrees with the copied contract on every golden, at the manifest's
 * counts, and with the reference validator on every variant of them.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { FRAME_TYPES as CLIENT_FRAME_TYPES, encodeFrame, judgeFrame } from "../src/wire/frames.ts";
import {
	FRAME_SCHEMA_NAMES,
	hasOpSchema,
	isDateTime,
	OP_SCHEMA_NAMES,
	unknownKeywords,
	validFrame,
	validOpPayload,
} from "../src/wire/schema.ts";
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
const read = (...parts: string[]) => readFileSync(golden(...parts), "utf8");

const valid = jsonIn(golden("valid"));
const invalid = jsonIn(golden("invalid"));
const opsValid = jsonIn(golden("ops", "valid"));
const opsInvalid = jsonIn(golden("ops", "invalid"));

/** Every variant of a value with one property removed or one leaf replaced. */
function variants(value: unknown): unknown[] {
	const out: unknown[] = [];
	const visit = (node: unknown, rebuild: (replacement: unknown) => unknown) => {
		if (Array.isArray(node)) {
			out.push(rebuild([]), rebuild([...node, ...node]));
			for (const [index, item] of node.entries()) {
				visit(item, (replacement) =>
					rebuild(node.map((other, at) => (at === index ? replacement : other))),
				);
			}
			return;
		}
		if (typeof node === "object" && node !== null) {
			out.push(rebuild({ ...node, zzUnknownField: true }));
			for (const key of Object.keys(node)) {
				const { [key]: _removed, ...rest } = node as Record<string, unknown>;
				out.push(rebuild(rest));
				visit((node as Record<string, unknown>)[key], (replacement) =>
					rebuild({ ...node, [key]: replacement }),
				);
			}
			return;
		}
		for (const replacement of [null, 7, -1, 1.5, "", "x".repeat(300), true, "2026-13-40"]) {
			if (replacement !== node) out.push(rebuild(replacement));
		}
	};
	visit(value, (replacement) => replacement);
	return out;
}

describe("the client's reading of the wire", () => {
	it("knows the manifest's schemas, frame types and op schemas, and applies every keyword they use", () => {
		expect([...FRAME_SCHEMA_NAMES]).toEqual([...MANIFEST.schemas].sort());
		expect([...CLIENT_FRAME_TYPES].sort()).toEqual([...FRAME_TYPES]);
		expect([...OP_SCHEMA_NAMES]).toEqual([...OP_SCHEMAS]);
		for (const [op, row] of Object.entries(MANIFEST.ops)) {
			for (const dir of row.schemas)
				expect(hasOpSchema(op, dir as "request" | "result")).toBe(true);
		}
		expect(unknownKeywords()).toEqual([]);
	});

	it("judges goldens at the manifest's counts", () => {
		const byFrame: Record<string, number> = {};
		for (const name of valid) {
			const judged = judgeFrame(read("valid", name));
			expect(judged.disposition, name).toBe("valid");
			const type = judged.frame?.type as string;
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
		expect(valid).toHaveLength(MANIFEST.totals.valid);
		expect(invalid).toHaveLength(MANIFEST.totals.invalid);
		for (const [op, row] of Object.entries(MANIFEST.ops)) {
			expect(opsValid.filter((name) => name.startsWith(`${op}.`))).toHaveLength(row.validGoldens);
			expect(opsInvalid.filter((name) => name.startsWith(`${op}.`))).toHaveLength(
				row.invalidGoldens,
			);
		}
	});

	it.each(invalid)("refuses the invalid golden %s for the reason its name gives", (name) => {
		const reason = name.split("--")[0];
		// An unknown call is a well-formed result; the call tracker refuses it (client tests).
		const expected = reason === "unknown_call" ? "valid" : reason;
		expect(judgeFrame(read("invalid", name)).disposition).toBe(expected);
	});

	it("round-trips every valid golden through the one encoding", () => {
		for (const name of valid) {
			const frame = JSON.parse(read("valid", name)) as Record<string, unknown>;
			const again = judgeFrame(encodeFrame(frame));
			expect(again.disposition, name).toBe("valid");
			expect(again.frame).toEqual(frame);
		}
	});

	it.each(opsValid)("validates the valid op golden %s", (name) => {
		const schema = name.replace(/-[^.]*\.json$/, "");
		const [op, dir] = [schema.replace(/\.(request|result)$/, ""), schema.split(".").at(-1)];
		expect(
			validOpPayload(op, dir as "request" | "result", JSON.parse(read("ops", "valid", name))),
		).toBe(true);
	});

	it.each(opsInvalid)("refuses the invalid op golden %s", (name) => {
		const schema = name.replace(/-[^.]*\.json$/, "");
		const [op, dir] = [schema.replace(/\.(request|result)$/, ""), schema.split(".").at(-1)];
		expect(
			validOpPayload(op, dir as "request" | "result", JSON.parse(read("ops", "invalid", name))),
		).toBe(false);
	});

	it("agrees with the reference validator on every one-step variant of every golden", () => {
		let compared = 0;
		for (const name of [...valid, ...invalid]) {
			const dir = valid.includes(name) ? "valid" : "invalid";
			for (const variant of variants(JSON.parse(read(dir, name)))) {
				const raw = JSON.stringify(variant) ?? "null";
				expect(judgeFrame(raw).disposition, `${name}: ${raw.slice(0, 200)}`).toBe(disposition(raw));
				compared += 1;
			}
		}
		for (const name of [...opsValid, ...opsInvalid]) {
			const dir = opsValid.includes(name) ? "valid" : "invalid";
			const schema = name.replace(/-[^.]*\.json$/, "");
			const [op, direction] = [
				schema.replace(/\.(request|result)$/, ""),
				schema.split(".").at(-1) as "request" | "result",
			];
			for (const variant of variants(JSON.parse(read("ops", dir, name)))) {
				expect(validOpPayload(op, direction, variant), `${name}: ${JSON.stringify(variant)}`).toBe(
					validOp(schema, variant),
				);
				compared += 1;
			}
		}
		expect(compared).toBeGreaterThan(5_000);
	});

	it("refuses a binary frame, an over-bound frame, a non-object and an unknown schema name", () => {
		expect(judgeFrame(undefined).disposition).toBe("malformed_frame");
		expect(judgeFrame(`{"v":1,"type":"post","text":"${"x".repeat(1 << 20)}"}`).disposition).toBe(
			"malformed_frame",
		);
		expect(judgeFrame("[1]").disposition).toBe("malformed_frame");
		expect(judgeFrame("nope").disposition).toBe("malformed_frame");
		expect(judgeFrame('{"v":"1"}').disposition).toBe("malformed_frame");
		const big = `{"v":1,"type":"result","callId":"c-1","payload":{"x":"${"x".repeat(262_144)}"}}`;
		expect(judgeFrame(big)).toMatchObject({ disposition: "malformed_payload", callId: "c-1" });
		expect(judgeFrame('{"v":1,"type":"result","callId":"c-2","payload":1}')).toMatchObject({
			disposition: "malformed_frame",
			callId: "c-2",
		});
		expect(validFrame("no-such", {})).toBe(false);
		expect(hasOpSchema("no.such", "request")).toBe(false);
		expect(validOpPayload("no.such", "request", {})).toBe(false);
	});

	it("reads RFC 3339 date-times as the reference validator does", () => {
		for (const text of [
			"2026-12-05T10:00:00Z",
			"2026-12-05T10:00:00.123+01:00",
			"2026-02-29T00:00:00Z",
			"2024-02-29T23:59:60Z",
			"2026-12-05 10:00:00Z",
			"2026-12-05T25:00:00Z",
			"2026-12-05",
			"2026-12-05T10:00:00",
			"2026-04-31T00:00:00Z",
		]) {
			const frame = { v: 1, type: "brief", deadline: text };
			expect(isDateTime(text), text).toBe(
				disposition(
					JSON.stringify({ ...JSON.parse(read("valid", "brief.json")), deadline: text }),
				) === "valid",
			);
			expect(frame.deadline).toBe(text);
		}
	});
});
