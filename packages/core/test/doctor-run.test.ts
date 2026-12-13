/** The doctor program's body (#3421 requirement 8): every line once, in order, and its exit. */

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import type { DoctorLine } from "../src/doctor/lines.ts";
import { DOCTOR_EXIT, runDoctor } from "../src/doctor/run.ts";
import { RESET_SETTINGS_FLAG } from "../src/doctor/settings-line.ts";
import { INSTANCE_REPORT_FILE, readInstanceReport } from "../src/wire/instance-report.ts";

const line = (id: string, ok = true): DoctorLine => ({
	id,
	run: async () => ({ ok, text: `${id}: ${ok ? "fine" : "not fine"}` }),
});

async function run(argv: readonly string[], lists: readonly (readonly DoctorLine[])[]) {
	const out: string[] = [];
	const code = await runDoctor({ argv, lists: () => lists, write: (text) => out.push(text) });
	return { code, out };
}

describe("runDoctor", () => {
	it("🔴 prints every line of both lists in order, and fails when one fails", async () => {
		const passing = await run(["/h", "/d"], [[line("a"), line("b")], [line("c")]]);
		expect(passing).toEqual({ code: DOCTOR_EXIT.ok, out: ["a: fine", "b: fine", "c: fine"] });
		const failing = await run(["/h", "/d"], [[line("a")], [line("b", false), line("c")]]);
		expect(failing).toEqual({
			code: DOCTOR_EXIT.failed,
			out: ["a: fine", "b: not fine", "c: fine"],
		});
	});

	it("🔴 refuses a repeated or malformed id before running any line", async () => {
		const { code, out } = await run(["/h", "/d"], [[line("a")], [line("a"), line("Bad")]]);
		expect(code).toBe(DOCTOR_EXIT.failed);
		expect(out).toEqual([
			'doctor: doctor line id "a" appears twice',
			'doctor: doctor line id "Bad" does not match /^[a-z][a-z0-9_]{0,31}$/',
		]);
	});

	it("prints only a line's id when its check throws, never the error's words", async () => {
		const throwing: DoctorLine = {
			id: "boom",
			run: async () => {
				throw new Error("/home/person/secret path");
			},
		};
		const { code, out } = await run(["/h", "/d"], [[throwing, line("after")]]);
		expect(out).toEqual(["boom: this check could not run — run uffici setup again", "after: fine"]);
		expect(code).toBe(DOCTOR_EXIT.failed);
	});

	it("answers a usage error without its two paths, and resets the settings on the core's flag", async () => {
		expect((await run([], [[line("a")]])).code).toBe(DOCTOR_EXIT.usage);
		const dataDir = mkdtempSync(join(tmpdir(), "doctor-run-"));
		const reset = await run(["/h", dataDir, RESET_SETTINGS_FLAG], [[line("a")]]);
		expect(reset.code).toBe(DOCTOR_EXIT.ok);
		expect(reset.out).toHaveLength(1);
		expect(reset.out[0]).not.toBe("a: fine");
	});
});

describe("readInstanceReport", () => {
	it("reads nothing from a missing, empty or malformed file", () => {
		const dataDir = mkdtempSync(join(tmpdir(), "report-"));
		expect(readInstanceReport("")).toBeUndefined();
		expect(readInstanceReport(dataDir)).toBeUndefined();
		for (const body of ["not json", "[]", "null"]) {
			writeFileSync(join(dataDir, INSTANCE_REPORT_FILE), body);
			expect(readInstanceReport(dataDir)).toBeUndefined();
		}
	});

	it("keeps only the sign-in state and the settings keys it can read", () => {
		const dataDir = mkdtempSync(join(tmpdir(), "report-"));
		const write = (body: unknown) =>
			writeFileSync(join(dataDir, INSTANCE_REPORT_FILE), JSON.stringify(body));
		write({ signInState: "signed_in", settingsInForce: { keys: { model: { value: "m" } } } });
		expect(readInstanceReport(dataDir)).toEqual({
			signInState: "signed_in",
			settingsInForce: { keys: { model: { value: "m" } } },
		});
		write({ signInState: 3, settingsInForce: { keys: [] } });
		expect(readInstanceReport(dataDir)).toEqual({});
		write({ settingsInForce: [] });
		expect(readInstanceReport(dataDir)).toEqual({});
	});
});
