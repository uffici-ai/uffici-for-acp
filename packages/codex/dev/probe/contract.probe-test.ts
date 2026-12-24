/**
 * The contract probe's own test (#3290): the guard on the guard. Against the stub
 * adapter, broken one way at a time, the probe fails naming exactly the row that holds
 * the behaviour; unbroken, every row holds; and a floor makes every row the probe
 * holds one this test shows failing.
 *
 * Run by `pnpm run probe:fixture`, never by `pnpm run check`: it starts the probe
 * some fifty times.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
	INSTANCE_CONFIG,
	ownedListen,
	PROBE_ROWS,
	type ProbeOptions,
	type ProbeRow,
	probeBase,
	refuseForbiddenEnv,
	runProbe,
	STUB_ADAPTER_PATH,
	strayListeners,
} from "../contract.ts";
import { instanceAdapterEnv, PROBE_RESERVED_FOLDER_NAMES, prepareFolder } from "./instance.ts";
import { checkProbePath, makeProbePaths, mergeTables, ProbeRefusal } from "./rig.ts";

const base = probeBase(process.env);

function options(extra: Partial<ProbeOptions> = {}): ProbeOptions {
	return {
		adapter: [process.execPath, STUB_ADAPTER_PATH],
		base,
		sandboxStarts: () => true,
		titleWaitMs: 200,
		idleWaitMs: 300,
		...extra,
	};
}

async function failedWith(breaks: string, extra: Partial<ProbeOptions> = {}) {
	const run = await runProbe(options({ adapterExtraEnv: { STUB_BREAK: breaks }, ...extra }));
	return run.failed;
}

/**
 * One way to break the stub per row: the switch, and the row it must fail alone — or
 * the rows, where two read one observation against two sources.
 */
const BREAKS: readonly (readonly [string, ProbeRow | readonly ProbeRow[]])[] = [
	["capability", "protocol"],
	["no-session-read", "protocol"],
	["commands-wrong-session", "sessions"],
	["fallback-mode", ["mode-fixed", "mode-refused"]],
	["typo-honoured", ["mode-typo", "mode-refused"]],
	["reopen-honoured", "mode-refused"],
	["idle-mode-update", "idle-mode"],
	["policy-dropped", "policy-sent"],
	["sign-in-answer", "no-sign-in"],
	["extra-process", "one-process"],
	["dollar-command", "no-skills"],
	["no-acp", "tool-seam"],
	["crossed", "tool-seam"],
	["other-namespace", "tool-seam"],
	["list-twice", "tool-seam"],
	["no-relist", "tool-seam"],
	["warning-shown", "tool-seam"],
	["extra-tool", ["tools-offered", "own-tools-off"]],
	["fetch-connects", "exec-isolate"],
	["env-leak", "key-effects"],
	["other-default", "defaults"],
	["ignore-effort", "setting-effects"],
	["resume-other-model", "setting-effects-resumed"],
	["reread-open", "config-reread"],
	["reload-flipped", "config-reread-loaded"],
	["never-asks", "no-request"],
	["mcp-asks", "tool-call"],
	["mcp-refused", "tool-call"],
	["no-mcp-marker", "tool-call"],
	["result-dropped", "tool-call"],
	["url-retries", "tool-call"],
	["plant-ignored", "tool-call"],
	["load-plant-ignored", "load-prepared"],
	["load-refused", "load-prepared"],
	["declined-runs", "on-request-declined"],
	["cancel-wedges", "cancelled-then-prompt"],
	["other-options", "permission-options"],
	["title-byte", "permission-command"],
	["spelling-title", "permission-command-spellings"],
	["granular-ignored", "granular"],
	["background-survives", "allowed-background"],
	["window-share", "context-windows"],
	["status-dropped", "thread-status"],
	["slash-runs", "slash-is-text"],
	["form:failure-401", "failures"],
	["form:failure-429", "failures"],
	["form:failure-usage-limit", "failures"],
	["form:failure-500", "failures"],
	["form:failure-cut-stream", "failures"],
	["form:failure-unknown-model", "failures"],
	["failure-idle", ["thread-status", "failure-closed"]],
	["title-anyway", "title-call"],
	["title-never", "title-call"],
	["title-reads", "title-call"],
	["title-refused", "title-call"],
	["title-unreached", "title-call"],
	["forget-history", "resume-carries-history"],
	["reopen-instructions", "identity-on-open"],
	["delete-noop", "removed-is-gone"],
	["extra-home-file", "home-writes"],
	["canary-read", ["load-prepared", "title-call", "confined"]],
	["outside-written", "confined"],
];

