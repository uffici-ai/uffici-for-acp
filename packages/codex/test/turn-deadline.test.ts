/**
 * #3388 requirement 16: the Codex turn limit, end to end through the core with a fake
 * clock — a turn that outlasts it is ended by the core inside the 300 seconds, whatever
 * longer deadline the brief carries.
 */

import { OUTCOMES } from "@uffici-for-acp/core";
import { afterEach, describe, expect, it } from "vitest";

import { AcpRig, until } from "../../core/test/support/acp-rig.ts";
import { codexPackage, TURN_LIMIT_MS } from "../src/index.ts";

let rig: AcpRig | undefined;
afterEach(async () => {
	await rig?.stop();
	rig = undefined;
});

const pause = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("the Codex turn limit", () => {
	it("ends a turn that outlasts 300 seconds, though the brief allows ten minutes", async () => {
		rig = await AcpRig.start({ pkg: { turnLimitMs: () => codexPackage.turnLimitMs() } });
		const current = rig;
		expect(TURN_LIMIT_MS).toBe(300_000);
		await current.agent.behave("session/prompt", { steps: [{ waitCancel: {} }] });
		await current.brief("r1", { ms: 600_000 });
		await until(() => current.agent.calls("session/prompt").length === 1);
		// The core's deadline row fires 10 seconds before the limit, so the sentence is
		// posted before the 300 seconds are up.
		current.wire.clock.advance(TURN_LIMIT_MS - 10_001);
		await pause();
		expect(current.done("r1")).toBeUndefined();
		current.wire.clock.advance(1);
		expect(await current.closed("r1")).toMatchObject({ outcome: "error", errorClass: "timeout" });
		expect(current.posts("r1").map((post) => post.text)).toEqual([OUTCOMES.deadline.sentence]);
		expect(current.agent.calls("session/cancel")).toHaveLength(1);
	});
});
