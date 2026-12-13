/**
 * The Codex doctor (#3421 requirement 8, #3387 requirement 14): `doctor.js` prints the
 * core's lines and then the package's, every one once, in order, from what the running
 * plugin left behind — never a sign-in file, never an adapter.
 */

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	CORE_DOCTOR_LINES,
	coreDoctorLines,
	DRIFT_SLOTS,
	INSTANCE_DRIFT_CODE,
	INSTANCE_REPORT_FILE,
} from "@uffici-for-acp/core";
import { describe, expect, it } from "vitest";

import { DEFAULT_MODEL_ID } from "../src/config.ts";
import { DRIFT_KINDS } from "../src/drift.ts";
import { recordRunningDrift } from "../src/home.ts";
import { CODEX_DOCTOR_LINES, createCodexPackage } from "../src/index.ts";
import { POLICY_DIR } from "../src/policy.ts";
import { SETTINGS_DECLARATION } from "../src/settings.ts";
import { doctorMain } from "../src/steps/doctor.ts";
import { CONFINING_PROGRAM, makeRig, type Rig, rigOptions } from "./support/plugin-dir.ts";

function report(rig: Rig, body: Record<string, unknown>): void {
	mkdirSync(rig.instance.dataDir, { recursive: true });
	writeFileSync(join(rig.instance.dataDir, INSTANCE_REPORT_FILE), JSON.stringify(body));
}

/** A rig whose instance home is laid out, as setup leaves it. */
async function laidOut(program: string): Promise<Rig> {
	const rig = await makeRig({ program });
	await createCodexPackage(rigOptions(rig)).layoutHome(rig.instance);
	return rig;
}

async function doctor(rig: Rig): Promise<{ code: number; lines: string[] }> {
	const lines: string[] = [];
	const options = rigOptions(rig);
	const code = await doctorMain([rig.instance.home, rig.instance.dataDir], rig.pluginDir, {
		env: {},
		policyRoot: options.policyRoot,
		system: rig.system,
		arch: rig.arch,
		write: (line) => lines.push(line),
	});
	return { code, lines };
}

const signedInWithDefault = {
	signInState: "signed_in",
	settingsInForce: { revision: 1, keys: { model: { state: "in_force", value: DEFAULT_MODEL_ID } } },
};

