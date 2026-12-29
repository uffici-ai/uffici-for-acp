/** The package's pure parts and its home, each by itself. */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { type HarnessSession, InstanceNotReady } from "@uffici-for-acp/core";
import { afterEach, describe, expect, it } from "vitest";

import { createActivityReader, UFFICI_TOOL_PREFIX } from "../src/activity.ts";
import {
	buildSettingsFile,
	CLAUDE_PLAN_OPTION,
	claudeSettings,
	DEFAULT_SETTINGS,
	fileGuardCommand,
	InvalidSettings,
	machineAsksPlan,
	PLUGIN_OPTIONS_ENV,
	withheldFor,
	withMachineOptions,
} from "../src/config.ts";
import { ADAPTER_ENV_NAMES, adapterEnv, DEV_MODEL_VARIABLE, MAX_RETRIES } from "../src/env.ts";
import { classifyFailure } from "../src/failures.ts";
import { buildLimitsHint } from "../src/hint.ts";
import {
	clearInstance,
	clearProgramState,
	detectDrift,
	devModelSeam,
	hasKeyFile,
	hasPlanLogin,
	homePaths,
	instanceSystem,
	layoutHome,
	PLAN_LOGIN_NAMES,
	planByMachine,
	planSignOutFailed,
	programLogout,
	releasedPluginVersion,
	SESSION_STORE_DIR,
	signInMethodOf,
	signOutAndClear,
	start,
} from "../src/home.ts";
import { modeConfirmed } from "../src/mode.ts";
import { POLICY_DIRS } from "../src/policy.ts";
import {
	installedVersion,
	lockedVersions,
	PROGRAM_HASH_FILE,
	ProgramUnavailable,
	programPackage,
	programState,
} from "../src/program.ts";
import { alignSessionOptions, claudeSettingsInForce } from "../src/settings.ts";
import { makeRig, type Rig } from "./support/plugin-dir.ts";

let rig: Rig | undefined;
afterEach(() => {
	if (rig !== undefined) rmSync(rig.root, { recursive: true, force: true });
	rig = undefined;
});

