/** The log shipper: bounded lines, the token's line dropped whole, one push at a time. */

import { describe, expect, it } from "vitest";

import {
	boundAttrs,
	LogShipper,
	MAX_ATTR_VALUE_CHARS,
	MAX_ENTRIES_PER_PUSH,
	MAX_MESSAGE_CHARS,
	MAX_PUSH_BYTES,
	MAX_QUEUED_BYTES,
	MAX_QUEUED_ENTRIES,
	type PushAnswer,
	type PushEntry,
} from "../src/log/shipper.ts";

const TOKEN = "secret-token-0123456789abcdef0123456789";

function shipper(
	answer: (entries: PushEntry[]) => Promise<PushAnswer> | PushAnswer = () => ({
		ok: true,
		payload: { accepted: 1 },
	}),
) {
	const pushes: PushEntry[][] = [];
	let wall = Date.parse("2026-12-05T10:00:00Z");
	const log = new LogShipper({
		push: async ({ entries }) => {
			pushes.push(entries);
			return answer(entries);
		},
		token: () => TOKEN,
		wallNow: () => wall,
	});
	return { log, pushes, tick: (ms: number) => (wall += ms) };
}

describe("LogShipper", () => {
	it("drops a line holding the token anywhere — message, attribute key or value, nested — whole", async () => {
		const { log, pushes } = shipper();
		log.info(`connected with ${TOKEN}`);
		log.warn("x", { [`k${TOKEN}`]: 1 });
		log.error("x", { nested: { deep: [TOKEN] } });
		log.info("wire.connected", { features: 3 });
		expect(log.refused).toBe(3);
		await log.flush();
		expect(pushes).toHaveLength(1);
		expect(JSON.stringify(pushes)).not.toContain(TOKEN);
		expect(pushes[0]?.[0]).toMatchObject({
			source: "plugin",
			level: "info",
			logger: "uffici",
			message: "wire.connected",
			attrs: { features: 3 },
			ts: "2026-12-05T10:00:00.000Z",
		});
	});

	it("drops a line a filter put the token into, and one a filter dropped", async () => {
		const pushes: PushEntry[][] = [];
		const log = new LogShipper({
			push: async ({ entries }) => {
				pushes.push(entries);
				return { ok: true, payload: {} };
			},
			token: () => TOKEN,
			filter: (entry) =>
				entry.message === "drop" ? null : { ...entry, message: `${entry.message}${TOKEN}` },
		});
		log.debug("drop");
		log.info("keep");
		expect(log.refused).toBe(1);
		expect(log.queued).toHaveLength(0);
	});

	it("bounds the message, each attribute and the attributes' bytes", () => {
		const { log } = shipper();
		log.info("m".repeat(MAX_MESSAGE_CHARS + 5), { a: "v".repeat(MAX_ATTR_VALUE_CHARS + 5) });
		const [entry] = log.queued;
		expect(entry?.message).toHaveLength(MAX_MESSAGE_CHARS);
		expect(entry?.attrs?.a).toHaveLength(MAX_ATTR_VALUE_CHARS);
		const many = Object.fromEntries(
			Array.from({ length: 40 }, (_, index) => [`k${index}`, "v".repeat(500)]),
		);
		const bounded = boundAttrs({ ...many, object: { x: 1 }, skipped: undefined }) ?? {};
		expect(Buffer.byteLength(JSON.stringify(bounded))).toBeLessThanOrEqual(4_096);
		expect(boundAttrs({ o: { x: 1 }, n: 2, b: true })).toEqual({ o: '{"x":1}', n: 2, b: true });
		expect(boundAttrs(undefined)).toBeUndefined();
		expect(boundAttrs({ gone: undefined })).toBeUndefined();
	});

	it("pushes at most 500 lines, one push in flight, and drops the oldest past 5,000 lines", async () => {
		let release: (() => void) | undefined;
		const { log, pushes } = shipper(
			() => new Promise((resolve) => (release = () => resolve({ ok: true, payload: {} }))),
		);
		for (let index = 0; index < MAX_QUEUED_ENTRIES + 3; index += 1) log.info(`line-${index}`);
		expect(log.queued).toHaveLength(MAX_QUEUED_ENTRIES);
		expect(log.dropped).toBe(3);
		expect(log.queued[0]?.message).toBe("line-3");
		const first = log.flush();
		const second = log.flush();
		expect(second).toBe(first);
		release?.();
		await first;
		expect(pushes).toHaveLength(1);
		expect(pushes[0]).toHaveLength(MAX_ENTRIES_PER_PUSH);
	});

	it("drops the oldest past 2 MiB queued", () => {
		const { log } = shipper();
		for (let index = 0; index < 200; index += 1) log.info("m".repeat(15_000));
		const bytes = log.queued.reduce(
			(sum, entry) => sum + Buffer.byteLength(JSON.stringify(entry)),
			0,
		);
		expect(bytes).toBeLessThanOrEqual(MAX_QUEUED_BYTES);
		expect(log.dropped).toBeGreaterThan(0);
	});

	it("requeues on busy and on a failed or thrown push; raises its floor; pauses when disabled", async () => {
		const answers: (PushAnswer | Error)[] = [
			{ ok: true, payload: { busy: true } },
			{ ok: false },
			new Error("gone"),
			{ ok: true, payload: { pluginLevel: "warn" } },
			{ ok: true, payload: { disabled: true, retryAfterSeconds: 30 } },
		];
		const { log, pushes, tick } = shipper(() => {
			const next = answers.shift() as PushAnswer | Error;
			if (next instanceof Error) throw next;
			return next;
		});
		log.info("one");
		for (let round = 0; round < 3; round += 1) {
			await log.flush();
			expect(log.queued.map((entry) => entry.message)).toEqual(["one"]);
		}
		await log.flush();
		log.info("below the floor");
		expect(log.queued).toHaveLength(0);
		log.warn("kept");
		log.error("kept too");
		await log.flush();
		expect(log.queued).toHaveLength(0);
		log.error("paused");
		await log.flush();
		expect(pushes).toHaveLength(5);
		tick(29_000);
		await log.flush();
		expect(pushes).toHaveLength(5);
		tick(2_000);
		await log.flush();
		expect(pushes).toHaveLength(6);
		await log.flush();
	});

	it("pauses sixty seconds when disabled names no wait, and logs at every level", async () => {
		const { log, pushes, tick } = shipper(() => ({ ok: true, payload: { disabled: true } }));
		log.debug("d");
		await log.flush();
		log.log("error", "e");
		tick(59_000);
		await log.flush();
		expect(pushes).toHaveLength(1);
		tick(2_000);
		await log.flush();
		expect(pushes).toHaveLength(2);
	});

	it("🔴 ships a harness stderr line as source `harness`, under the token check, never the plugin's floor (#3421)", async () => {
		const { log, pushes } = shipper((entries) => ({
			ok: true,
			payload: { accepted: entries.length, pluginLevel: "error" },
		}));
		log.info("first");
		await log.flush();
		// The plugin's floor is now `error`: a plugin info line drops, a harness line does not.
		log.info("dropped by the plugin floor");
		log.harness("the harness said something");
		log.harness(`a line with ${TOKEN} in it`);
		await log.flush();
		expect(pushes[1]).toEqual([
			expect.objectContaining({
				source: "harness",
				level: "info",
				logger: "stderr",
				message: "the harness said something",
			}),
		]);
		expect(log.refused).toBe(1);
	});

	it("🔴 holds one push to 200 KiB however many lines are queued (#3421)", async () => {
		const { log, pushes } = shipper();
		for (let i = 0; i < 40; i++) log.harness("x".repeat(MAX_MESSAGE_CHARS));
		await log.flush();
		const bytes =
			pushes[0]?.reduce((sum, entry) => sum + Buffer.byteLength(JSON.stringify(entry)), 0) ?? 0;
		expect(bytes).toBeLessThanOrEqual(MAX_PUSH_BYTES);
		expect(pushes[0]?.length).toBeGreaterThan(1);
		expect(pushes[0]?.length).toBeLessThan(40);
		expect(log.queued.length).toBe(40 - (pushes[0]?.length ?? 0));
	});
});