describe("the Codex doctor", () => {
	it("🔴 prints one line per entry of the core's list, then the package's, in order, and passes", async () => {
		const rig = await laidOut(CONFINING_PROGRAM);
		report(rig, signedInWithDefault);
		const { code, lines } = await doctor(rig);
		const core = coreDoctorLines(SETTINGS_DECLARATION);
		// Every entry once: nothing skipped, whatever either list holds.
		expect(lines).toHaveLength(core.length + CODEX_DOCTOR_LINES.length);
		expect(lines.slice(core.length).map((line) => line.split(":")[0])).toEqual([
			"sandbox",
			"sign-in",
			"instance home",
			"model",
			"versions",
			"drift",
			"machine policy",
		]);
		expect(lines).toContain("sign-in: signed in");
		expect(lines).toContain(`model: ${DEFAULT_MODEL_ID} (default)`);
		expect(lines).toContain("sandbox: confines a command");
		expect(lines.find((line) => line.startsWith("versions:"))).toMatch(
			/as the release locks them$/,
		);
		expect(code).toBe(0);
		expect(CORE_DOCTOR_LINES.length).toBeGreaterThan(0);
	});

	it("🔴 fails on an instance that is not signed in, saying to run uffici sign-in", async () => {
		const rig = await laidOut(CONFINING_PROGRAM);
		report(rig, { signInState: "not_signed_in" });
		const { code, lines } = await doctor(rig);
		expect(lines).toContain("sign-in: not signed in — run uffici sign-in");
		expect(code).toBe(1);
	});

	it("🔴 reads the model from the running plugin's report: the default it fell back to, or another", async () => {
		const rig = await laidOut(CONFINING_PROGRAM);
		report(rig, {
			signInState: "signed_in",
			settingsInForce: {
				revision: 2,
				keys: { model: { state: "refused", reason: "not_offered" } },
			},
		});
		expect((await doctor(rig)).lines).toContain(
			`model: the chosen model is not offered on this machine — running the default, ${DEFAULT_MODEL_ID}`,
		);
		report(rig, {
			signInState: "signed_in",
			settingsInForce: {
				revision: 3,
				keys: { model: { state: "in_force", value: "other-model" } },
			},
		});
		expect((await doctor(rig)).lines).toContain("model: other-model");
	});

	it("says what is not known yet when the plugin has not reported, without failing", async () => {
		const rig = await laidOut(CONFINING_PROGRAM);
		const { code, lines } = await doctor(rig);
		expect(lines).toContain(
			"sign-in: not known yet — it is found when the agent next opens a conversation",
		);
		expect(lines.find((line) => line.startsWith("model:"))).toMatch(/no report yet/);
		expect(code).toBe(0);
	});

	it("fails on recorded drift, a version off the lock and a machine policy, each naming what to do", async () => {
		const rig = await laidOut(CONFINING_PROGRAM);
		report(rig, signedInWithDefault);
		recordRunningDrift(rig.instance.dataDir, "permission_request");
		writeFileSync(
			join(rig.pluginDir, "node_modules", "@openai/codex", "package.json"),
			JSON.stringify({ version: "0.0.1" }),
		);
		const policy = join(rigOptions(rig).policyRoot, POLICY_DIR);
		mkdirSync(policy, { recursive: true });
		writeFileSync(join(policy, "managed_config.toml"), "");
		const { code, lines } = await doctor(rig);
		expect(lines).toContain("drift: permission_request — run uffici setup again");
		expect(lines.find((line) => line.startsWith("versions:"))).toMatch(
			/^versions: harness 0\.0\.1 \(the release locks .+\) — run uffici setup again$/,
		);
		expect(lines.find((line) => line.startsWith("machine policy:"))).toMatch(/Remove the policy/);
		expect(code).toBe(1);
	});

	it("fails the sandbox line with the manifest's own sentence when the sandbox cannot start", async () => {
		const rig = await laidOut("#!/bin/sh\nexit 1\n");
		writeFileSync(
			join(rig.pluginDir, "uffici-plugin.json"),
			JSON.stringify({ install: [{ failures: { "21": "the sandbox cannot start here." } }] }),
		);
		report(rig, signedInWithDefault);
		const { code, lines } = await doctor(rig);
		expect(lines).toContain("sandbox: the sandbox cannot start here.");
		expect(code).toBe(1);
	});

	it("fails the instance home line when setup's layout is missing", async () => {
		const rig = await makeRig({ program: CONFINING_PROGRAM });
		report(rig, signedInWithDefault);
		const { code, lines } = await doctor(rig);
		expect(lines.find((line) => line.startsWith("instance home:"))).toMatch(
			/missing — run uffici setup again$/,
		);
		expect(code).toBe(1);
	});
});

describe("the Codex doctor's other answers", () => {
	it("says no model is reported yet for a key without a value, and names an adapter not installed", async () => {
		const rig = await laidOut(CONFINING_PROGRAM);
		report(rig, {
			signInState: "signed_in",
			settingsInForce: { revision: 1, keys: { model: { state: "waiting" } } },
		});
		rmSync(join(rig.pluginDir, "node_modules", "@agentclientprotocol/codex-acp"), {
			recursive: true,
		});
		const { code, lines } = await doctor(rig);
		expect(lines).toContain("model: no model reported yet");
		expect(lines.find((line) => line.startsWith("versions:"))).toMatch(
			/^versions: adapter not installed \(the release locks .+\) — run uffici setup again$/,
		);
		expect(code).toBe(1);
	});

	it("still tells what to do when the manifest has no sentence for the sandbox's code", async () => {
		const rig = await laidOut("#!/bin/sh\nexit 1\n");
		writeFileSync(join(rig.pluginDir, "uffici-plugin.json"), "not json");
		report(rig, signedInWithDefault);
		expect((await doctor(rig)).lines).toContain(
			"sandbox: the sandbox check failed — run uffici setup again",
		);
	});

	it("answers a usage error from the step with no instance named", async () => {
		const lines: string[] = [];
		expect(await doctorMain([], "/nowhere", { write: (line) => lines.push(line) })).toBe(2);
		expect(lines).toHaveLength(1);
	});
});

describe("the Codex drift kinds on the hello (#3421 requirement 7)", () => {
	it("🔴 fits every kind in the hello's instance list: a code of the wire's shape, inside its bound", () => {
		// The Codex hello carries no `mcpServers` or `localMemory`: every kind rides `instance`.
		expect(DRIFT_KINDS.length).toBeGreaterThan(0);
		expect(DRIFT_KINDS.length).toBeLessThanOrEqual(DRIFT_SLOTS.instance);
		expect(DRIFT_KINDS.filter((kind) => !INSTANCE_DRIFT_CODE.test(kind))).toEqual([]);
	});
});