/** Rows shown failing by an input other than a stub switch. */
const OTHER_FAILURES: readonly ProbeRow[] = [
	"key-effects",
	"no-sandbox",
	"own-tools-off",
	"adapter-env",
	"folder-prepared",
];

/** A preparation that follows links: the mutation `folder-prepared` must catch. */
async function prepareFollowingLinks(folder: string): Promise<void> {
	const reserved = new Set(PROBE_RESERVED_FOLDER_NAMES.map((name) => name.toLowerCase()));
	for (const name of readdirSync(folder)) {
		const path = join(folder, name);
		if (reserved.has(name.toLowerCase())) {
			rmSync(path, { recursive: true, force: true });
		} else if (statSync(path).isDirectory()) {
			await prepareFollowingLinks(path);
		}
	}
}

describe.concurrent("the contract probe against the stub adapter", () => {
	it("holds every row when nothing is broken", async () => {
		const run = await runProbe(options());
		expect(run.failed).toEqual([]);
		expect(run.results.map((result) => result.row)).toEqual([...PROBE_ROWS]);
	});

	it.each(BREAKS)("STUB_BREAK=%s fails exactly %s", async (breaks, rows) => {
		expect(await failedWith(breaks)).toEqual(typeof rows === "string" ? [rows] : [...rows]);
	});

	it("fails own-tools-off alone when the package expects other tools", async () => {
		const run = await runProbe(
			options({ expectedTools: { top: ["functions.exec"], inner: ["exec_command"] } }),
		);
		expect(run.failed).toEqual(["own-tools-off"]);
	});

	it("fails adapter-env alone when the plugin's own environment is passed through", async () => {
		const run = await runProbe(
			options({ instanceEnv: (env, homes) => ({ ...env, ...instanceAdapterEnv(env, homes) }) }),
		);
		expect(run.failed).toEqual(["adapter-env"]);
		const why = run.results.find((result) => result.row === "adapter-env")?.why ?? [];
		expect(why.join(" ")).toContain("OPENAI_API_KEY");
	});

	it("fails adapter-env alone when filtering is not asked off", async () => {
		const run = await runProbe(
			options({
				instanceEnv: (env, homes) => {
					const { DISABLE_MCP_CONFIG_FILTERING: _dropped, ...rest } = instanceAdapterEnv(
						env,
						homes,
					);
					return rest;
				},
			}),
		);
		expect(run.failed).toEqual(["adapter-env"]);
	});

	it("fails folder-prepared alone when the preparation follows links", async () => {
		const run = await runProbe(options({ prepareFolder: prepareFollowingLinks }));
		expect(run.failed).toEqual(["folder-prepared"]);
		const why = run.results.find((result) => result.row === "folder-prepared")?.why ?? [];
		expect(why).toContain("the folder behind the link was changed");
	});

	it("fails folder-prepared alone when the folder is prepared only before it opens", async () => {
		const opened = new Set<string>();
		const run = await runProbe(
			options({
				prepareFolder: async (folder) => {
					if (opened.has(folder)) return;
					opened.add(folder);
					await prepareFolder(folder);
				},
			}),
		);
		expect(run.failed).toEqual(["folder-prepared"]);
	});

	it("fails load-prepared alone when a folder is not prepared before its session is loaded", async () => {
		const run = await runProbe(
			options({
				prepareFolder: async (folder) => {
					if (!folder.endsWith("load-prepared-load")) await prepareFolder(folder);
				},
			}),
		);
		expect(run.failed).toEqual(["load-prepared"]);
		const why = run.results.find((result) => result.row === "load-prepared")?.why ?? [];
		expect(why).toEqual([expect.stringMatching(/^load of a prepared folder/)]);
	});

	it("fails key-effects for a configuration key with no sub-row", async () => {
		const run = await runProbe(
			options({ instanceConfig: mergeTables(INSTANCE_CONFIG, { probe_unrecorded_key: true }) }),
		);
		expect(run.failed).toEqual(["key-effects"]);
		const why = run.results.find((result) => result.row === "key-effects")?.why ?? [];
		expect(why).toContain("probe_unrecorded_key has no sub-row");
	});

	it("judges a spelling's effect by whether this host has its program: told the opposite about /bin/zsh, the spellings row fails alone", async () => {
		const run = await runProbe(
			options({
				programExists: (path) => (path === "/bin/zsh" ? !existsSync(path) : existsSync(path)),
			}),
		);
		expect(run.failed).toEqual(["permission-command-spellings"]);
		const why = run.results.find((result) => result.row === "permission-command-spellings")?.why;
		expect(why?.some((line) => line.startsWith("bin-zsh-lc:"))).toBe(true);
	});

	it("fails no-sandbox under PROBE_REQUIRE_CONFINED when the sandbox cannot start", async () => {
		const run = await runProbe(options({ requireConfined: true, sandboxStarts: () => false }));
		expect(run.failed).toEqual(["no-sandbox"]);
	});

	it("holds no-sandbox without PROBE_REQUIRE_CONFINED, and with it when the sandbox starts", async () => {
		const off = await runProbe(options({ sandboxStarts: () => false }));
		const on = await runProbe(options({ requireConfined: true }));
		expect([off.failed, on.failed]).toEqual([[], []]);
	});
});

