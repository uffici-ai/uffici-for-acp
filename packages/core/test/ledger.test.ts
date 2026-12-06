/** The request ledger: what was posted and closed survives a restart, bounded, ids only. */

import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
	CLOSED_RECORD_TTL_MS,
	LEDGER_FILE,
	MAX_LEDGER_RECORDS,
	RequestLedger,
} from "../src/wire/ledger.ts";

function clocks() {
	const at = { mono: 1_000, wall: Date.parse("2026-12-05T10:00:00Z") };
	return { at, now: () => at.mono, wallNow: () => at.wall };
}
const deadline = (wall: number, ms: number) => new Date(wall + ms).toISOString();

describe("RequestLedger", () => {
	it("persists posted and closed requests — ids, a state and a count — at mode 0600, and reads them back", () => {
		const dataDir = join(mkdtempSync(join(tmpdir(), "ledger-")), "data");
		const { at, now, wallNow } = clocks();
		const ledger = new RequestLedger({ dataDir, now, wallNow });
		expect(ledger.path).toBe(join(dataDir, LEDGER_FILE));
		ledger.receive("r-1", "c-1", deadline(at.wall, 60_000));
		ledger.receive("r-2", "c-1", deadline(at.wall, 60_000));
		ledger.receive("r-3", "c-2", deadline(at.wall, 60_000));
		ledger.recordPost("r-1");
		ledger.close("r-2", "error", "model_error");
		const file = JSON.parse(readFileSync(ledger.path as string, "utf8"));
		expect(file).toEqual({
			v: 1,
			records: [
				{ requestId: "r-1", conversationId: "c-1", state: "open", posts: 1 },
				{
					requestId: "r-2",
					conversationId: "c-1",
					state: "closed",
					posts: 0,
					outcome: "error",
					errorClass: "model_error",
					closedAt: at.wall,
				},
			],
		});
		expect(statSync(ledger.path as string).mode & 0o777).toBe(0o600);
		const again = new RequestLedger({ dataDir, now, wallNow });
		expect(again.get("r-1")).toMatchObject({ posts: 1, state: "open" });
		expect(again.get("r-2")).toMatchObject({ state: "closed", outcome: "error" });
		expect(again.get("r-3")).toBeUndefined();
	});

	it("counts the deadline on the monotonic clock from receipt: a wall clock moved later changes nothing", () => {
		const { at, now, wallNow } = clocks();
		const ledger = new RequestLedger({ now, wallNow });
		expect(ledger.path).toBeUndefined();
		ledger.receive("r-1", "c-1", deadline(at.wall, 60_000));
		at.wall += 10 * 60_000;
		at.mono += 30_000;
		expect(ledger.remainingMs("r-1")).toBe(30_000);
		at.mono += 31_000;
		expect(ledger.remainingMs("r-1")).toBe(-1_000);
		expect(ledger.remainingMs("absent")).toBeUndefined();
		const unreadable = ledger.receive("r-2", "c-1", "not a time");
		expect(unreadable.deadlineAt).toBe(at.mono);
		expect(ledger.receive("r-1", "c-9", deadline(at.wall, 1)).conversationId).toBe("c-1");
	});

	it("keeps a closed record 24 hours, then drops it", () => {
		const dataDir = mkdtempSync(join(tmpdir(), "ledger-"));
		const { at, now, wallNow } = clocks();
		const ledger = new RequestLedger({ dataDir, now, wallNow });
		ledger.receive("r-old", "c-1", deadline(at.wall, 1_000));
		ledger.close("r-old", "answered");
		at.wall += CLOSED_RECORD_TTL_MS - 1;
		expect(new RequestLedger({ dataDir, now, wallNow }).get("r-old")).toBeDefined();
		at.wall += 2;
		expect(new RequestLedger({ dataDir, now, wallNow }).get("r-old")).toBeUndefined();
	});

	it("holds at most 2,000 records, dropping the oldest closed ones first", () => {
		const { at, now, wallNow } = clocks();
		const ledger = new RequestLedger({ now, wallNow });
		ledger.receive("open-first", "c", deadline(at.wall, 60_000));
		ledger.recordPost("open-first");
		for (let index = 0; index < MAX_LEDGER_RECORDS + 10; index += 1) {
			ledger.receive(`r-${index}`, "c", deadline(at.wall, 60_000));
			ledger.close(`r-${index}`, "answered");
		}
		expect(ledger.size).toBe(MAX_LEDGER_RECORDS);
		expect(ledger.get("open-first")).toBeDefined();
		expect(ledger.get("r-0")).toBeUndefined();
		expect(ledger.get(`r-${MAX_LEDGER_RECORDS + 9}`)).toBeDefined();
	});

	it("drops a released conversation's records, forgets a rejected request, and ignores the unknown", () => {
		const { at, now, wallNow } = clocks();
		const ledger = new RequestLedger({ now, wallNow });
		ledger.receive("r-1", "c-1", deadline(at.wall, 1_000));
		ledger.receive("r-2", "c-2", deadline(at.wall, 1_000));
		ledger.recordPost("r-2");
		expect(ledger.release("c-1")).toBe(1);
		expect(ledger.release("c-1")).toBe(0);
		ledger.forget("r-2");
		expect(ledger.get("r-2")).toBeDefined();
		ledger.receive("r-3", "c-3", deadline(at.wall, 1_000));
		ledger.forget("r-3");
		expect(ledger.get("r-3")).toBeUndefined();
		ledger.recordPost("absent");
		ledger.close("absent", "answered");
		ledger.close("r-2", "answered");
		ledger.close("r-2", "error", "internal");
		expect(ledger.get("r-2")).toMatchObject({ outcome: "answered" });
	});

	it("starts empty from a missing, corrupt or foreign file, keeping only well-formed records", () => {
		const dataDir = mkdtempSync(join(tmpdir(), "ledger-"));
		const { now, wallNow } = clocks();
		const path = join(dataDir, LEDGER_FILE);
		for (const text of ["{not json", "[]", '{"records":7}']) {
			writeFileSync(path, text);
			expect(new RequestLedger({ dataDir, now, wallNow }).size).toBe(0);
		}
		writeFileSync(
			path,
			JSON.stringify({
				records: [
					null,
					{ requestId: "r-1", conversationId: "c", state: "weird", posts: 0 },
					{ requestId: "r-2", conversationId: "c", state: "open", posts: 1.5 },
					{
						requestId: "r-3",
						conversationId: "c",
						state: "open",
						posts: 2,
						outcome: "made-up",
						errorClass: "made-up",
					},
				],
			}),
		);
		const ledger = new RequestLedger({ dataDir, now, wallNow });
		expect(ledger.size).toBe(1);
		expect(ledger.get("r-3")).toEqual({
			requestId: "r-3",
			conversationId: "c",
			state: "open",
			posts: 2,
		});
	});
});