describe("the settings", () => {
	it("read a block, defaults for a missing key, and refuse any other value by key", () => {
		expect(claudeSettings({})).toEqual(DEFAULT_SETTINGS);
		expect(
			claudeSettings({ model: "haiku", reasoningEffort: "max", "tools.webSearch": "none" }),
		).toEqual({
			model: "haiku",
			reasoningEffort: "max",
			"tools.webSearch": "none",
			signIn: "apiKey",
		});
		expect(claudeSettings({ signIn: "claudePlan" }).signIn).toBe("claudePlan");
		expect(() => claudeSettings({ signIn: "bedrock" })).toThrow(/signIn/);
		expect(() => claudeSettings({ model: "gpt" })).toThrow(InvalidSettings);
		expect(() => claudeSettings({ reasoningEffort: 3 })).toThrow(/reasoningEffort/);
	});

	it("🔴 take the machine's plan option over the agent's sign-in, and nothing else from its options", () => {
		const plan = { [PLUGIN_OPTIONS_ENV]: `other,${CLAUDE_PLAN_OPTION}` };
		expect(withMachineOptions(DEFAULT_SETTINGS, plan)).toEqual({
			...DEFAULT_SETTINGS,
			signIn: "claudePlan",
		});
		expect(withMachineOptions(DEFAULT_SETTINGS, {})).toBe(DEFAULT_SETTINGS);
		expect(withMachineOptions(DEFAULT_SETTINGS, undefined)).toBe(DEFAULT_SETTINGS);
		expect(withMachineOptions(DEFAULT_SETTINGS, { [PLUGIN_OPTIONS_ENV]: "claude-plans" })).toBe(
			DEFAULT_SETTINGS,
		);
		expect(machineAsksPlan({ [PLUGIN_OPTIONS_ENV]: CLAUDE_PLAN_OPTION })).toBe(true);
	});

	it("withhold Uffici's web search only when it is off, and say so in the hint", () => {
		expect(withheldFor(DEFAULT_SETTINGS)).toEqual([]);
		const off = { ...DEFAULT_SETTINGS, "tools.webSearch": "none" as const };
		expect(withheldFor(off)).toEqual(["web_search"]);
		expect(buildLimitsHint(off)).toContain("You cannot search the web.");
		expect(buildLimitsHint(DEFAULT_SETTINGS)).toContain("only with Uffici's tools");
		for (const s of [off, DEFAULT_SETTINGS]) {
			expect(buildLimitsHint(s).length).toBeLessThanOrEqual(300);
			expect(buildLimitsHint(s)).not.toMatch(/claude|anthropic/i);
		}
	});

	it("🔴 write a file that confines: sandbox on with no way out, no network, the guard on every file tool", () => {
		const file = buildSettingsFile(DEFAULT_SETTINGS, {
			system: "darwin",
			claudeHome: "/h o/claude",
			fileGuard: "guard",
		}) as Record<string, Record<string, unknown>>;
		expect(file.sandbox).toMatchObject({
			enabled: true,
			failIfUnavailable: true,
			allowUnsandboxedCommands: false,
			network: {
				allowedDomains: [],
				strictAllowlist: true,
				allowLocalBinding: false,
				allowAllUnixSockets: false,
				allowUnixSockets: [],
			},
		});
		expect(file.permissions).toMatchObject({
			defaultMode: "default",
			disableBypassPermissionsMode: "disable",
		});
		expect(file.disableClaudeAiConnectors).toBe(true);
		// A compound command runs without asking, inside the same sandbox.
		expect((file.permissions as { allow: string[] }).allow).toContain("Bash");
		expect(JSON.stringify(file.hooks)).toContain('"command":"guard"');
		expect(file.apiKeyHelper).toBe("cat '/h o/claude/api-key'");
		const plan = buildSettingsFile(
			{ ...DEFAULT_SETTINGS, signIn: "claudePlan" },
			{ system: "linux", claudeHome: "/c", fileGuard: "g" },
		);
		expect(plan).not.toHaveProperty("apiKeyHelper");
		// The plan sign-in is the case the switch exists for.
		expect(plan.disableClaudeAiConnectors).toBe(true);
		expect(fileGuardCommand("/p's", "/n")).toBe("'/n' '/p'\\''s/file-guard.js'");
	});
});

describe("the adapter's environment", () => {
	it("is built from nothing: the program's homes, no telemetry, bounded retries", () => {
		const env = adapterEnv(
			{ PATH: "/bin", LANG: "", ANTHROPIC_API_KEY: "never", HOME: "/root" } as never,
			{ claudeHome: "/c", osHome: "/o", program: "/p", devModelOrigin: "http://127.0.0.1:1" },
		);
		expect(env.PATH).toBe("/bin");
		expect(env.LANG).toBeUndefined();
		expect(env.ANTHROPIC_API_KEY).toBeUndefined();
		expect(env).toMatchObject({
			HOME: "/o",
			CLAUDE_CONFIG_DIR: "/c",
			CLAUDE_CODE_EXECUTABLE: "/p",
			CLAUDE_CODE_MAX_RETRIES: String(MAX_RETRIES),
			ENABLE_CLAUDEAI_MCP_SERVERS: "false",
			ANTHROPIC_BASE_URL: "http://127.0.0.1:1",
		});
		expect(
			adapterEnv({}, { claudeHome: "/c", osHome: "/o", program: "/p" }).ANTHROPIC_BASE_URL,
		).toBeUndefined();
	});

	it("holds exactly the names it declares, and no other", () => {
		const env = adapterEnv({ PATH: "/bin", USER: "u", LANG: "C" } as never, {
			claudeHome: "/c",
			osHome: "/o",
			program: "/p",
			devModelOrigin: "http://127.0.0.1:1",
		});
		expect(Object.keys(env).sort()).toEqual([...ADAPTER_ENV_NAMES].sort());
	});
});