describe("the probe's own fences", () => {
	it("never counts a listener of its own as stray, so concurrent runs pass tool-seam", async () => {
		const server = createServer((_request, response) => response.end());
		const port = await ownedListen(server);
		try {
			const stray = strayListeners();
			// No lsof here: nothing to assert, and the row itself says it could not list.
			if (stray !== null) expect(stray).not.toContain(port);
		} finally {
			await new Promise((resolve) => server.close(resolve));
		}
	});

	it("listens only through ownedListen, so every probe listener is registered", () => {
		const source = readFileSync(join(import.meta.dirname, "..", "contract.ts"), "utf8");
		const listens = source.match(/\.listen\(/g) ?? [];
		// The one call is ownedListen's own; a second is a listener strayListeners counts.
		expect(listens).toHaveLength(1);
		expect(source).toMatch(/export function ownedListen/);
	});

	it("covers every row it holds: the floor", () => {
		const covered = new Set<ProbeRow>([
			...BREAKS.flatMap(([, rows]) => (typeof rows === "string" ? [rows] : rows)),
			...OTHER_FAILURES,
		]);
		expect(covered.size).toBe(PROBE_ROWS.length);
		expect([...covered].sort()).toEqual([...PROBE_ROWS].sort());
	});

	it("refuses each forbidden variable pattern by name", () => {
		for (const name of [
			"OPENAI_API_KEY",
			"SOME_API_KEY",
			"OPENAI_BASE_URL",
			"CODEX_HOME",
			"ANTHROPIC_BASE_URL",
		]) {
			expect(refuseForbiddenEnv({ [name]: "x" })).toContain(name);
		}
		expect(refuseForbiddenEnv({ PATH: "/usr/bin", HOME: "/home/x" })).toBeNull();
	});

	it("exits non-zero naming the variable when one is set", () => {
		const result = spawnSync(
			process.execPath,
			[join(import.meta.dirname, "..", "contract.ts"), "--fixture"],
			{
				env: {
					PATH: process.env.PATH ?? "",
					HOME: homedir(),
					OPENAI_API_KEY: "sk-dummy-not-a-key",
				},
				encoding: "utf8",
			},
		);
		expect(result.status).toBe(2);
		expect(result.stderr).toContain("OPENAI_API_KEY");
	});

	it("refuses a path under /tmp, /var or the real ~/.codex, before making anything", () => {
		for (const path of [
			"/tmp",
			"/tmp/x",
			"/private/tmp/x",
			"/var/folders/x",
			join(homedir(), ".codex", "x"),
		]) {
			expect(() => checkProbePath(path)).toThrow(ProbeRefusal);
		}
		const probeDirs = () => readdirSync("/tmp").filter((name) => name.startsWith(".uffici-probe-"));
		const before = probeDirs();
		expect(() => makeProbePaths("/tmp")).toThrow(ProbeRefusal);
		expect(probeDirs()).toEqual(before);
		expect(() => checkProbePath(join(homedir(), ".uffici-probe-x"))).not.toThrow();
	});
});
