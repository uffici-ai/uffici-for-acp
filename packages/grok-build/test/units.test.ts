/** The package's pure parts, each by itself. */

import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { HarnessSession } from "@uffici-for-acp/core";
import { afterEach, describe, expect, it } from "vitest";

import { createActivityReader, UFFICI_TOOL_PREFIX } from "../src/activity.ts";
import {
	AGENT_PROFILE,
	buildConfigToml,
	buildRequirementsToml,
	buildSandboxToml,
	DEFAULT_SETTINGS,
	effectiveEffort,
	effortOffered,
	grokSettings,
	InvalidSettings,
	MAX_MODEL_RETRIES,
	programFiles,
	SANDBOX_PROFILE,
	SESSION_TOOLS,
	withheldFor,
} from "../src/config.ts";
import {
	HOMES_DIR,
	homeName,
	homePath,
	prepareHome,
	TEMPLATE_DIR,
	TEMPLATE_FILES,
} from "../src/conversation-home.ts";
import { DEV_MODEL_VARIABLE, PROGRAM_ENV_NAMES, programEnv } from "../src/env.ts";
import { classifyFailure } from "../src/failures.ts";
import { MAX_FOLDER_DEPTH, prepareFolder, RESERVED_FOLDER_NAMES } from "../src/folder.ts";
import { buildLimitsHint } from "../src/hint.ts";
import { FIXED_MODE, modeConfirmed } from "../src/mode.ts";
import { MACHINE_POLICY_SENTENCE, machinePolicy, POLICY_DIRS } from "../src/policy.ts";
import {
	hashFile,
	PROGRAM_DIR,
	PROGRAM_FILE,
	PROGRAM_HASH_FILE,
	PROGRAM_PIN_FILE,
	ProgramUnavailable,
	pinnedSystem,
	pinnedVersion,
	pluginDirectory,
	programPath,
	programState,
	readPin,
	recordedProgramHash,
} from "../src/program.ts";
import { mapQuestion } from "../src/questions.ts";
import { answerUnexpectedRequest, classifyPermissionRequest } from "../src/requests.ts";
import { sweepStaleThrowaways, THROWAWAY_PREFIX } from "../src/sandbox-check.ts";
import { sessionOptions, TOOL_SEAM } from "../src/session-options.ts";
import {
	alignSessionOptions,
	grokSettingsInForce,
	MODEL_OPTION_ID,
	SETTINGS_DECLARATION,
} from "../src/settings.ts";
import { parseOsRelease, SUPPORTED_SYSTEMS, supportedSystem } from "../src/systems.ts";

