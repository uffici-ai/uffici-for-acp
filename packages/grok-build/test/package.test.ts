/** The harness package's own answers, outside a running multiplexer. */

import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { InstanceNotReady } from "@uffici-for-acp/core";
import { CREDENTIAL_PATH_MARK, EMAIL_MARK } from "@uffici-for-acp/core/kit";
import { afterEach, describe, expect, it } from "vitest";

import { homePaths, readRecordedDrift } from "../src/home.ts";
import {
	createGrokPackage,
	GROK_DOCTOR_LINES,
	GROK_KIND,
	MAX_OPEN_SESSIONS,
	RESERVED_PROMPT_PREFIXES,
	SHIP_KIND_STDERR,
	TURN_LIMIT_MS,
} from "../src/index.ts";
import { FIXED_MODE } from "../src/mode.ts";
import { makeRig, type Rig } from "./support/plugin-dir.ts";

let rig: Rig | undefined;
afterEach(() => {
	if (rig !== undefined) rmSync(rig.root, { recursive: true, force: true });
	rig = undefined;
});

const make = (r: Rig) =>
	createGrokPackage({
		pluginDir: r.pluginDir,
		node: process.execPath,
		policyRoot: join(r.root, "none"),
		env: {},
	});

describe("the harness package", () => {
	it("answers its versions, the settings in force and the hint from the block it started with", async () => {
		rig = makeRig();
		const pkg = make(rig);
		expect(pkg.kind).toBe(GROK_KIND);
		expect(pkg.maxOpenSessions).toBe(MAX_OPEN_SESSIONS);
		expect(pkg.turnLimitMs()).toBe(TURN_LIMIT_MS);
		expect(pkg.reservedPromptPrefixes).toEqual(RESERVED_PROMPT_PREFIXES);
		expect(GROK_DOCTOR_LINES.length).toBeGreaterThan(0);
		await pkg.layoutHome(rig.instance);
		await pkg.start(rig.instance, {}, { model: "grok-4.5", "tools.webSearch": "none" });
		const versions = await pkg.versions(rig.instance);
		expect(versions).toMatchObject({
			model: "grok-4.5",
			harness: "1.0.122",
			lockedHarness: "1.0.122",
		});
		expect(pkg.withheldPlatformTools(rig.instance)).toEqual(["web_search"]);
		expect(pkg.limitsHint.length).toBeGreaterThan(0);
		expect(pkg.settingsInForce(rig.instance).keys.model).toMatchObject({ value: "grok-4.5" });
		expect(await pkg.contextWindowTokens(rig.instance)).toBeGreaterThan(0);
		await expect(pkg.applySettings(rig.instance, { model: "gpt" })).rejects.toThrow();
		await pkg.applySettings(rig.instance, {});
		expect(await pkg.checkBeforePrompt(rig.instance)).toEqual({ restart: false, changed: [] });
		expect(await pkg.stopTurn({} as never)).toBe("close");
		await pkg.disableOwnMemory(rig.instance);
		await pkg.beforeFirstPrompt({} as never);
		expect(pkg.sessionOptions({ folder: "/w/c" } as never, {} as never)).toBeDefined();
		expect(pkg.reservedFolderNames.length).toBeGreaterThan(0);
		pkg.mapQuestion({ message: "m", requestedSchema: { properties: {} } } as never);
		expect(await pkg.detectDrift(rig.instance)).toEqual([]);
		expect(await pkg.removeSession("s1", rig.instance)).toBeUndefined();
		await pkg.clearInstance(rig.instance);
	});

	it("🔴 scrubs the instance home and email shapes from every log line, once a start served it", async () => {
		rig = makeRig();
		const pkg = make(rig);
		const filter = pkg.logLineFilter;
		const key = homePaths(rig.instance).apiKeyFile;
		const line = { source: "harness", message: `read ${key} for a@b.example` };
		expect(filter(line)).toMatchObject({ message: expect.stringContaining(EMAIL_MARK) });
		await pkg.layoutHome(rig.instance);
		await pkg.start(rig.instance, {}, {});
		expect(filter(line)).toEqual({
			source: "harness",
			message: `read ${CREDENTIAL_PATH_MARK} for ${EMAIL_MARK}`,
		});
		expect(SHIP_KIND_STDERR).toBe(true);
	});

	it("🔴 records a wrong mode and an unexpected request as drift, which the next start clears", async () => {
		rig = makeRig();
		const pkg = make(rig);
		await pkg.layoutHome(rig.instance);
		await pkg.start(rig.instance, {}, {});
		expect(
			await pkg.confirmMode({ modeState: { modes: { currentModeId: FIXED_MODE } } } as never),
		).toEqual({
			confirmed: true,
		});
		expect(
			await pkg.confirmMode({ modeState: { modes: { currentModeId: "ask" } } } as never),
		).toEqual({
			confirmed: false,
		});
		pkg.answerUnexpectedRequest({ toolCall: {}, options: [] } as never);
		expect(
			readRecordedDrift(rig.instance.dataDir)
				.map((d) => d.kind)
				.sort(),
		).toEqual(["mode", "permission_request"]);
		expect(await pkg.detectDrift(rig.instance)).toEqual(["mode", "permission_request"]);
		await pkg.start(rig.instance, {}, {});
		expect(readRecordedDrift(rig.instance.dataDir)).toEqual([]);
		expect(
			pkg.classifyPermissionRequest({ toolCall: { kind: "read" }, options: [] } as never).kind,
		).toBe("read_outside");
		expect(pkg.activityKind).toBeTypeOf("function");
	});

	it("reads sign-in from the key file and from what the turns answered", async () => {
		rig = makeRig();
		const pkg = make(rig);
		await pkg.layoutHome(rig.instance);
		expect(await pkg.signInState(rig.instance)).toBe("not_signed_in");
		writeFileSync(homePaths(rig.instance).apiKeyFile, "xai-fake\n", { mode: 0o600 });
		await pkg.start(rig.instance, {}, {});
		expect(pkg.classifyFailure({ stopReason: "end_turn" } as never)).toBeNull();
		expect(await pkg.signInState(rig.instance)).toBe("signed_in");
		expect(pkg.classifyFailure({ error: { code: -32000 } } as never)).toBe("not_signed_in");
		expect(await pkg.signInState(rig.instance)).not.toBe("signed_in");
		expect(pkg.classifyFailure({ error: { code: -32003 } } as never)).toBe("quota");
	});

	it("records no drift and no sign-in before a start served an instance", async () => {
		rig = makeRig();
		const pkg = make(rig);
		expect(
			await pkg.confirmMode({ modeState: { modes: { currentModeId: "ask" } } } as never),
		).toEqual({
			confirmed: false,
		});
		expect(pkg.answerUnexpectedRequest({ toolCall: {}, options: [] } as never)).toEqual({
			endTurn: true,
		});
		expect(pkg.classifyFailure({ error: { code: -32000 } } as never)).toBe("not_signed_in");
		expect(pkg.classifyFailure({ stopReason: "end_turn" } as never)).toBeNull();
		expect(readRecordedDrift(rig.instance.dataDir)).toEqual([]);
		expect(pkg.logLineFilter({ source: "harness", message: "plain" })).toEqual({
			source: "harness",
			message: "plain",
		});
	});

	it("🔴 refuses a program that is not the one setup pinned", async () => {
		rig = makeRig();
		const pkg = make(rig);
		expect(() => pkg.adapterStarted({ name: "grok", version: "1.0.122" })).not.toThrow();
		expect((await pkg.versions(rig.instance)).harness).toBe("1.0.122");
		expect(() => pkg.adapterStarted({ name: "grok", version: "1.0.121" })).toThrow(
			InstanceNotReady,
		);
		rmSync(join(rig.pluginDir, "program.json"));
		expect(() => pkg.adapterStarted({ name: "grok", version: "1.0.122" })).toThrow(
			InstanceNotReady,
		);
	});

	it("runs the doctor's lines and the sandbox check for its own plugin directory", async () => {
		rig = makeRig();
		const pkg = make(rig);
		await pkg.layoutHome(rig.instance);
		const lines = pkg.doctorChecks();
		expect(lines.length).toBe(GROK_DOCTOR_LINES.length);
		// The stand-in program answers nothing: the check cannot start it.
		expect(await pkg.sandboxCheck(rig.instance)).toBe("cannot_start");
	}, 60_000);
});
