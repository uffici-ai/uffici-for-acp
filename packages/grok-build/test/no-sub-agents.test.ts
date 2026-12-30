/**
 * The harness's own sub-agents stay off: a part of the work is handed to a Uffici task,
 * which people see and can stop, never to an agent the harness starts on its own.
 */

import { describe, expect, it } from "vitest";

import { buildConfigToml, DEFAULT_SETTINGS } from "../src/config.ts";

describe("Grok Build starts no sub-agent of its own", () => {
	it("switches subagents off in the program's configuration", () => {
		const toml = buildConfigToml(DEFAULT_SETTINGS);
		expect(toml).toMatch(/\[subagents\]\nenabled = false\n/);
	});
});
