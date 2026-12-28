/**
 * The sandbox check against the REAL pinned program on a machine whose sandbox is prepared
 * (bubblewrap and socat): a command confined to its folder, with no network, answers `ok`.
 * Runs on the job that prepares the sandbox (`test:sandbox`), never in the ordinary run.
 */

import { rmSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { programPath } from "../src/program.ts";
import { checkCommand, sandboxCheck } from "../src/sandbox-check.ts";
import { makeRig, type Rig } from "./support/plugin-dir.ts";

let rig: Rig | undefined;
afterEach(() => {
	if (rig !== undefined) rmSync(rig.root, { recursive: true, force: true });
	rig = undefined;
});

describe("the sandbox check, on the real program", () => {
	it("🔴 answers ok: the folder works, nothing outside is read, written or reached", async () => {
		rig = await makeRig();
		const verdict = await sandboxCheck({
			program: programPath(rig.pluginDir),
			instanceHome: join(rig.root, "check-home"),
			system: "linux",
			path: process.env.PATH,
		});
		expect(verdict).toBe("ok");
	});

	it("tries a connection in the command it asks for", () => {
		expect(checkCommand("/c", "/o", 4242)).toContain("/dev/tcp/127.0.0.1/4242");
	});
});