describe("a failed turn", () => {
	it.each([
		[{ error: { code: -32000 } }, "not_signed_in"],
		[{ error: { code: -32603, data: { errorKind: "rate_limit" } } }, "quota"],
		[{ error: { code: -32603, data: { errorKind: "billing_error" } } }, "quota"],
		[{ error: { code: -32603, data: { errorKind: "account_on_hold" } } }, "quota"],
		[{ error: { code: -32003, data: { errorKind: "rate_limit" } } }, "quota"],
		[{ error: { code: -32603, data: { errorKind: "overloaded" } } }, "model_error"],
		[{ error: { code: -32603, data: { errorKind: "something_new" } } }, "other"],
		[{ error: { code: -32603 } }, "other"],
		[{ error: "text" }, "other"],
		[{ stopReason: "end_turn" }, null],
		[{ stopReason: "max_tokens" }, "model_error"],
	])("%j is %s", (turn, kind) => {
		expect(classifyFailure(turn as never)).toBe(kind);
	});
});

describe("the session's mode", () => {
	it("is confirmed only at the fixed mode, in both places the adapter reports it", () => {
		expect(modeConfirmed({ modes: { currentModeId: "default" } } as never)).toBe(true);
		expect(
			modeConfirmed({
				modes: { currentModeId: "default" },
				configOptions: [{ id: "mode", currentValue: "default" }],
			} as never),
		).toBe(true);
		expect(
			modeConfirmed({
				modes: { currentModeId: "default" },
				configOptions: [{ id: "mode", currentValue: "auto" }],
			} as never),
		).toBe(false);
		expect(modeConfirmed({ modes: { currentModeId: "auto" } } as never)).toBe(false);
		expect(modeConfirmed({ modes: null, configOptions: "x" } as never)).toBe(false);
	});
});

describe("the activity a session reports", () => {
	it("maps the adapter's kinds, keeps a call's kind to its end, and skips Uffici's own tools", () => {
		const read = createActivityReader();
		expect(read({ sessionUpdate: "tool_call", toolCallId: "1", kind: "execute" })).toEqual({
			kind: "command",
			outcome: null,
		});
		expect(
			read({ sessionUpdate: "tool_call_update", toolCallId: "1", status: "completed" }),
		).toEqual({
			kind: "command",
			outcome: "ok",
		});
		expect(read({ sessionUpdate: "tool_call", toolCallId: "2", kind: "brand_new" })).toEqual({
			kind: "other",
			outcome: null,
		});
		expect(read({ sessionUpdate: "tool_call_update", status: "failed" })).toEqual({
			kind: "other",
			outcome: "failed",
		});
		const name = `${UFFICI_TOOL_PREFIX}uffici_recall`;
		expect(
			read({
				sessionUpdate: "tool_call",
				toolCallId: "3",
				_meta: { claudeCode: { toolName: name } },
			}),
		).toBeNull();
		expect(
			read({ sessionUpdate: "tool_call_update", toolCallId: "3", status: "completed" }),
		).toBeNull();
		expect(read({ sessionUpdate: "tool_call", toolCallId: "4", name })).toBeNull();
		expect(read({ sessionUpdate: "agent_message_chunk" })).toBeNull();
		expect(read("nonsense")).toBeNull();
	});
});