const made: string[] = [];
function scratch(): string {
	const dir = mkdtempSync(join(tmpdir(), "grok-units-"));
	made.push(dir);
	return dir;
}
afterEach(() => {
	for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("the settings", () => {
	it("reads a block: a missing key is its default, an unknown value is refused by key", () => {
		expect(grokSettings({})).toEqual(DEFAULT_SETTINGS);
		expect(grokSettings({ model: "grok-4.5", "tools.webSearch": "none" })).toEqual({
			...DEFAULT_SETTINGS,
			model: "grok-4.5",
			"tools.webSearch": "none",
		});
		expect(() => grokSettings({ model: "other" })).toThrow(InvalidSettings);
		expect(() => grokSettings({ reasoningEffort: 3 })).toThrow(/reasoningEffort/);
		expect(() => grokSettings({ "tools.webSearch": "web" })).not.toThrow(/web"/);
	});

	it("runs an effort the model does not take at the default", () => {
		const low45 = grokSettings({ model: "grok-4.5", reasoningEffort: "xhigh" });
		expect(effortOffered(low45)).toBe(false);
		expect(effectiveEffort(low45)).toBe(DEFAULT_SETTINGS.reasoningEffort);
		expect(effectiveEffort(grokSettings({ reasoningEffort: "low" }))).toBe("low");
	});

	it("withholds web search only when switched off", () => {
		expect(withheldFor(DEFAULT_SETTINGS)).toEqual([]);
		expect(withheldFor(grokSettings({ "tools.webSearch": "none" }))).toEqual(["web_search"]);
	});

	it("builds the three files: the same pinned switches, the profile denying the key", () => {
		const config = buildConfigToml(DEFAULT_SETTINGS);
		expect(config).toBe(buildRequirementsToml(DEFAULT_SETTINGS));
		expect(config).toContain(`max_retries = ${MAX_MODEL_RETRIES}`);
		expect(config).toContain(`profile = "${SANDBOX_PROFILE}"`);
		expect(config).toContain("disable_web_search = true");
		expect(config).toContain('default = "grok-4.6"');
		const sandbox = buildSandboxToml({
			keyFile: '/home/a "b"/api-key',
			planDir: "/home/p/grok-plan",
		});
		expect(sandbox).toContain(
			'deny = ["/home/a \\"b\\"/api-key", "/home/p/grok-plan", "/tmp", "/var/tmp"]',
		);
		expect(sandbox).toContain("restrict_network = true");
		expect(
			Object.keys(programFiles(DEFAULT_SETTINGS, { keyFile: "/k", planDir: "/p" })).sort(),
		).toEqual([...TEMPLATE_FILES].sort());
	});

	it("gives the session's agent the shell and file tools alone", () => {
		expect(AGENT_PROFILE.tools).toEqual([...SESSION_TOOLS]);
		expect(AGENT_PROFILE.agentsMd).toBe(false);
		expect(AGENT_PROFILE.discoverSkills).toBe(false);
	});

	it("declares the manifest's settings", () => {
		expect(SETTINGS_DECLARATION.map((setting) => setting.key).sort()).toEqual(
			["model", "reasoningEffort", "signIn", "tools.webSearch"].sort(),
		);
	});
});

describe("the limits hint", () => {
	it("stays under 300 characters and names the search the settings allow", () => {
		const on = buildLimitsHint(DEFAULT_SETTINGS);
		const off = buildLimitsHint(grokSettings({ "tools.webSearch": "none" }));
		expect(on.length).toBeLessThanOrEqual(300);
		expect(off.length).toBeLessThanOrEqual(300);
		expect(on).toContain("only with Uffici's tools");
		expect(off).toContain("cannot search the web");
	});
});

describe("the session's model", () => {
	function session(configOptions: unknown, answers: unknown[] = []) {
		const sent: unknown[] = [];
		return {
			sent,
			session: {
				sessionId: "s",
				modeState: { configOptions },
				send: async (_method: string, params: unknown) => {
					sent.push(params);
					return answers.shift();
				},
			} as unknown as HarnessSession,
		};
	}
	const offered = [
		{
			id: MODEL_OPTION_ID,
			currentValue: "grok-4.5",
			options: [{ value: "grok-4.6" }, "grok-4.5", { nope: 1 }, 3],
		},
	];

	it("sets the model when the session offers it, and reads it back", async () => {
		const s = session(offered, [
			{ configOptions: [{ id: MODEL_OPTION_ID, currentValue: "grok-4.6" }] },
		]);
		expect(await alignSessionOptions(s.session, DEFAULT_SETTINGS)).toEqual({
			model: { state: "in_force", value: "grok-4.6" },
		});
		expect(s.sent).toEqual([{ configId: MODEL_OPTION_ID, value: "grok-4.6" }]);
	});

	it("sends nothing when the model is already in force", async () => {
		const s = session([{ id: MODEL_OPTION_ID, currentValue: "grok-4.6" }]);
		expect((await alignSessionOptions(s.session, DEFAULT_SETTINGS)).model.state).toBe("in_force");
		expect(s.sent).toEqual([]);
	});

	it("refuses a model not offered, and one that did not take", async () => {
		expect((await alignSessionOptions(session("none").session, DEFAULT_SETTINGS)).model).toEqual({
			state: "refused",
			reason: "not_offered",
			value: "grok-4.6",
		});
		const narrow = session([{ id: MODEL_OPTION_ID, options: ["grok-4.5"] }]);
		expect((await alignSessionOptions(narrow.session, DEFAULT_SETTINGS)).model.state).toBe(
			"refused",
		);
		const stuck = session(offered, [null]);
		expect((await alignSessionOptions(stuck.session, DEFAULT_SETTINGS)).model).toEqual({
			state: "refused",
			reason: "no_effect",
			value: "grok-4.5",
		});
		const empty = session(offered, [{ configOptions: [] }]);
		expect((await alignSessionOptions(empty.session, DEFAULT_SETTINGS)).model.state).toBe(
			"refused",
		);
	});

	it("reports the settings in force, the effort refused where the model takes none", () => {
		const refused = { state: "refused", reason: "not_offered", value: "x" } as const;
		expect(grokSettingsInForce(DEFAULT_SETTINGS, undefined).keys).toMatchObject({
			model: { state: "in_force", value: "grok-4.6" },
			reasoningEffort: { state: "in_force", value: "high" },
			"tools.webSearch": { state: "in_force", value: "uffici" },
		});
		expect(grokSettingsInForce(DEFAULT_SETTINGS, { model: refused }).keys.model).toEqual(refused);
		expect(
			grokSettingsInForce(grokSettings({ model: "grok-4.5", reasoningEffort: "xhigh" }), undefined)
				.keys.reasoningEffort,
		).toMatchObject({ state: "refused", reason: "not_offered" });
	});
});

describe("a failed turn", () => {
	it.each([
		[{ error: { code: -32000 } }, "not_signed_in"],
		[{ error: { code: -32003 } }, "quota"],
		[{ error: { code: -32603, data: { http_status: 401 } } }, "not_signed_in"],
		[{ error: { code: -32603, data: { http_status: 403 } } }, "not_signed_in"],
		[{ error: { code: -32603, data: { http_status: 500 } } }, "model_error"],
		[{ error: { code: -32603, data: { http_status: 404 } } }, "model_error"],
		[{ error: { code: -32603, data: {} } }, "other"],
		[{ error: { code: -32603, data: "reqwest error stream: Transport error" } }, "model_error"],
		[{ error: { code: -32603, data: "a panic" } }, "other"],
		[{ error: { code: -32603 } }, "other"],
		[{ error: "text" }, "other"],
		[{ stopReason: "end_turn" }, null],
		[{ stopReason: "max_tokens" }, "model_error"],
	])("%j is %s", (turn, kind) => {
		expect(classifyFailure(turn as never)).toBe(kind);
	});
});

describe("the program's activity", () => {
	const tool = (name: string, kind?: string) => ({
		"x.ai/tool": { name, ...(kind === undefined ? {} : { kind }) },
	});

	it("reads a command by the kind its first report names on `_meta`, and its exit", () => {
		const read = createActivityReader();
		expect(
			read({
				sessionUpdate: "tool_call",
				toolCallId: "c1",
				_meta: tool("run_terminal_command", "execute"),
			}),
		).toEqual({ kind: "command", outcome: null });
		expect(
			read({
				sessionUpdate: "tool_call_update",
				toolCallId: "c1",
				status: "completed",
				rawOutput: { exit_code: 0 },
			}),
		).toEqual({ kind: "command", outcome: "ok" });
		read({ sessionUpdate: "tool_call", toolCallId: "c2", kind: "execute" });
		expect(
			read({
				sessionUpdate: "tool_call_update",
				toolCallId: "c2",
				status: "completed",
				rawOutput: { exit_code: 1 },
			}),
		).toEqual({ kind: "command", outcome: "failed" });
		read({ sessionUpdate: "tool_call", toolCallId: "c3", kind: "edit" });
		expect(read({ sessionUpdate: "tool_call_update", toolCallId: "c3", status: "failed" })).toEqual(
			{ kind: "edit", outcome: "failed" },
		);
	});

	it("reads an unknown kind or call as other, and ignores everything else", () => {
		const read = createActivityReader();
		expect(read({ sessionUpdate: "tool_call", toolCallId: "x", kind: "think" })).toEqual({
			kind: "other",
			outcome: null,
		});
		expect(read({ sessionUpdate: "tool_call_update", status: "completed" })).toEqual({
			kind: "other",
			outcome: "ok",
		});
		expect(read({ sessionUpdate: "agent_message_chunk" })).toBeNull();
		expect(read("text")).toBeNull();
	});

	it("never counts a search or a call of Uffici's tools", () => {
		const read = createActivityReader();
		expect(
			read({ sessionUpdate: "tool_call", toolCallId: "s", _meta: tool("search_tool", "search") }),
		).toBeNull();
		expect(
			read({ sessionUpdate: "tool_call_update", toolCallId: "s", status: "completed" }),
		).toBeNull();
		expect(
			read({
				sessionUpdate: "tool_call",
				toolCallId: "u",
				_meta: tool("use_tool"),
				rawInput: { tool_name: `${UFFICI_TOOL_PREFIX}post` },
			}),
		).toBeNull();
		expect(
			read({ sessionUpdate: "tool_call_update", toolCallId: "u", status: "failed" }),
		).toBeNull();
		// Once done, the id is free again.
		expect(read({ sessionUpdate: "tool_call_update", toolCallId: "u", kind: "read" })).toEqual({
			kind: "read",
			outcome: null,
		});
		// A deferred call of another server's tool is the program's own activity.
		expect(
			read({
				sessionUpdate: "tool_call",
				toolCallId: "o",
				_meta: tool("use_tool", "other"),
				rawInput: { tool_name: "else__x" },
			}),
		).toEqual({ kind: "other", outcome: null });
		expect(read({ sessionUpdate: "tool_call", _meta: tool("use_tool"), rawInput: "nope" })).toEqual(
			{ kind: "other", outcome: null },
		);
	});
});

describe("a permission request", () => {
	const request = (kind: unknown, options: { kind: string; optionId: string }[] = []) =>
		({ toolCall: kind === undefined ? undefined : { kind }, options }) as never;

	it.each([
		["read", "read_outside"],
		["search", "read_outside"],
		["edit", "edit_outside"],
		["delete", "edit_outside"],
		["move", "edit_outside"],
		["fetch", "web"],
		["execute", "other"],
		[undefined, "other"],
	])("of kind %s is %s", (kind, classified) => {
		expect(classifyPermissionRequest(request(kind)).kind).toBe(classified);
	});

	it("is declined once, or ends the turn when no one-time refusal is offered", () => {
		expect(
			answerUnexpectedRequest(
				request("edit", [
					{ kind: "allow_always", optionId: "a" },
					{ kind: "reject_once", optionId: "r" },
				]),
			),
		).toEqual({ endTurn: false, declineOptionId: "r" });
		expect(
			answerUnexpectedRequest(request("edit", [{ kind: "allow_once", optionId: "a" }])),
		).toEqual({ endTurn: true });
	});

	it("never maps a form to a question", () => {
		expect(mapQuestion({} as never)).toBeUndefined();
	});
});

describe("the session's mode and options", () => {
	it("is confirmed only at always-approve", () => {
		expect(modeConfirmed({ modes: { currentModeId: FIXED_MODE } } as never)).toBe(true);
		expect(modeConfirmed({ modes: { currentModeId: "ask" } } as never)).toBe(false);
		expect(modeConfirmed({ modes: null } as never)).toBe(false);
	});

	it("opens on the conversation's folder through the ACP seam", () => {
		expect(sessionOptions({ conversationId: "c", folder: "/w/c" }, {} as never)).toEqual({
			toolSeam: TOOL_SEAM,
			cwd: "/w/c",
			_meta: { "uffici/homeKey": "/w/c" },
		});
	});
});

describe("the program's environment", () => {
	it("is built from nothing: three names passed when present, the home, the seam", () => {
		const env = programEnv(
			{
				PATH: "/bin",
				USER: "",
				LANG: "C",
				XAI_API_KEY: "never",
				[DEV_MODEL_VARIABLE]: "x",
			} as never,
			{ osHome: "/h" },
		);
		expect(env).toEqual({ PATH: "/bin", LANG: "C", HOME: "/h" });
		const seam = programEnv({} as never, { osHome: "/h", devModelOrigin: "http://127.0.0.1:1" });
		expect(seam.GROK_XAI_API_BASE_URL).toBe("http://127.0.0.1:1/v1");
		expect(seam.GROK_MODELS_BASE_URL).toBe("http://127.0.0.1:1/v1");
		for (const name of Object.keys(seam)) {
			expect(PROGRAM_ENV_NAMES as readonly string[]).toContain(name);
		}
	});
});

describe("machine policy", () => {
	it("is present as a folder with entries, a file, or anything unreadable", () => {
		const root = scratch();
		expect(machinePolicy(root)).toBe(false);
		mkdirSync(join(root, POLICY_DIRS[0] as string), { recursive: true });
		expect(machinePolicy(root)).toBe(false);
		writeFileSync(join(root, POLICY_DIRS[0] as string, "managed.toml"), "x");
		expect(machinePolicy(root)).toBe(true);
		const other = scratch();
		mkdirSync(join(other, "etc"), { recursive: true });
		writeFileSync(join(other, POLICY_DIRS[1] as string), "x");
		expect(machinePolicy(other)).toBe(true);
		expect(MACHINE_POLICY_SENTENCE).not.toMatch(/grok|xai/i);
	});
});

describe("the systems offered", () => {
	it("parses os-release and accepts only the listed systems", () => {
		expect(parseOsRelease('ID=ubuntu\nVERSION_ID="24.04"\n# x\nbad line\n')).toEqual({
			ID: "ubuntu",
			VERSION_ID: "24.04",
		});
		const ubuntu = 'ID=ubuntu\nVERSION_ID="24.04"';
		const base = { platform: "linux", arch: "x64", kernelRelease: "6.8.0" } as const;
		expect(supportedSystem({ ...base, osReleaseText: ubuntu })).toBe(true);
		expect(supportedSystem({ ...base, osReleaseText: "ID=debian\nVERSION_ID=13" })).toBe(true);
		expect(supportedSystem({ ...base, osReleaseText: "ID=fedora\nVERSION_ID=41" })).toBe(false);
		expect(supportedSystem({ ...base, osReleaseText: null })).toBe(false);
		expect(
			supportedSystem({ ...base, kernelRelease: "5.15-microsoft-standard", osReleaseText: ubuntu }),
		).toBe(false);
		expect(supportedSystem({ ...base, arch: "arm64", osReleaseText: ubuntu })).toBe(false);
		expect(supportedSystem({ platform: "darwin", arch: "arm64" })).toBe(false);
		expect(SUPPORTED_SYSTEMS.every((system) => system.verified === "by_hand")).toBe(true);
		expect(typeof supportedSystem()).toBe("boolean");
	});
});

describe("the working folder", () => {
	it("loses every reserved name at any depth, links unlinked and never followed", async () => {
		const root = scratch();
		const target = scratch();
		writeFileSync(join(target, "keep.txt"), "x");
		mkdirSync(join(root, ".grok", "hooks"), { recursive: true });
		mkdirSync(join(root, "sub", "deeper"), { recursive: true });
		writeFileSync(join(root, "sub", "AGENTS.md"), "x");
		writeFileSync(join(root, "sub", "deeper", ".MCP.json"), "x");
		symlinkSync(target, join(root, ".claude"));
		symlinkSync(target, join(root, "link"));
		writeFileSync(join(root, "notes.txt"), "keep");
		expect(await prepareFolder(root)).toEqual({ removed: 4 });
		expect(existsSync(join(root, "notes.txt"))).toBe(true);
		expect(existsSync(join(target, "keep.txt"))).toBe(true);
		expect(RESERVED_FOLDER_NAMES).toContain(".grok");
	});

	it("stops at its depth", async () => {
		const root = scratch();
		let dir = root;
		for (let depth = 0; depth <= MAX_FOLDER_DEPTH; depth += 1) dir = join(dir, "d");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "AGENTS.md"), "x");
		expect(await prepareFolder(root)).toEqual({ removed: 0 });
	});
});

describe("a conversation's program home", () => {
	it("is named by the folder's digest and takes the template's files fresh", () => {
		const instance = scratch();
		mkdirSync(join(instance, TEMPLATE_DIR));
		for (const name of TEMPLATE_FILES) writeFileSync(join(instance, TEMPLATE_DIR, name), name);
		expect(homeName("/w/a")).toMatch(/^[0-9a-f]{16}$/);
		expect(homeName("/w/a")).not.toBe(homeName("/w/b"));
		const home = homePath(instance, "/w/a");
		expect(home).toBe(join(instance, HOMES_DIR, homeName("/w/a")));
		mkdirSync(home, { recursive: true });
		writeFileSync(join(home, "config.toml"), "old");
		mkdirSync(join(home, "sandbox-blocked-1"));
		writeFileSync(join(home, "sandbox-bwrap-sentinel"), "x");
		writeFileSync(join(home, "sessions.db"), "kept");
		expect(prepareHome(instance, "/w/a")).toBe(home);
		expect(readFileSync(join(home, "config.toml"), "utf8")).toBe("config.toml");
		expect(existsSync(join(home, "sandbox-blocked-1"))).toBe(false);
		expect(existsSync(join(home, "sandbox-bwrap-sentinel"))).toBe(false);
		expect(existsSync(join(home, "sessions.db"))).toBe(true);
	});
});

describe("the sandbox check's throwaway folders", () => {
	it("are swept only once older than twice a check's limit", () => {
		const instance = scratch();
		const stale = join(instance, `${THROWAWAY_PREFIX}old`);
		const fresh = join(instance, `${THROWAWAY_PREFIX}new`);
		mkdirSync(join(stale, "grok-home"), { recursive: true });
		mkdirSync(fresh);
		mkdirSync(join(instance, "grok-homes"));
		const hourAgo = new Date(Date.now() - 3_600_000);
		utimesSync(stale, hourAgo, hourAgo);
		expect(sweepStaleThrowaways(instance)).toEqual([`${THROWAWAY_PREFIX}old`]);
		expect(existsSync(stale)).toBe(false);
		expect(existsSync(fresh)).toBe(true);
		expect(existsSync(join(instance, "grok-homes"))).toBe(true);
	});
});

describe("the pinned program", () => {
	function pluginDir(pin: unknown) {
		const dir = scratch();
		if (pin !== undefined) writeFileSync(join(dir, PROGRAM_PIN_FILE), JSON.stringify(pin));
		return dir;
	}

	it("reads its pin and its system's entry, refusing what names nothing", async () => {
		expect(() => readPin(pluginDir(undefined))).toThrow(ProgramUnavailable);
		expect(() => readPin(pluginDir({ version: 1 }))).toThrow(/names nothing/);
		const pin = {
			version: "1.0.0",
			sources: ["https://example.invalid"],
			systems: { "linux-x64": { archive: "a", archiveSha256: "b", sha256: "c" } },
		};
		const dir = pluginDir(pin);
		expect(pinnedVersion(dir)).toBe("1.0.0");
		expect(pinnedSystem(readPin(dir), "linux", "x64").sha256).toBe("c");
		expect(() => pinnedSystem(readPin(dir), "darwin", "arm64")).toThrow(/darwin-arm64/);
		expect(programPath(dir)).toBe(join(dir, PROGRAM_DIR, PROGRAM_FILE));
		expect(pluginDirectory("file:///a/b/c.js")).toBe("/a/b");
	});

	it("is ok only when the file, the recorded hash and the pin agree", async () => {
		const bytes = scratch();
		writeFileSync(join(bytes, "f"), "program");
		const sha = await hashFile(join(bytes, "f"));
		const pin = (sha256: string) => ({
			version: "1",
			sources: [],
			systems: { "linux-x64": { archive: "a", archiveSha256: "b", sha256 } },
		});
		const dir = pluginDir(pin(sha));
		expect(await programState(dir, "linux", "x64")).toBe("missing");
		expect(await programState(dir, "darwin", "arm64")).toBe("missing");
		mkdirSync(join(dir, PROGRAM_DIR));
		writeFileSync(programPath(dir), "program");
		expect(recordedProgramHash(dir)).toBeNull();
		expect(await programState(dir, "linux", "x64")).toBe("missing");
		writeFileSync(join(dir, PROGRAM_HASH_FILE), `${sha}\n`);
		expect(await programState(dir, "linux", "x64")).toBe("ok");
		writeFileSync(programPath(dir), "changed");
		expect(await programState(dir, "linux", "x64")).toBe("changed");
		writeFileSync(join(dir, PROGRAM_HASH_FILE), "other");
		expect(await programState(dir, "linux", "x64")).toBe("changed");
	});
});
