/**
 * The instance's smaller parts (#3261 requirements 12–16 and 19): the adapter's closed
 * environment, the session options, the mode compared, the folder kept plain, machine
 * policy and the Codex home's two closed name lists.
 */

import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { FIXED_MODE } from "../src/config.ts";
import { CONFIGURATION_NAMES, HOME_OWN_NAMES, homeEntryVerdict } from "../src/drift.ts";
import { ADAPTER_ENV_NAMES, adapterEnv } from "../src/env.ts";
import { MAX_FOLDER_DEPTH, prepareFolder, RESERVED_FOLDER_NAMES } from "../src/folder.ts";
import { modeConfirmed } from "../src/mode.ts";
import { machinePolicy } from "../src/policy.ts";
import { SESSION_OPTIONS, sessionOptions } from "../src/session-options.ts";

const temp = (): string => mkdtempSync(join(tmpdir(), "codex-parts-"));
const HOMES = { codexHome: "/i/codex-home", osHome: "/i/os-home" };

describe("the adapter's environment", () => {
	const hostile: Record<string, string> = {
		PATH: "/usr/bin",
		USER: "svc",
		LANG: "C.UTF-8",
		HOME: "/home/svc",
		UFFICI_WIRE_TOKEN: "t",
		UFFICI_INSTANCE_HOME: "/i",
		CODEX_PATH: "/evil/codex",
		CODEX_CONFIG: "x",
		CODEX_HOME: "/home/svc/.codex",
		APP_SERVER_LOGS: "/tmp/logs",
		OPENAI_API_KEY: "sk-test",
		CODEX_ACCESS_TOKEN: "t",
		DISABLE_MCP_CONFIG_FILTERING: "false",
		CODEX_ACP_PROMPT_SUGGESTIONS: "1",
		HTTPS_PROXY: "http://proxy",
		GITHUB_TOKEN: "ghp_x",
		INITIAL_AGENT_MODE: "agent",
	};

	it("holds exactly the eight names, whatever the plugin's own environment holds", () => {
		const env = adapterEnv(hostile, HOMES);
		expect(Object.keys(env).sort()).toEqual([...ADAPTER_ENV_NAMES].sort());
		expect(env).toEqual({
			PATH: "/usr/bin",
			USER: "svc",
			LANG: "C.UTF-8",
			CODEX_HOME: HOMES.codexHome,
			HOME: HOMES.osHome,
			INITIAL_AGENT_MODE: FIXED_MODE,
			NO_BROWSER: "1",
			DISABLE_MCP_CONFIG_FILTERING: "true",
		});
	});

	it("leaves out a pass-through name not handed over, and never leaves out the filter switch", () => {
		const env = adapterEnv({ PATH: "/usr/bin" }, HOMES);
		expect(Object.keys(env).sort()).toEqual(
			ADAPTER_ENV_NAMES.filter((name) => name !== "USER" && name !== "LANG").sort(),
		);
		expect(ADAPTER_ENV_NAMES).toContain("DISABLE_MCP_CONFIG_FILTERING");
	});
});

describe("the session options", () => {
	it("are the folder and the acp seam, and nothing else", () => {
		expect(sessionOptions({ conversationId: "c", folder: "/w/c" }, { denyRoots: ["/x"] })).toEqual({
			cwd: "/w/c",
			toolSeam: "acp",
		});
		expect(SESSION_OPTIONS).toEqual({ toolSeam: "acp" });
	});

	it("are byte for byte the same with and without the machine's deny roots (#3419 requirement 18)", () => {
		const place = { conversationId: "c", folder: "/w/c" };
		const without = JSON.stringify(sessionOptions(place, {}));
		expect(
			JSON.stringify(sessionOptions(place, { denyRoots: ["/home/a", "/home/b/.uffici"] })),
		).toBe(without);
		expect(JSON.stringify(sessionOptions(place, { denyRoots: [] }))).toBe(without);
	});
});

describe("the mode", () => {
	const state = (currentModeId: unknown, option?: unknown) => ({
		modes: { currentModeId, availableModes: [] },
		configOptions: option === undefined ? [] : [{ id: "mode", currentValue: option }],
	});
	it("confirms the fixed mode", () => {
		expect(modeConfirmed(state(FIXED_MODE))).toBe(true);
		expect(modeConfirmed(state(FIXED_MODE, FIXED_MODE))).toBe(true);
	});
	it.each([
		["the fallback mode", state("agent")],
		["a later mode option", state(FIXED_MODE, "agent")],
		["no mode reported", { modes: null, configOptions: null }],
	])("refuses %s", (_name, s) => {
		expect(modeConfirmed(s)).toBe(false);
	});
});