describe("aligning a session's options", () => {
	function session(
		configOptions: unknown[],
		answers: (unknown | undefined)[] = [],
	): HarnessSession & {
		sent: unknown[];
	} {
		const sent: unknown[] = [];
		return {
			sessionId: "s",
			modeState: { configOptions },
			sent,
			send: async (_method: string, params: unknown) => {
				sent.push(params);
				return answers.shift();
			},
		} as never;
	}
	const offered = [
		{ id: "model", currentValue: "default", options: [{ value: "opus" }, "haiku", { nope: 1 }, 3] },
		{ id: "effort", currentValue: "default", options: [{ value: "medium" }, { value: "max" }] },
		{ id: "ultracode", currentValue: "on" },
	];

	it("sets the model, then its effort, then the long-run switch off", async () => {
		const s = session(offered, [
			{ configOptions: [{ id: "model", currentValue: "opus" }, ...offered.slice(1)] },
			{ configOptions: [{ id: "effort", currentValue: "medium" }, offered[2]] },
		]);
		const got = await alignSessionOptions(s, DEFAULT_SETTINGS);
		expect(s.sent).toEqual([
			{ configId: "model", value: "opus" },
			{ configId: "effort", value: "medium" },
			{ configId: "ultracode", value: "off" },
		]);
		expect(got).toEqual({
			model: { state: "in_force", value: "opus" },
			reasoningEffort: { state: "in_force", value: "medium" },
		});
	});

	it("refuses a value not offered, and one that did not take", async () => {
		const s = session(offered, [{ configOptions: [{ id: "model", currentValue: "sonnet" }] }]);
		const got = await alignSessionOptions(s, { ...DEFAULT_SETTINGS, reasoningEffort: "low" });
		expect(got.model).toEqual({ state: "refused", reason: "no_effect", value: "sonnet" });
		expect(got.reasoningEffort).toMatchObject({ state: "refused", reason: "not_offered" });
		const none = await alignSessionOptions(session([]), DEFAULT_SETTINGS);
		expect(none.model).toMatchObject({ state: "refused", reason: "not_offered" });
	});

	it("reports the settings in force, the alignment's answer where there is one", () => {
		expect(claudeSettingsInForce(DEFAULT_SETTINGS, undefined).keys).toMatchObject({
			model: { state: "in_force", value: "opus" },
			"tools.webSearch": { state: "in_force", value: "uffici" },
		});
		const refused = { state: "refused", reason: "not_offered", value: "x" } as const;
		expect(
			claudeSettingsInForce(DEFAULT_SETTINGS, { model: refused, reasoningEffort: refused }).keys
				.model,
		).toEqual(refused);
	});
});

describe("the program", () => {
	it("is one per supported system, refused elsewhere", () => {
		expect(programPackage("linux", "x64")).toBe("@anthropic-ai/claude-agent-sdk-linux-x64");
		expect(() => programPackage("win32", "x64")).toThrow(ProgramUnavailable);
	});

	it("is missing without a recorded hash or on another system, changed when its bytes differ", async () => {
		rig = await makeRig();
		expect(await programState(rig.pluginDir)).toBe("ok");
		expect(await programState(rig.pluginDir, "win32", "x64")).toBe("missing");
		writeFileSync(join(rig.pluginDir, PROGRAM_HASH_FILE), "0000\n");
		expect(await programState(rig.pluginDir)).toBe("changed");
		rmSync(join(rig.pluginDir, PROGRAM_HASH_FILE));
		expect(await programState(rig.pluginDir)).toBe("missing");
	});

	it("reads the locked versions and refuses a manifest that pins neither", async () => {
		rig = await makeRig();
		expect(lockedVersions(rig.pluginDir).adapter).toMatch(/^\d+\.\d+\.\d+$/);
		expect(installedVersion(rig.pluginDir, "nothing-here")).toBeNull();
		writeFileSync(join(rig.pluginDir, "package.json"), "{}");
		expect(() => lockedVersions(rig?.pluginDir as string)).toThrow(ProgramUnavailable);
	});
});

