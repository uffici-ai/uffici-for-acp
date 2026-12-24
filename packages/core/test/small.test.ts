/** The fence's spelling, the doctor lines, the context budget and the token reader. */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";
import { CORE_DOCTOR_LINES, type DoctorLine, doctorLineProblems } from "../src/doctor/lines.ts";
import * as core from "../src/index.ts";
import { FENCE_CLOSE_PREFIX, FENCE_OPEN_PREFIX, PART_LABELS } from "../src/prompt/fence.ts";
import { contextBudgetTokens } from "../src/wire/budget.ts";
import { readWireToken, WireTokenUnavailable } from "../src/wire/token.ts";

describe("the fence", () => {
	it("spells its prefixes and closes its labels", () => {
		expect(FENCE_OPEN_PREFIX).toBe("uffici-part:");
		expect(FENCE_CLOSE_PREFIX).toBe("uffici-end:");
		expect(PART_LABELS).toEqual([
			"member",
			"correspondent",
			"agent",
			"platform",
			"reason",
			"opener",
			"context_change",
			"recall",
			"attachments",
			"approval",
			"notice",
		]);
	});

	it("is made of letters, digits, '-', ':' and, in one label, '_' only", () => {
		for (const text of [FENCE_OPEN_PREFIX, FENCE_CLOSE_PREFIX, ...PART_LABELS]) {
			expect(text).toMatch(/^[A-Za-z0-9:_-]+$/);
		}
	});
});

describe("doctor lines", () => {
	const line = (id: string): DoctorLine => ({ id, run: async () => ({ ok: true, text: id }) });

	it("holds the core's own lines, in order, and passes", () => {
		expect(CORE_DOCTOR_LINES.map((entry) => entry.id)).toEqual([
			"harness_settings",
			"local_policy",
			"approvals",
			"sessions",
			"orphan_folders",
			"unknown_entries",
			"reconcile",
		]);
		expect(doctorLineProblems([CORE_DOCTOR_LINES])).toEqual([]);
	});

	it("fails an id that appears twice across the two lists", () => {
		expect(doctorLineProblems([[line("sessions")], [line("sessions")]])).toEqual([
			'doctor line id "sessions" appears twice',
		]);
	});

	it("fails an id of the wrong shape", async () => {
		expect(doctorLineProblems([[line("Bad-id")]])).toHaveLength(1);
		expect(doctorLineProblems([[line(`a${"b".repeat(32)}`)]])).toHaveLength(1);
		expect(doctorLineProblems([[line(`a${"b".repeat(31)}`)]])).toEqual([]);
		expect(await line("x").run({ home: "", dataDir: "", machine: {} })).toEqual({
			ok: true,
			text: "x",
		});
	});
});

describe("the context budget", () => {
	it("is max(1, floor(window × 0.25 × 0.9)), held to the wire's bound", () => {
		expect(contextBudgetTokens(200_000)).toBe(45_000);
		expect(contextBudgetTokens(128_001)).toBe(28_800);
		expect(contextBudgetTokens(2)).toBe(1);
		expect(contextBudgetTokens(100_000_000)).toBe(10_000_000);
		expect(() => contextBudgetTokens(0)).toThrow(RangeError);
		expect(() => contextBudgetTokens(Number.NaN)).toThrow(RangeError);
	});
});

describe("readWireToken", () => {
	it("reads the file UFFICI_WIRE_TOKEN_FILE names, trimmed", () => {
		const dir = mkdtempSync(join(tmpdir(), "tok-"));
		try {
			const file = join(dir, "token");
			writeFileSync(file, "  secret-value  \n");
			expect(readWireToken({ UFFICI_WIRE_TOKEN_FILE: file })).toBe("secret-value");
			writeFileSync(file, "\n");
			expect(() => readWireToken({ UFFICI_WIRE_TOKEN_FILE: file })).toThrow(WireTokenUnavailable);
			expect(() => readWireToken({ UFFICI_WIRE_TOKEN_FILE: "" })).toThrow("is not set");
			expect(() => readWireToken({ UFFICI_WIRE_TOKEN_FILE: join(dir, "absent") })).toThrow(
				"cannot be read",
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("reads the process environment by default", () => {
		const before = process.env.UFFICI_WIRE_TOKEN_FILE;
		delete process.env.UFFICI_WIRE_TOKEN_FILE;
		try {
			expect(() => readWireToken()).toThrow("is not set");
		} finally {
			if (before !== undefined) process.env.UFFICI_WIRE_TOKEN_FILE = before;
		}
	});
});

describe("the package's exports", () => {
	it("carries the copies and the entry", () => {
		expect(core.AI_IDENTITY_LINES).toHaveLength(3);
		expect(Object.keys(core.INSTRUCTIONS).sort()).toEqual([
			"malformed_payload",
			"not_permitted",
			"timed_out",
			"unknown_op",
			"upstream_failed",
		]);
		expect(typeof core.runEntry).toBe("function");
		expect(core.PLUGIN_VERSION).toBe("0.0.0");
	});
});