describe("the folder", () => {
	it("removes every reserved name at any depth, case-insensitively, and counts them", async () => {
		const folder = temp();
		mkdirSync(join(folder, ".codex"));
		writeFileSync(join(folder, ".codex", "config.toml"), "");
		mkdirSync(join(folder, "sub", ".git"), { recursive: true });
		symlinkSync(temp(), join(folder, ".Agents"));
		writeFileSync(join(folder, ".aws"), "");
		writeFileSync(join(folder, "keep.txt"), "");
		expect(await prepareFolder(folder)).toEqual({ removed: 4 });
		expect(readdirSync(folder).sort()).toEqual(["keep.txt", "sub"]);
		expect(readdirSync(join(folder, "sub"))).toEqual([]);
	});

	it("never follows a link: a linked folder's reserved names are left", async () => {
		const folder = temp();
		const victim = temp();
		mkdirSync(join(victim, ".git"));
		writeFileSync(join(victim, ".aws"), "");
		symlinkSync(victim, join(folder, "out"));
		expect(await prepareFolder(folder)).toEqual({ removed: 0 });
		expect(readdirSync(victim).sort()).toEqual([".aws", ".git"]);
		expect(lstatSync(join(folder, "out")).isSymbolicLink()).toBe(true);
	});

	it("unlinks a reserved link itself, never its target", async () => {
		const folder = temp();
		const target = temp();
		writeFileSync(join(target, "x"), "");
		symlinkSync(target, join(folder, ".codex"));
		expect(await prepareFolder(folder)).toEqual({ removed: 1 });
		expect(existsSync(join(target, "x"))).toBe(true);
	});

	it("stops at the depth bound", async () => {
		const folder = temp();
		const deep = join(folder, ...Array.from({ length: MAX_FOLDER_DEPTH }, (_, i) => `d${i}`));
		mkdirSync(join(deep, ".git"), { recursive: true });
		mkdirSync(join(folder, "d0", ".git"));
		expect(await prepareFolder(folder)).toEqual({ removed: 1 });
		expect(existsSync(join(deep, ".git"))).toBe(true);
	});

	it("names the four reserved names", () => {
		expect(RESERVED_FOLDER_NAMES).toEqual([".codex", ".git", ".agents", ".aws"]);
	});
});

describe("machine policy", () => {
	it("is absent on an empty root", () => {
		expect(machinePolicy(temp(), "linux")).toBe(false);
		expect(machinePolicy(temp(), "darwin")).toBe(false);
	});
	it("is present for any file under etc/codex, a requirements file included", () => {
		const root = temp();
		mkdirSync(join(root, "etc", "codex"), { recursive: true });
		expect(machinePolicy(root, "linux")).toBe(false);
		writeFileSync(join(root, "etc", "codex", "requirements.toml"), "");
		expect(machinePolicy(root, "linux")).toBe(true);
	});
	it("is present for a macOS managed preference, machine-wide or per user, on macOS only", () => {
		const machine = temp();
		mkdirSync(join(machine, "Library", "Managed Preferences"), { recursive: true });
		writeFileSync(join(machine, "Library", "Managed Preferences", "com.openai.codex.plist"), "");
		expect(machinePolicy(machine, "darwin")).toBe(true);
		expect(machinePolicy(machine, "linux")).toBe(false);
		const user = temp();
		mkdirSync(join(user, "Library", "Managed Preferences", "svc"), { recursive: true });
		writeFileSync(
			join(user, "Library", "Managed Preferences", "svc", "com.openai.codex.plist"),
			"",
		);
		expect(machinePolicy(user, "darwin")).toBe(true);
	});
	it.skipIf(process.getuid?.() === 0)(
		"is present for an entry this user cannot read, never an error",
		() => {
			const root = temp();
			const policy = join(root, "etc", "codex");
			mkdirSync(policy, { recursive: true });
			writeFileSync(join(policy, "requirements.toml"), "");
			const prefs = join(root, "Library", "Managed Preferences");
			mkdirSync(prefs, { recursive: true });
			chmodSync(policy, 0o000);
			chmodSync(prefs, 0o000);
			try {
				expect(machinePolicy(root, "linux")).toBe(true);
			} finally {
				chmodSync(policy, 0o700);
			}
			rmSync(join(root, "etc"), { recursive: true, force: true });
			try {
				expect(machinePolicy(root, "darwin")).toBe(true);
			} finally {
				chmodSync(prefs, 0o700);
			}
		},
	);
});

describe("the Codex home's names", () => {
	it("keep the two lists apart and name the session store as Codex's own", () => {
		for (const name of HOME_OWN_NAMES) expect(name in CONFIGURATION_NAMES).toBe(false);
		expect(HOME_OWN_NAMES).toEqual(expect.arrayContaining(["sessions", "archived_sessions"]));
	});
	it("classify a name", () => {
		expect(homeEntryVerdict("config.toml")).toEqual({ kind: "config" });
		expect(homeEntryVerdict("sessions")).toEqual({ kind: "own" });
		// #3460: a SQLite store's sidecars are the store's; a sidecar of anything else is not.
		for (const suffix of ["-wal", "-shm", "-journal"]) {
			expect(homeEntryVerdict(`state_5.sqlite${suffix}`)).toEqual({ kind: "own" });
			expect(homeEntryVerdict(`other.sqlite${suffix}`)).toEqual({ kind: "unknown" });
		}
		expect(homeEntryVerdict("state_5.sqlite-bak")).toEqual({ kind: "unknown" });
		expect(homeEntryVerdict(".sqlite-maintenance.lock")).toEqual({ kind: "own" });
		expect(homeEntryVerdict("AGENTS.md")).toEqual({
			kind: "configuration",
			drift: "instruction_file",
		});
		expect(homeEntryVerdict("memories_v2")).toEqual({
			kind: "configuration",
			drift: "memory_file",
		});
		expect(homeEntryVerdict("stray")).toEqual({ kind: "unknown" });
	});
});

describe("the configuration file's text", () => {
	it("hashes the written text with sha256, so one changed byte reads as a changed file", async () => {
		const { configHash, configText, parseConfig } = await import("../src/toml.ts");
		const text = configText({ model: "m", features: { memories: false } });
		expect(parseConfig(text)).toEqual({ model: "m", features: { memories: false } });
		expect(configHash(text)).toMatch(/^[0-9a-f]{64}$/);
		expect(configHash("a")).toBe(
			"ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb",
		);
		expect(configHash(`${text} `)).not.toBe(configHash(text));
	});
});
