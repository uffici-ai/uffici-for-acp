/** The harness package's own answers, outside a running adapter. */

import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { InstanceNotReady } from "@uffici-for-acp/core";
import { CREDENTIAL_PATH_MARK, EMAIL_MARK } from "@uffici-for-acp/core/kit";
import { afterEach, describe, expect, it } from "vitest";

import { CLAUDE_PLAN_OPTION, PLUGIN_OPTIONS_ENV } from "../src/config.ts";
import { prepareFolder } from "../src/folder.ts";
import { homePaths, layoutHome, readRecordedDrift, recordRunningDrift } from "../src/home.ts";
import {
	CLAUDE_DOCTOR_LINES,
	createClaudePackage,
	MAX_OPEN_SESSIONS,
	SHIP_KIND_STDERR,
	TURN_LIMIT_MS,
} from "../src/index.ts";
import { PROGRAM_PACKAGE } from "../src/program.ts";
import { doctorMain } from "../src/steps/doctor.ts";
import { installMain } from "../src/steps/install.ts";
import { preflight } from "../src/steps/preflight.ts";
import {
	SANDBOX_CHECK_EXIT,
	sandboxCheckMain,
	sandboxCheckStep,
} from "../src/steps/sandbox-check.ts";
import { supportedSystem } from "../src/systems.ts";
import { makeRig, type Rig } from "./support/plugin-dir.ts";

let rig: Rig | undefined;
afterEach(() => {
	if (rig !== undefined) rmSync(rig.root, { recursive: true, force: true });
	rig = undefined;
});

