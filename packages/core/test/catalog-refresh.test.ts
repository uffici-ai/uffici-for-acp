/**
 * The refresh's own rules (#3606), on an injected probe: one probe at a time, none
 * queued, the highest id answered, a stale id ignored, a throwing probe still answered.
 */

import { describe, expect, it } from "vitest";

import { CatalogRefresh } from "../src/catalog-refresh.ts";

function rig() {
	const probes: (() => void)[] = [];
	const answers: (number | undefined)[] = [];
	let counted = 0;
	let fail = false;
	let key = "a";
	const refresh: CatalogRefresh = new CatalogRefresh({
		probe: () =>
			new Promise<void>((resolve, reject) => {
				probes.push(() => (fail ? reject(new Error("probe")) : resolve()));
			}),
		answer: () => answers.push(refresh.answered),
		count: () => {
			counted += 1;
		},
		catalogKey: () => key,
	});
	return {
		refresh,
		probes,
		answers,
		counted: () => counted,
		failNext: () => {
			fail = true;
		},
		setKey: (next: string) => {
			key = next;
		},
	};
}

describe("CatalogRefresh", () => {
	it("runs one probe for refreshes received while it is in flight, answering the highest id", async () => {
		const made = rig();
		made.refresh.receive(1);
		made.refresh.receive(3);
		made.refresh.receive(2);
		expect(made.refresh.probing).toBe(true);
		await Promise.resolve();
		expect(made.probes).toHaveLength(1);
		made.probes[0]?.();
		await made.refresh.idle;
		expect(made.answers).toEqual([3]);
		expect(made.refresh.answered).toBe(3);
		expect(made.refresh.probing).toBe(false);
		expect(made.counted()).toBe(1);
	});

	it("ignores an id not above the last answered, and a non-integer one", async () => {
		const made = rig();
		made.refresh.receive(4);
		await Promise.resolve();
		made.probes[0]?.();
		await made.refresh.idle;
		made.refresh.receive(4);
		made.refresh.receive(2);
		made.refresh.receive(Number.NaN);
		made.refresh.receive(4.5);
		expect(made.refresh.probing).toBe(false);
		expect(made.probes).toHaveLength(1);
		made.refresh.receive(5);
		await Promise.resolve();
		made.probes[1]?.();
		await made.refresh.idle;
		expect(made.answers).toEqual([4, 5]);
	});

	it("answers even when the probe throws", async () => {
		const made = rig();
		made.failNext();
		made.refresh.receive(7);
		await Promise.resolve();
		made.probes[0]?.();
		await made.refresh.idle;
		expect(made.answers).toEqual([7]);
	});

	it("is idle before any refresh", async () => {
		const made = rig();
		await made.refresh.idle;
		expect(made.refresh.answered).toBeUndefined();
	});

	it("🔴 says whether THIS machine's catalog changed across the probe — and a failed probe is unchanged", async () => {
		const made = rig();
		expect(made.refresh.changed).toBeUndefined();
		made.refresh.receive(1);
		made.setKey("b");
		made.probes[0]?.();
		await made.refresh.idle;
		expect(made.refresh.changed).toBe(true);
		made.refresh.receive(2);
		made.probes[1]?.();
		await made.refresh.idle;
		expect(made.refresh.changed).toBe(false);
		made.failNext();
		made.refresh.receive(3);
		made.probes[2]?.();
		await made.refresh.idle;
		expect([made.refresh.answered, made.refresh.changed]).toEqual([3, false]);
	});
});
