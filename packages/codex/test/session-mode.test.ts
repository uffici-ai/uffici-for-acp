import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { readSessionMode, recordSessionMode, SESSION_MODE_FILE } from "../src/session-mode.ts";

describe("the session mode record (#3387)", () => {
	it("is written when the answer changes, never once per open, and reads a malformed record as none", () => {
		const dataDir = mkdtempSync(join(tmpdir(), "session-mode-"));
		expect(readSessionMode(dataDir)).toBeUndefined();
		recordSessionMode(dataDir, true, new Date("2026-12-13T08:00:00Z"));
		recordSessionMode(dataDir, true, new Date("2026-12-14T08:00:00Z"));
		expect(readSessionMode(dataDir)).toEqual({
			confirmed: true,
			since: "2026-12-13T08:00:00.000Z",
		});
		recordSessionMode(dataDir, false, new Date("2026-12-15T08:00:00Z"));
		expect(readSessionMode(dataDir)).toEqual({
			confirmed: false,
			since: "2026-12-15T08:00:00.000Z",
		});
		for (const body of ["null", "not json", JSON.stringify({ confirmed: "yes", since: 1 })]) {
			writeFileSync(join(dataDir, SESSION_MODE_FILE), body);
			expect(readSessionMode(dataDir)).toBeUndefined();
		}
		// A data directory that cannot hold the record costs only the record.
		const blocked = join(dataDir, "a-file");
		writeFileSync(blocked, "");
		recordSessionMode(join(blocked, "below"), true);
		expect(existsSync(join(blocked, "below"))).toBe(false);
		expect(readFileSync(join(dataDir, SESSION_MODE_FILE), "utf8")).toContain("confirmed");
	});
});