describe("the harness package", () => {
	it("answers its versions, the settings in force and the hint from the block it started with", async () => {
		rig = await makeRig();
		const pkg = createClaudePackage({
			pluginDir: rig.pluginDir,
			node: process.execPath,
			policyRoot: join(rig.root, "none"),
		});
		expect(pkg.maxOpenSessions).toBe(MAX_OPEN_SESSIONS);
		expect(pkg.turnLimitMs()).toBe(TURN_LIMIT_MS);
		expect(CLAUDE_DOCTOR_LINES.length).toBeGreaterThan(0);
		await pkg.layoutHome(rig.instance);
		await pkg.start(rig.instance, {}, { model: "haiku", "tools.webSearch": "none" });
		const versions = await pkg.versions(rig.instance);
		expect(versions.model).toBe("haiku");
		expect(versions.harness).toBe(versions.lockedHarness);
		expect(pkg.withheldPlatformTools(rig.instance)).toEqual(["web_search"]);
		expect(pkg.limitsHint).toContain("cannot search the web");
		expect(pkg.settingsInForce(rig.instance).keys.model).toEqual({
			state: "in_force",
			value: "haiku",
		});
		await expect(pkg.applySettings(rig.instance, { model: "gpt" })).rejects.toThrow();
		expect(await pkg.checkBeforePrompt(rig.instance)).toEqual({ restart: false, changed: [] });
		const sessions = join(homePaths(rig.instance).claudeHome, "projects");
		mkdirSync(sessions, { recursive: true });
		writeFileSync(join(sessions, "session.jsonl"), "{}\n");
		expect(await pkg.removeSession("s", rig.instance)).toBe("store");
		expect(existsSync(sessions)).toBe(false);
		expect(await pkg.contextWindowTokens(rig.instance)).toBeLessThan(200_000);
		expect(await pkg.detectDrift(rig.instance)).toEqual([]);
		await pkg.disableOwnMemory(rig.instance);
		expect(await pkg.stopTurn({} as never)).toBe("close");
		expect(pkg.mapQuestion({} as never)).toBeUndefined();
		expect(pkg.classifyPermissionRequest({ toolCall: { kind: "read" } } as never)).toBeDefined();
		expect(pkg.answerUnexpectedRequest({ options: [] } as never)).toBeDefined();
		expect(await pkg.sandboxCheck(rig.instance).catch(() => "threw")).toBeDefined();
	});

	it("🔴 scrubs the program's home and email shapes from every log line, once a start served it", async () => {
		rig = await makeRig();
		const pkg = createClaudePackage({
			pluginDir: rig.pluginDir,
			node: process.execPath,
			policyRoot: join(rig.root, "none"),
		});
		const filter = pkg.logLineFilter;
		expect(filter).toBeDefined();
		const home = homePaths(rig.instance).claudeHome;
		const line = { source: "harness", message: `read ${home}/.credentials.json for a@b.example` };
		expect(filter?.(line)).toEqual({
			source: "harness",
			message: `read ${home}/.credentials.json for ${EMAIL_MARK}`,
		});
		await pkg.layoutHome(rig.instance);
		await pkg.start(rig.instance, {}, {});
		expect(filter?.({ ...line, attrs: { file: `${home}/api-key` } })).toEqual({
			source: "harness",
			message: `read ${CREDENTIAL_PATH_MARK} for ${EMAIL_MARK}`,
			attrs: { file: CREDENTIAL_PATH_MARK },
		});
		expect(SHIP_KIND_STDERR).toBe(true);
	});

	it("🔴 records a wrong mode and an unexpected request as drift, which the next start clears", async () => {
		rig = await makeRig();
		const pkg = createClaudePackage({
			pluginDir: rig.pluginDir,
			node: process.execPath,
			policyRoot: join(rig.root, "none"),
		});
		await pkg.layoutHome(rig.instance);
		await pkg.start(rig.instance, {}, {});
		expect(await pkg.detectDrift(rig.instance)).toEqual([]);
		const wrong = { modeState: { modes: { currentModeId: "bypassPermissions" } } } as never;
		expect(await pkg.confirmMode(wrong)).toEqual({ confirmed: false });
		pkg.answerUnexpectedRequest({ options: [] } as never);
		pkg.answerUnexpectedRequest({ options: [] } as never);
		expect(readRecordedDrift(rig.instance.dataDir)).toEqual([
			{ kind: "mode", firstSeen: expect.any(String), count: 1 },
			{ kind: "permission_request", firstSeen: expect.any(String), count: 2 },
		]);
		expect(await pkg.detectDrift(rig.instance)).toEqual(["mode", "permission_request"]);
		await pkg.start(rig.instance, {}, {});
		expect(readRecordedDrift(rig.instance.dataDir)).toEqual([]);
		expect(() => recordRunningDrift(rig?.instance.dataDir ?? "", "settings_hash")).toThrow();
	});

	it("🔴 puts the machine's plan option in force: reported, and the plan's login kept by a session's removal", async () => {
		rig = await makeRig();
		const pkg = createClaudePackage({
			pluginDir: rig.pluginDir,
			node: process.execPath,
			policyRoot: join(rig.root, "none"),
			env: { [PLUGIN_OPTIONS_ENV]: CLAUDE_PLAN_OPTION },
		});
		await pkg.layoutHome(rig.instance);
		await pkg.start(rig.instance, {}, { signIn: "apiKey" });
		expect(pkg.settingsInForce(rig.instance).keys.signIn?.value).toBe("claudePlan");
		const login = join(homePaths(rig.instance).claudeHome, ".credentials.json");
		writeFileSync(login, "{}");
		expect(await pkg.removeSession("s", rig.instance)).toBe("store");
		expect(existsSync(login)).toBe(true);
	});

	it("reads sign-in from the key file and from what the turns answered", async () => {
		rig = await makeRig();
		const pkg = createClaudePackage({
			pluginDir: rig.pluginDir,
			node: process.execPath,
			now: () => 0,
		});
		layoutHome(rig.instance, { pluginDir: rig.pluginDir });
		expect(await pkg.signInState(rig.instance)).toBe("not_signed_in");
		writeFileSync(homePaths(rig.instance).apiKeyFile, "k\n");
		await pkg.start(rig.instance, {}, {});
		expect(pkg.classifyFailure({ stopReason: "end_turn" } as never)).toBeNull();
		expect(await pkg.signInState(rig.instance)).toBe("signed_in");
		expect(pkg.classifyFailure({ error: { code: -32000 } } as never)).toBe("not_signed_in");
		expect(await pkg.signInState(rig.instance)).not.toBe("signed_in");
		await pkg.clearInstance(rig.instance);
		expect(await pkg.signInState(rig.instance)).toBe("not_signed_in");
	});

	it("🔴 a plan machine reads its plan login BEFORE the program starts: the core asks first", async () => {
		rig = await makeRig();
		const env = { [PLUGIN_OPTIONS_ENV]: CLAUDE_PLAN_OPTION };
		const pkg = createClaudePackage({ pluginDir: rig.pluginDir, env, now: () => 0 });
		await pkg.layoutHome(rig.instance);
		const paths = homePaths(rig.instance);
		expect(await pkg.signInState(rig.instance)).toBe("not_signed_in");
		writeFileSync(paths.planSignedIn, "");
		expect(existsSync(paths.apiKeyFile)).toBe(false);
		// No start yet: the core's start checks ask the sign-in state first, and anything
		// but not_signed_in lets the program start.
		expect(await pkg.signInState(rig.instance)).toBe("unknown");
	});

	it("🔴 lays a plan machine's home out as a plan home, so the doctor reads the plan", async () => {
		rig = await makeRig();
		layoutHome(rig.instance, {
			pluginDir: rig.pluginDir,
			env: { [PLUGIN_OPTIONS_ENV]: CLAUDE_PLAN_OPTION },
		});
		expect(readFileSync(homePaths(rig.instance).signInMethod, "utf8").trim()).toBe("claudePlan");
	});

	it("🔴 refuses an adapter that is not the one setup locked", async () => {
		rig = await makeRig();
		const pkg = createClaudePackage({ pluginDir: rig.pluginDir });
		const locked = (await pkg.versions(rig.instance)).adapter;
		expect(() => pkg.adapterStarted({ version: locked })).not.toThrow();
		expect((await pkg.versions(rig.instance)).adapter).toBe(locked);
		expect(() => pkg.adapterStarted({ version: "0.0.1" })).toThrow(InstanceNotReady);
		writeFileSync(
			join(rig.pluginDir, "package.json"),
			JSON.stringify({ dependencies: { [PROGRAM_PACKAGE]: "1" } }),
		);
		expect(() => pkg.adapterStarted({ version: locked })).toThrow(/Run setup again/);
	});
});

