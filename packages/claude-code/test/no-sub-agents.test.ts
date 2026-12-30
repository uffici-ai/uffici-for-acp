/**
 * The harness's own sub-agents stay off: a part of the work is handed to a Uffici task,
 * which people see and can stop, never to an agent the harness starts on its own.
 */

import { describe, expect, it } from "vitest";

import { SESSION_TOOLS } from "../src/config.ts";

describe("Claude Agent starts no sub-agent of its own", () => {
	it("offers no Task or Agent tool to a session", () => {
		const offered: readonly string[] = SESSION_TOOLS;
		expect(offered.length).toBeGreaterThan(0);
		for (const tool of ["Task", "Agent"]) expect(offered).not.toContain(tool);
	});
});