describe("the instance home", () => {
	const options = (r: Rig, extra: Record<string, unknown> = {}) => ({
		pluginDir: r.pluginDir,
		node: process.execPath,
		policyRoot: join(r.root, "no-policy"),
		...extra,
	});

	it("runs only on Linux and macOS", () => {
		expect(instanceSystem("linux")).toBe("linux");
		expect(() => instanceSystem("win32")).toThrow(InstanceNotReady);
	});

	it("honours the development seam only for a loopback origin in a development folder", async () => {
		rig = await makeRig();
		expect(devModelSeam({}, rig.pluginDir)).toEqual({ kind: "none" });
		expect(devModelSeam({ [DEV_MODEL_VARIABLE]: "http://127.0.0.1:8080" }, rig.pluginDir)).toEqual({
			kind: "honoured",
			origin: "http://127.0.0.1:8080",
		});
		for (const value of ["https://example.com", "http://127.0.0.1:99999", "http://10.0.0.1:80"]) {
			expect(devModelSeam({ [DEV_MODEL_VARIABLE]: value }, rig.pluginDir)).toEqual({
				kind: "refused",
			});
		}
		writeFileSync(join(rig.pluginDir, "uffici-plugin.json"), JSON.stringify({ version: "1.2.3" }));
		expect(devModelSeam({ [DEV_MODEL_VARIABLE]: "http://localhost:1" }, rig.pluginDir)).toEqual({
			kind: "refused",
		});
	});

	it("finds the drift a start repairs, and throws for what no start repairs", async () => {
		rig = await makeRig();
		layoutHome(rig.instance, options(rig));
		expect(await detectDrift(rig.instance, options(rig))).toEqual([]);
		writeFileSync(homePaths(rig.instance).settingsFile, "{}");
		expect(await detectDrift(rig.instance, options(rig))).toEqual(["settings_hash"]);
		expect(
			await detectDrift(
				rig.instance,
				options(rig, { env: { [DEV_MODEL_VARIABLE]: "http://127.0.0.1:9" } }),
			),
		).toEqual(["dev_model_seam", "settings_hash"]);
		await expect(
			detectDrift(rig.instance, options(rig, { env: { [DEV_MODEL_VARIABLE]: "https://x.y" } })),
		).rejects.toMatchObject({ reason: "drift", detail: "dev_model_seam" });
		const policyRoot = join(rig.root, "policy");
		mkdirSync(join(policyRoot, POLICY_DIRS.linux as string), { recursive: true });
		writeFileSync(join(policyRoot, POLICY_DIRS.linux as string, "p"), "");
		await expect(
			detectDrift(rig.instance, options(rig, { policyRoot, system: "linux" })),
		).rejects.toMatchObject({
			reason: "machine_policy",
		});
		const entry = join(rig.pluginDir, "node_modules", "@agentclientprotocol", "claude-agent-acp");
		const moved = `${entry}.away`;
		renameSync(entry, moved);
		await expect(detectDrift(rig.instance, options(rig))).rejects.toMatchObject({
			detail: "program_changed",
		});
		renameSync(moved, entry);
		writeFileSync(join(rig.pluginDir, PROGRAM_HASH_FILE), "0\n");
		await expect(detectDrift(rig.instance, options(rig))).rejects.toMatchObject({
			detail: "program_changed",
		});
	});

	it("refuses a start for a block it cannot take, and writes the settings whole otherwise", async () => {
		rig = await makeRig();
		layoutHome(rig.instance, options(rig));
		await expect(start(rig.instance, {}, { model: "gpt" }, options(rig))).rejects.toMatchObject({
			reason: "drift",
		});
		const paths = homePaths(rig.instance);
		writeFileSync(join(paths.claudeHome, "projects"), "old session");
		writeFileSync(paths.apiKeyFile, "k\n");
		const command = await start(rig.instance, { PATH: "/bin" }, { model: "haiku" }, options(rig));
		expect(command.command).toBe(process.execPath);
		expect(JSON.parse(readFileSync(paths.settingsFile, "utf8")).hooks).toBeDefined();
		expect(readFileSync(paths.apiKeyFile, "utf8")).toBe("k\n");
		expect(await detectDrift(rig.instance, options(rig))).toEqual([]);
	});

	it("keeps every held session's transcript across a start, and nothing else in its store", async () => {
		rig = await makeRig();
		layoutHome(rig.instance, options(rig));
		const paths = homePaths(rig.instance);
		const project = join(paths.claudeHome, SESSION_STORE_DIR, "-conversation-a");
		mkdirSync(join(project, "memory"), { recursive: true });
		writeFileSync(join(project, "s1.jsonl"), "{}\n");
		writeFileSync(join(project, "notes.md"), "x");
		writeFileSync(join(paths.claudeHome, SESSION_STORE_DIR, "stray.json"), "x");
		writeFileSync(join(paths.claudeHome, "CLAUDE.md"), "x");
		await start(rig.instance, { PATH: "/bin" }, {}, options(rig));
		expect(readFileSync(join(project, "s1.jsonl"), "utf8")).toBe("{}\n");
		expect(existsSync(join(project, "memory"))).toBe(false);
		expect(existsSync(join(project, "notes.md"))).toBe(false);
		expect(existsSync(join(paths.claudeHome, SESSION_STORE_DIR, "stray.json"))).toBe(false);
		expect(existsSync(join(paths.claudeHome, "CLAUDE.md"))).toBe(false);
		// A removed session takes the whole store with it.
		clearProgramState(rig.instance);
		expect(existsSync(join(paths.claudeHome, SESSION_STORE_DIR))).toBe(false);
	});

	it("clears the program's state but the settings and the key, and signs out whole", async () => {
		rig = await makeRig();
		layoutHome(rig.instance, options(rig));
		const paths = homePaths(rig.instance);
		writeFileSync(join(paths.claudeHome, "history.jsonl"), "x");
		mkdirSync(join(paths.claudeHome, "projects"));
		writeFileSync(join(paths.osHome, ".bashrc"), "x");
		writeFileSync(paths.apiKeyFile, "");
		expect(hasKeyFile(rig.instance)).toBe(false);
		writeFileSync(paths.apiKeyFile, "k\n");
		expect(hasKeyFile(rig.instance)).toBe(true);
		expect(clearProgramState(rig.instance)).toBe(3);
		expect(hasKeyFile(rig.instance)).toBe(true);
		clearInstance(rig.instance);
		expect(hasKeyFile(rig.instance)).toBe(false);
	});

	it("🔴 keeps the plan's login across a start only while the plan is the sign-in, and signs it out", async () => {
		rig = await makeRig();
		const paths = homePaths(rig.instance);
		layoutHome(rig.instance, options(rig));
		expect(signInMethodOf(rig.instance)).toBe("apiKey");
		for (const name of PLAN_LOGIN_NAMES) writeFileSync(join(paths.claudeHome, name), "{}");
		await start(rig.instance, {}, { signIn: "claudePlan" }, options(rig));
		expect(signInMethodOf(rig.instance)).toBe("claudePlan");
		for (const name of PLAN_LOGIN_NAMES)
			expect(existsSync(join(paths.claudeHome, name))).toBe(true);
		writeFileSync(paths.planSignedIn, "");
		expect(hasPlanLogin(rig.instance)).toBe(true);
		const logouts: string[] = [];
		const logout = async (instance: { home: string }) => {
			logouts.push(instance.home);
			return 0;
		};
		await start(rig.instance, {}, {}, options(rig, { logout }));
		for (const name of PLAN_LOGIN_NAMES)
			expect(existsSync(join(paths.claudeHome, name))).toBe(false);
		// Moving back to the key signs the plan out through the program, once.
		expect(logouts).toEqual([rig.instance.home]);
		await start(rig.instance, {}, {}, options(rig, { logout }));
		expect(logouts).toHaveLength(1);
		expect(planSignOutFailed(rig.instance)).toBe(false);
		// The marker goes, so doctor and state agree.
		expect(hasPlanLogin(rig.instance)).toBe(false);
		expect(signInMethodOf(rig.instance)).toBe("apiKey");
		writeFileSync(paths.planSignedIn, "");
		await start(rig.instance, {}, { signIn: "claudePlan" }, options(rig));
		expect(hasPlanLogin(rig.instance)).toBe(true);
		clearInstance(rig.instance);
		expect(hasPlanLogin(rig.instance)).toBe(false);
		writeFileSync(paths.signInMethod, "nonsense\n");
		expect(signInMethodOf(rig.instance)).toBe("apiKey");
		rmSync(paths.signInMethod);
		expect(signInMethodOf(rig.instance)).toBe("apiKey");
	});

	it("🔴 puts the plan's sign-in in force on a machine set up with the plan option", async () => {
		rig = await makeRig();
		layoutHome(rig.instance, options(rig));
		await start(
			rig.instance,
			{},
			{ signIn: "apiKey" },
			options(rig, { env: { [PLUGIN_OPTIONS_ENV]: CLAUDE_PLAN_OPTION } }),
		);
		expect(signInMethodOf(rig.instance)).toBe("claudePlan");
		expect(planByMachine(rig.instance)).toBe(true);
		await start(
			rig.instance,
			{},
			{ signIn: "claudePlan" },
			options(rig, { env: { [PLUGIN_OPTIONS_ENV]: CLAUDE_PLAN_OPTION } }),
		);
		expect(planByMachine(rig.instance)).toBe(false);
		await start(rig.instance, {}, { signIn: "apiKey" }, options(rig, { env: {} }));
		expect(signInMethodOf(rig.instance)).toBe("apiKey");
		expect(planByMachine(rig.instance)).toBe(false);
	});

	it("🔴 records a plan sign-out that failed, and clears the record on the next good one", async () => {
		rig = await makeRig();
		layoutHome(rig.instance, options(rig));
		for (const status of [1, null] as const) {
			await start(rig.instance, {}, { signIn: "claudePlan" }, options(rig));
			writeFileSync(homePaths(rig.instance).planSignedIn, "");
			await start(rig.instance, {}, {}, options(rig, { logout: async () => status }));
			expect(planSignOutFailed(rig.instance)).toBe(true);
			expect(hasPlanLogin(rig.instance)).toBe(false);
		}
		await start(rig.instance, {}, { signIn: "claudePlan" }, options(rig));
		writeFileSync(homePaths(rig.instance).planSignedIn, "");
		await start(rig.instance, {}, {}, options(rig, { logout: async () => 0 }));
		expect(planSignOutFailed(rig.instance)).toBe(false);
	});

	it("🔴 records a failed plan sign-out on an organization change too", async () => {
		rig = await makeRig();
		layoutHome(rig.instance, options(rig));
		await start(rig.instance, {}, { signIn: "claudePlan" }, options(rig));
		writeFileSync(homePaths(rig.instance).planSignedIn, "");
		const calls: string[] = [];
		await signOutAndClear(
			rig.instance,
			options(rig, {
				logout: async () => {
					calls.push("logout");
					return 1;
				},
			}),
		);
		expect(calls).toEqual(["logout"]);
		expect(planSignOutFailed(rig.instance)).toBe(true);
		expect(hasPlanLogin(rig.instance)).toBe(false);
		// The restart's start under the key that follows signs nothing out again, so the record
		// survives a logout that would now exit 0 with nothing left.
		const again = options(rig, {
			logout: async () => {
				calls.push("again");
				return 0;
			},
		});
		await start(rig.instance, {}, {}, again);
		expect(calls).toEqual(["logout"]);
		expect(planSignOutFailed(rig.instance)).toBe(true);
		await signOutAndClear(rig.instance, again);
		expect(calls).toEqual(["logout"]);
	});

	it("signs the program out through its own command, and answers nothing for a system without one", async () => {
		rig = await makeRig();
		layoutHome(rig.instance, options(rig));
		expect(
			await programLogout(rig.instance, { ...options(rig), env: { PATH: "/usr/bin:/bin" } }),
		).toBe(0);
		expect(await programLogout(rig.instance, { ...options(rig), system: "win32" })).toBeNull();
		expect(
			await programLogout(rig.instance, { ...options(rig), env: { PATH: "/usr/bin:/bin" } }, 1),
		).toBeNull();
	});

	it("reads a release's version, none for a development build or a bad one", async () => {
		rig = await makeRig();
		const write = (body: string) =>
			writeFileSync(join(rig?.pluginDir as string, "uffici-plugin.json"), body);
		expect(releasedPluginVersion(rig.pluginDir)).toBeUndefined();
		write(JSON.stringify({ version: "0.28.0" }));
		expect(releasedPluginVersion(rig.pluginDir)).toBe("0.28.0");
		write(JSON.stringify({ version: "x".repeat(200) }));
		expect(releasedPluginVersion(rig.pluginDir)).toBeUndefined();
		write(JSON.stringify({ version: 3 }));
		expect(releasedPluginVersion(rig.pluginDir)).toBeUndefined();
		write("not json");
		expect(releasedPluginVersion(rig.pluginDir)).toBeUndefined();
	});
});