describe("the step entry points", () => {
	it("answer 2 without both folders", async () => {
		expect(await installMain([], "/nowhere")).toBe(2);
		expect(await sandboxCheckMain(["/home"], "/nowhere")).toBe(2);
	});

	it("run the sandbox check for this machine and map its verdict", async () => {
		rig = await makeRig();
		const code = await sandboxCheckStep({
			pluginDir: rig.pluginDir,
			instanceHome: rig.instance.home,
			check: async () => "ok",
		});
		expect(code).toBe(SANDBOX_CHECK_EXIT.ok);
	});

	it("judge this machine with its own facts and its own bubblewrap", () => {
		expect(typeof supportedSystem()).toBe("boolean");
		expect(
			typeof preflight({ env: { PATH: "/usr/bin:/bin" }, policyRoot: "/nonexistent-policy" }),
		).toBe("number");
	});

	it("print the doctor with this machine's defaults", async () => {
		rig = await makeRig();
		const lines: string[] = [];
		await doctorMain([rig.instance.home, rig.instance.dataDir], rig.pluginDir, {
			write: (line) => lines.push(line),
		});
		expect(lines.length).toBeGreaterThan(0);
	});

	it("print every doctor line for this plugin directory", async () => {
		rig = await makeRig();
		const lines: string[] = [];
		const code = await doctorMain([rig.instance.home, rig.instance.dataDir], rig.pluginDir, {
			env: { PATH: "/usr/bin:/bin" },
			policyRoot: join(rig.root, "none"),
			system: "linux",
			arch: "x64",
			write: (line) => lines.push(line),
		});
		expect(typeof code).toBe("number");
		expect(lines.length).toBeGreaterThan(0);
	});
});

describe("preparing a conversation's folder", () => {
	it("removes reserved names, unlinks a reserved link without following it, and stops at the depth", async () => {
		rig = await makeRig();
		const folder = join(rig.root, "work");
		const target = join(rig.root, "outside");
		mkdirSync(join(folder, "a", ".claude"), { recursive: true });
		mkdirSync(target);
		writeFileSync(join(target, "keep"), "x");
		symlinkSync(target, join(folder, ".git"));
		writeFileSync(join(folder, "CLAUDE.md"), "x");
		expect(await prepareFolder(folder)).toEqual({ removed: 3 });
		expect(await prepareFolder(join(folder, "a"))).toEqual({ removed: 0 });
		await expect(prepareFolder(join(rig.root, "gone"))).rejects.toMatchObject({ code: "ENOENT" });
	});
});
