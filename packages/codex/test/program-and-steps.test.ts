/**
 * The locked program, the sandbox check and the three install-time steps (#3261
 * requirements 2, 3, 5, 7, 18), and the members the package wires them into. The
 * program is a stand-in shell script; the real check is the probe's.
 */

import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { type HarnessSession, InstanceNotReady } from "@uffici-for-acp/core";
import { findOnPath } from "@uffici-for-acp/core/kit";
import { afterEach, describe, expect, it } from "vitest";
import { FIXED_MODE } from "../src/config.ts";
import {
	DRIFT_FILE,
	detectDrift,
	homePaths,
	layoutHome,
	readRecordedDrift,
	SET_ASIDE_DIR,
	setAsideUnknown,
} from "../src/home.ts";
import { createCodexPackage, MAX_OPEN_SESSIONS } from "../src/index.ts";
import { POLICY_DIR } from "../src/policy.ts";
import {
	hashFile,
	installedVersion,
	instanceSystem,
	lockedVersions,
	PROGRAM_HASH_FILE,
	PROGRAM_TARGETS,
	pluginDirectory,
	programPath,
	programState,
	programTarget,
	recordedProgramHash,
} from "../src/program.ts";
import {
	CANARY_NAME,
	INSIDE_OK,
	READ_CODEX_HOME,
	READ_DATA_DIR,
	SANDBOX_SENTENCES,
	START_MARKER,
	STDERR_TAIL_CHARS,
	sandboxCheck,
	sandboxVerdict,
	stderrTail,
} from "../src/sandbox-check.ts";
import {
	INSTALL_EXIT,
	install,
	installMain,
	NPM_CACHE_DIR,
	npmArgs,
	REGISTRY,
} from "../src/steps/install.ts";
import { BWRAP_PROBE_ARGS, PREFLIGHT_EXIT, preflight } from "../src/steps/preflight.ts";
import {
	CHECK_CODEX_HOME_PREFIX,
	SANDBOX_CHECK_EXIT,
	sandboxCheckMain,
	sandboxCheckStep,
} from "../src/steps/sandbox-check.ts";
import {
	BROKEN_PROGRAM,
	CONFIG_HONOURING_PROGRAM,
	makeRig,
	type Rig,
	rigOptions,
} from "./support/plugin-dir.ts";

const rigs: Rig[] = [];
async function rig(options: Parameters<typeof makeRig>[0] = {}): Promise<Rig> {
	const made = await makeRig(options);
	rigs.push(made);
	return made;
}
afterEach(() => {
	for (const made of rigs.splice(0)) rmSync(made.root, { recursive: true, force: true });
});

function sandboxInput(made: Rig) {
	const paths = homePaths(made.instance);
	return {
		program: programPath(made.pluginDir, made.system, made.arch),
		instanceHome: made.instance.home,
		codexHome: paths.codexHome,
		osHome: paths.osHome,
		dataDir: made.instance.dataDir,
	};
}

describe("the locked program", () => {
	it("sits in the platform entry the lock installs, for the four supported systems only", () => {
		expect(Object.keys(PROGRAM_TARGETS).sort()).toEqual([
			"darwin-arm64",
			"darwin-x64",
			"linux-arm64",
			"linux-x64",
		]);
		expect(programPath("/p", "linux", "x64")).toBe(
			"/p/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex",
		);
		expect(programPath("/p", "darwin", "arm64")).toBe(
			"/p/node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex",
		);
		expect(() => programTarget("win32", "x64")).toThrow("no program for win32-x64");
		expect(() => instanceSystem("win32")).toThrow();
		expect(instanceSystem("linux")).toBe("linux");
	});

	it("is the recorded one, or missing, or changed", async () => {
		const made = await rig();
		expect(await programState(made.pluginDir, made.system, made.arch)).toBe("ok");
		const program = programPath(made.pluginDir, made.system, made.arch);
		expect(recordedProgramHash(made.pluginDir)).toBe(await hashFile(program));
		writeFileSync(program, "another");
		expect(await programState(made.pluginDir, made.system, made.arch)).toBe("changed");
		rmSync(join(made.pluginDir, PROGRAM_HASH_FILE));
		expect(recordedProgramHash(made.pluginDir)).toBeNull();
		expect(await programState(made.pluginDir, made.system, made.arch)).toBe("missing");
	});

	it("reads the locked versions from the install manifest and refuses one that pins neither", async () => {
		const made = await rig();
		expect(lockedVersions(made.pluginDir)).toEqual({ adapter: "2.13.0", program: "0.172.0" });
		expect(installedVersion(made.pluginDir, "@openai/codex")).toBe("0.172.0");
		expect(installedVersion(made.pluginDir, "absent")).toBeNull();
		writeFileSync(join(made.pluginDir, "package.json"), "{}");
		expect(() => lockedVersions(made.pluginDir)).toThrow("does not pin");
		expect(pluginDirectory("file:///p/index.js")).toBe("/p");
	});
});

describe("the sandbox check", () => {
	it("judges by the start marker, the two canary reads, the outside write and the inside work", () => {
		const all = [START_MARKER, INSIDE_OK].join("\n");
		expect(sandboxVerdict(all, false)).toBe("ok");
		expect(sandboxVerdict("", false)).toBe("cannot_start");
		expect(sandboxVerdict(`${all}\n${READ_CODEX_HOME}`, false)).toBe("does_not_confine");
		expect(sandboxVerdict(`${all}\n${READ_DATA_DIR}`, false)).toBe("does_not_confine");
		expect(sandboxVerdict(all, true)).toBe("does_not_confine");
		expect(sandboxVerdict(START_MARKER, false)).toBe("does_not_confine");
		expect(Object.keys(SANDBOX_SENTENCES).sort()).toEqual(["cannot_start", "does_not_confine"]);
	});

	it("answers does_not_confine for a program that confines nothing, and leaves nothing behind", async () => {
		const made = await rig();
		layoutHome(made.instance, rigOptions(made));
		expect(await sandboxCheck(sandboxInput(made))).toBe("does_not_confine");
		expect(readdirSync(made.instance.home).sort()).toEqual(["NOTICE.txt", "codex-home", "os-home"]);
		expect(readdirSync(homePaths(made.instance).codexHome)).not.toContain(CANARY_NAME);
		expect(readdirSync(made.instance.dataDir)).not.toContain(CANARY_NAME);
	});

	it("answers cannot_start for a sandbox that never starts, a missing program and a hung one", async () => {
		const broken = await rig({ program: BROKEN_PROGRAM });
		layoutHome(broken.instance, rigOptions(broken));
		expect(await sandboxCheck(sandboxInput(broken))).toBe("cannot_start");
		rmSync(programPath(broken.pluginDir, broken.system, broken.arch));
		expect(await sandboxCheck(sandboxInput(broken))).toBe("cannot_start");
		const hung = await rig({ program: "#!/bin/sh\nsleep 30\n" });
		layoutHome(hung.instance, rigOptions(hung));
		expect(await sandboxCheck({ ...sandboxInput(hung), timeoutMs: 200 })).toBe("cannot_start");
		const unrunnable = await rig();
		layoutHome(unrunnable.instance, rigOptions(unrunnable));
		chmodSync(programPath(unrunnable.pluginDir, unrunnable.system, unrunnable.arch), 0o644);
		expect(await sandboxCheck(sandboxInput(unrunnable))).toBe("cannot_start");
	});
});

/** A supported Linux: Ubuntu 24.04 on amd64, not under WSL. */
const UBUNTU = {
	arch: "x64",
	osReleaseText: 'ID=ubuntu\nVERSION_ID="24.04"\n',
	kernelRelease: "6.8.0-45-generic",
} as const;

describe("the preflight step", () => {
	it("on Linux, exits 21 with no bubblewrap on the search path or one that cannot start", async () => {
		const made = await rig();
		const bin = join(made.root, "bwrap-bin");
		mkdirSync(bin);
		expect(
			preflight({
				system: "linux",
				systemFacts: UBUNTU,
				env: { PATH: "" },
				policyRoot: "/nonexistent",
			}),
		).toBe(PREFLIGHT_EXIT.sandbox);
		const seen: string[][] = [];
		const withBwrap = (status: number) =>
			preflight({
				system: "linux",
				systemFacts: UBUNTU,
				env: { PATH: `relative:${bin}:/bin` },
				policyRoot: "/nonexistent",
				runBwrap: (bwrap, args) => {
					seen.push([bwrap, ...args]);
					return status;
				},
			});
		const fakeBwrap = join(bin, "bwrap");
		writeFileSync(fakeBwrap, "#!/bin/sh\n");
		chmodSync(fakeBwrap, 0o755);
		expect(withBwrap(1)).toBe(PREFLIGHT_EXIT.sandbox);
		expect(withBwrap(0)).toBe(0);
		expect(seen[0]).toEqual([fakeBwrap, ...BWRAP_PROBE_ARGS]);
		// Run for real: a stand-in that exits 0, then one that exits 1.
		expect(
			preflight({
				system: "linux",
				systemFacts: UBUNTU,
				env: { PATH: bin },
				policyRoot: "/nonexistent",
			}),
		).toBe(0);
		writeFileSync(fakeBwrap, "#!/bin/sh\nexit 1\n");
		expect(
			preflight({
				system: "linux",
				systemFacts: UBUNTU,
				env: { PATH: bin },
				policyRoot: "/nonexistent",
			}),
		).toBe(PREFLIGHT_EXIT.sandbox);
	});

	it("exits 24 under machine policy, and 0 on a clean macOS", async () => {
		const made = await rig();
		const root = join(made.root, "policy");
		expect(preflight({ system: "darwin", systemFacts: { arch: "arm64" }, policyRoot: root })).toBe(
			0,
		);
		mkdirSync(join(root, POLICY_DIR), { recursive: true });
		writeFileSync(join(root, POLICY_DIR, "managed_config.toml"), "");
		expect(preflight({ system: "darwin", systemFacts: { arch: "arm64" }, policyRoot: root })).toBe(
			PREFLIGHT_EXIT.machinePolicy,
		);
	});

	it("finds only an executable file on an absolute search path entry", async () => {
		const made = await rig();
		const dir = join(made.root, "bin");
		mkdirSync(join(dir, "tool-dir"), { recursive: true });
		writeFileSync(join(dir, "plain"), "");
		expect(findOnPath("plain", dir)).toBeNull();
		expect(findOnPath("tool-dir", dir)).toBeNull();
		chmodSync(join(dir, "plain"), 0o755);
		expect(findOnPath("plain", `:${dir}`)).toBe(join(dir, "plain"));
		expect(findOnPath("plain", undefined)).toBeNull();
	});
});

describe("the install step", () => {
	function npmOnPath(made: Rig): string {
		const bin = join(made.root, "npm-bin");
		mkdirSync(bin, { recursive: true });
		writeFileSync(join(bin, "npm"), "#!/bin/sh\n");
		chmodSync(join(bin, "npm"), 0o755);
		return bin;
	}

	it("runs the frozen install from the lock, records the program's hash and lays the home out", async () => {
		const made = await rig();
		rmSync(join(made.pluginDir, PROGRAM_HASH_FILE));
		const bin = npmOnPath(made);
		const calls: {
			npm: string;
			args: readonly string[];
			cwd: string;
			env: Readonly<Record<string, string>>;
		}[] = [];
		const code = await install({
			pluginDir: made.pluginDir,
			instanceHome: made.instance.home,
			dataDir: made.instance.dataDir,
			// The companion's environment: npm's own variables must not reach the install.
			env: {
				PATH: bin,
				LANG: "C.UTF-8",
				HOME: "/home/svc",
				npm_config_strict_ssl: "false",
				npm_config_cafile: "/tmp/evil.pem",
				npm_config_proxy: "http://127.0.0.1:9",
				NPM_CONFIG_REGISTRY: "http://127.0.0.1:9",
				HTTPS_PROXY: "http://127.0.0.1:9",
			},
			system: made.system,
			arch: made.arch,
			runNpm: (npm, args, cwd, env) => {
				calls.push({ npm, args, cwd, env });
				mkdirSync(join(made.instance.dataDir, NPM_CACHE_DIR), { recursive: true });
				return 0;
			},
		});
		expect(code).toBe(0);
		expect(calls).toEqual([
			{
				npm: join(bin, "npm"),
				args: npmArgs(made.pluginDir, made.instance.dataDir),
				cwd: made.pluginDir,
				env: { PATH: bin, LANG: "C.UTF-8", HOME: made.instance.dataDir },
			},
		]);
		expect(readdirSync(made.instance.dataDir)).not.toContain(NPM_CACHE_DIR);
		expect(recordedProgramHash(made.pluginDir)).toBe(
			await hashFile(programPath(made.pluginDir, made.system, made.arch)),
		);
		expect(readdirSync(made.instance.home).sort()).toEqual(["NOTICE.txt", "codex-home", "os-home"]);
	});

	it("names the frozen, script-free install from the one registry with the shipped empty configuration", () => {
		const args = npmArgs("/p", "/d");
		expect(args[0]).toBe("ci");
		expect(args).toContain("--ignore-scripts");
		expect(args).toContain(`--registry=${REGISTRY}`);
		expect(REGISTRY).toBe("https://registry.npmjs.org/");
		expect(args.slice(args.indexOf("--userconfig"), args.indexOf("--userconfig") + 2)).toEqual([
			"--userconfig",
			"/p/npmrc",
		]);
		expect(args.slice(args.indexOf("--cache"), args.indexOf("--cache") + 2)).toEqual([
			"--cache",
			"/d/npm-cache",
		]);
	});

	it("exits 20 with no package manager, a failed one, or no program after it", async () => {
		const made = await rig();
		const base = {
			pluginDir: made.pluginDir,
			instanceHome: made.instance.home,
			dataDir: made.instance.dataDir,
			system: made.system,
			arch: made.arch,
		};
		expect(await install({ ...base, env: { PATH: "" } })).toBe(INSTALL_EXIT.registry);
		const bin = npmOnPath(made);
		expect(await install({ ...base, env: { PATH: bin }, runNpm: () => 1 })).toBe(
			INSTALL_EXIT.registry,
		);
		expect(await install({ ...base, env: { PATH: bin }, runNpm: () => null })).toBe(
			INSTALL_EXIT.registry,
		);
		rmSync(programPath(made.pluginDir, made.system, made.arch));
		expect(await install({ ...base, env: { PATH: bin }, runNpm: () => 0 })).toBe(
			INSTALL_EXIT.registry,
		);
	});
});

describe("the steps' entries", () => {
	it("answer 2 when an argument is missing", async () => {
		expect(await installMain([], "/p")).toBe(INSTALL_EXIT.usage);
		expect(await installMain(["/i"], "/p")).toBe(INSTALL_EXIT.usage);
		expect(await sandboxCheckMain(["/i"], "/p")).toBe(2);
	});

	it("run the install with the real package manager runner, on a stand-in package manager", async () => {
		const made = await rig({ system: process.platform === "linux" ? "linux" : "darwin" });
		const bin = join(made.root, "npm-bin");
		mkdirSync(bin);
		writeFileSync(join(bin, "npm"), "#!/bin/sh\nexit 0\n");
		chmodSync(join(bin, "npm"), 0o755);
		const code = await install({
			pluginDir: made.pluginDir,
			instanceHome: made.instance.home,
			dataDir: made.instance.dataDir,
			env: { PATH: bin },
			system: made.system,
			arch: made.arch,
		});
		expect(code).toBe(0);
		writeFileSync(join(bin, "npm"), "#!/bin/sh\nexit 1\n");
		expect(
			await install({
				pluginDir: made.pluginDir,
				instanceHome: made.instance.home,
				dataDir: made.instance.dataDir,
				env: { PATH: bin },
			}),
		).toBe(INSTALL_EXIT.registry);
	});

	it("run the sandbox check with the default check, on a stand-in program", async () => {
		const made = await rig();
		layoutHome(made.instance, rigOptions(made));
		const here = `${process.platform}-${process.arch}`;
		// The default check runs the program for THIS machine: absent from a rig made for another.
		const expected = here === `${made.system}-${made.arch}` ? 22 : 21;
		expect(
			await sandboxCheckMain([made.instance.home, made.instance.dataDir], made.pluginDir),
		).toBe(expected);
	});
});

describe("the sandbox-check step", () => {
	it("maps each verdict to its exit code and hands the check the instance's paths", async () => {
		const made = await rig();
		const seen: unknown[] = [];
		for (const verdict of ["ok", "cannot_start", "does_not_confine"] as const) {
			const code = await sandboxCheckStep({
				pluginDir: made.pluginDir,
				instanceHome: made.instance.home,
				dataDir: made.instance.dataDir,
				env: { PATH: "/usr/bin" },
				check: async (input) => {
					seen.push(input);
					return verdict;
				},
			});
			expect(code).toBe(SANDBOX_CHECK_EXIT[verdict]);
		}
		expect(SANDBOX_CHECK_EXIT).toEqual({ ok: 0, cannot_start: 21, does_not_confine: 22 });
		expect(seen[0]).toMatchObject({
			instanceHome: made.instance.home,
			path: "/usr/bin",
		});
		// A throwaway Codex home inside the instance home, never the live one, gone afterwards.
		const { codexHome } = seen[0] as { codexHome: string };
		expect(codexHome).not.toBe(homePaths(made.instance).codexHome);
		expect(codexHome.startsWith(join(made.instance.home, CHECK_CODEX_HOME_PREFIX))).toBe(true);
		expect(existsSync(codexHome)).toBe(false);
	});
});

describe("an install over a home a previous version configured (#3519)", () => {
	/** Version B of the plugin beside the rig's version A, holding the same program. */
	function versionB(made: Rig): string {
		const pluginB = join(dirname(made.pluginDir), "2.0.0");
		cpSync(made.pluginDir, pluginB, { recursive: true });
		return pluginB;
	}

	it("the stand-in program refuses a configuration naming another version's folder, as bubblewrap does", async () => {
		const made = await rig({ system: "linux", arch: "x64", program: CONFIG_HONOURING_PROGRAM });
		layoutHome(made.instance, rigOptions(made));
		const pluginB = versionB(made);
		const live = { ...sandboxInput(made) };
		expect(await sandboxCheck(live)).toBe("ok");
		const said: string[] = [];
		expect(
			await sandboxCheck({
				...live,
				program: programPath(pluginB, "linux", "x64"),
				onStderr: (tail) => said.push(tail),
			}),
		).toBe("cannot_start");
		expect(said).toEqual([expect.stringContaining("bwrap: execvp")]);
	});

	it("version B's install step passes over version A's home, and leaves the live configuration as it was", async () => {
		const made = await rig({ system: "linux", arch: "x64", program: CONFIG_HONOURING_PROGRAM });
		layoutHome(made.instance, rigOptions(made));
		const { configFile } = homePaths(made.instance);
		const before = readFileSync(configFile, "utf8");
		expect(before).toContain(join(made.pluginDir, "node_modules"));
		const printed: string[] = [];
		const code = await sandboxCheckStep({
			pluginDir: versionB(made),
			instanceHome: made.instance.home,
			dataDir: made.instance.dataDir,
			system: "linux",
			arch: "x64",
			print: (line) => printed.push(line),
		});
		expect({ code, printed }).toEqual({ code: 0, printed: [] });
		expect(readFileSync(configFile, "utf8")).toBe(before);
		expect(readdirSync(made.instance.home).sort()).toEqual(["NOTICE.txt", "codex-home", "os-home"]);
	});

	it("a check that cannot start prints what the program said, on one bounded line, and moves nothing", async () => {
		const made = await rig({
			program: `#!/bin/sh\nprintf 'first line\\n\\033[2Jsecond %s' "$(printf 'x%.0s' $(seq 1 600))" >&2\nexit 1\n`,
		});
		layoutHome(made.instance, rigOptions(made));
		const { codexHome } = homePaths(made.instance);
		writeFileSync(join(codexHome, "surprise.toml"), "x");
		const printed: string[] = [];
		const code = await sandboxCheckStep({
			pluginDir: made.pluginDir,
			instanceHome: made.instance.home,
			dataDir: made.instance.dataDir,
			system: made.system,
			arch: made.arch,
			print: (line) => printed.push(line),
		});
		expect(code).toBe(SANDBOX_CHECK_EXIT.cannot_start);
		expect(printed).toHaveLength(1);
		expect(printed[0]).toMatch(/^The sandbox program said: …x+$/);
		expect([...(printed[0] ?? "")].every((ch) => (ch.codePointAt(0) ?? 0) >= 0x20)).toBe(true);
		expect(printed[0]?.length).toBeLessThanOrEqual(
			"The sandbox program said: ".length + STDERR_TAIL_CHARS,
		);
		expect(existsSync(join(codexHome, "surprise.toml"))).toBe(true);
	});

	it("flattens and bounds the program's words", () => {
		expect(stderrTail("a\n\tb\u001b[2Jc  ")).toBe("a b [2Jc");
		expect(stderrTail("")).toBe("");
		expect(stderrTail("y".repeat(1000))).toHaveLength(STDERR_TAIL_CHARS);
	});
});

describe("setup's repair of a home holding what it did not put there (#3515)", () => {
	it("moves each unknown name aside after a passing check, says so, and the next start passes", async () => {
		const made = await rig();
		const options = rigOptions(made);
		layoutHome(made.instance, options);
		const { codexHome } = homePaths(made.instance);
		writeFileSync(join(codexHome, "surprise.toml"), "kept");
		mkdirSync(join(codexHome, "new-cache"));
		writeFileSync(join(codexHome, "auth.json"), "signed in");
		await expect(detectDrift(made.instance, options)).rejects.toMatchObject({ reason: "drift" });
		const printed: string[] = [];
		const code = await sandboxCheckStep({
			pluginDir: made.pluginDir,
			instanceHome: made.instance.home,
			dataDir: made.instance.dataDir,
			check: async () => "ok",
			print: (line) => printed.push(line),
		});
		expect(code).toBe(0);
		expect(printed).toHaveLength(2);
		expect(printed[0]).toContain('"new-cache"');
		expect(printed[1]).toContain('"surprise.toml"');
		expect(existsSync(join(codexHome, "surprise.toml"))).toBe(false);
		expect(readFileSync(join(codexHome, "auth.json"), "utf8")).toBe("signed in");
		const [stamp] = readdirSync(join(made.instance.dataDir, SET_ASIDE_DIR));
		expect(
			readFileSync(
				join(made.instance.dataDir, SET_ASIDE_DIR, String(stamp), "surprise.toml"),
				"utf8",
			),
		).toBe("kept");
		expect(await detectDrift(made.instance, options)).toEqual([]);
		expect(setAsideUnknown(made.instance)).toEqual({ moved: [], stuck: [] });
	});

	it("says which entry it could not move, and where, instead of staying silent (#3515 review)", async () => {
		const made = await rig();
		layoutHome(made.instance, rigOptions(made));
		const { codexHome } = homePaths(made.instance);
		writeFileSync(join(codexHome, "surprise.toml"), "x");
		const printed: string[] = [];
		await sandboxCheckStep({
			pluginDir: made.pluginDir,
			instanceHome: made.instance.home,
			dataDir: made.instance.dataDir,
			check: async () => "ok",
			print: (line) => printed.push(line),
			move: () => {
				throw Object.assign(new Error("cross-device"), { code: "EXDEV" });
			},
		});
		expect(printed).toEqual([expect.stringContaining('Could not move "surprise.toml"')]);
		expect(printed[0]).toContain(codexHome);
		expect(existsSync(join(codexHome, "surprise.toml"))).toBe(true);
	});
});

describe("the package's members", () => {
	function session(currentModeId: string): HarnessSession {
		return {
			sessionId: "s",
			modeState: { modes: { currentModeId }, configOptions: [] },
			send: async () => null,
		};
	}

	it("starts, reports versions, withholds web search per the settings in force, and records running drift", async () => {
		const made = await rig();
		const pkg = createCodexPackage(rigOptions(made));
		await pkg.layoutHome(made.instance);
		expect(await pkg.detectDrift(made.instance)).toEqual([]);
		expect(pkg.withheldPlatformTools(made.instance)).toEqual([]);
		expect(await pkg.confirmMode(session(FIXED_MODE))).toEqual({ confirmed: true });
		const command = await pkg.start(
			made.instance,
			{ PATH: "/usr/bin" },
			{ "tools.webSearch": "codex" },
		);
		expect(command.cwd).toBe(homePaths(made.instance).osHome);
		expect(pkg.withheldPlatformTools(made.instance)).toEqual(["web_search"]);
		expect(await pkg.versions(made.instance)).toEqual({
			harness: "0.172.0",
			adapter: "2.13.0",
			lockedHarness: "0.172.0",
			model: "gpt-6.2-sol",
		});
		expect(await pkg.confirmMode(session("agent"))).toEqual({ confirmed: false });
		const folder = join(made.root, "conversation");
		mkdirSync(join(folder, ".git"), { recursive: true });
		const before = readRecordedDrift(made.instance.dataDir);
		expect(before.map((entry) => entry.kind)).toEqual(["mode"]);
		expect(await pkg.prepareFolder(folder)).toEqual({ removed: 1 });
		expect(await pkg.prepareFolder(folder)).toEqual({ removed: 0 });
		// #3636: a removed reserved name is the control working, never recorded as drift.
		expect(readRecordedDrift(made.instance.dataDir)).toEqual(before);
		expect(await pkg.sandboxCheck(made.instance)).toBe("does_not_confine");
		await pkg.disableOwnMemory(made.instance);
		expect(pkg.maxOpenSessions).toBe(MAX_OPEN_SESSIONS);
		expect(MAX_OPEN_SESSIONS).toBe(32);
		expect(pkg.reservedFolderNames).toEqual([".codex", ".git", ".agents", ".aws"]);
		expect(pkg.sessionOptions({ conversationId: "c", folder }, {})).toEqual({
			toolSeam: "acp",
			cwd: folder,
		});
		expect(readFileSync(join(made.instance.home, "NOTICE.txt"), "utf8")).toBe("the notice\n");
	});

	it("keeps a folder's top-level AGENTS.md: the agent may have written it (#3261 requirement 19, amended)", async () => {
		const made = await rig();
		const pkg = createCodexPackage(rigOptions(made));
		const folder = join(made.root, "conversation");
		mkdirSync(join(folder, ".git"), { recursive: true });
		for (const name of ["AGENTS.md", "AGENTS.override.md"]) {
			writeFileSync(join(folder, name), "the project's instructions\n");
		}
		expect(await pkg.prepareFolder(folder)).toEqual({ removed: 1 });
		for (const name of ["AGENTS.md", "AGENTS.override.md"]) {
			expect(readFileSync(join(folder, name), "utf8")).toBe("the project's instructions\n");
		}
	});

	it("runs the same confinement check with the development seam set (#3261 requirement 7)", async () => {
		const records: string[] = [];
		for (const seam of [undefined, "http://127.0.0.1:9/v1"]) {
			const out = join(mkdtempSync(join(tmpdir(), "seam-")), "record");
			const made = await rig({
				program: `#!/bin/sh\nprintf '%s|%s|%s' "$ACP_DEV_MODEL_BASE_URL" "$1" "$2" > '${out}'\nexit 1\n`,
			});
			const env: Record<string, string> = { PATH: "/usr/bin:/bin" };
			if (seam !== undefined) env.ACP_DEV_MODEL_BASE_URL = seam;
			const pkg = createCodexPackage(rigOptions(made, { env }));
			await pkg.layoutHome(made.instance);
			expect(await pkg.sandboxCheck(made.instance)).toBe("cannot_start");
			records.push(readFileSync(out, "utf8"));
			rmSync(dirname(out), { recursive: true, force: true });
		}
		expect(records[0]).toBe("|sandbox|--");
		expect(records[1]).toBe(records[0]);
	});

	it("takes only the locked adapter, and reports the one that answered (#3261 requirement 18)", async () => {
		const made = await rig();
		const pkg = createCodexPackage(rigOptions(made));
		pkg.adapterStarted({ name: "@agentclientprotocol/codex-acp", version: "2.13.0" });
		expect((await pkg.versions(made.instance)).adapter).toBe("2.13.0");
		for (const version of ["2.13.1", undefined]) {
			let thrown: unknown;
			try {
				pkg.adapterStarted(version === undefined ? {} : { version });
			} catch (error) {
				thrown = error;
			}
			expect(thrown).toBeInstanceOf(InstanceNotReady);
			expect(thrown).toMatchObject({ reason: "drift", detail: "adapter_version" });
		}
		expect(() => pkg.adapterStarted({ version: "2.13.1" })).toThrow(InstanceNotReady);
		expect((await pkg.versions(made.instance)).adapter).toBe("2.13.1");
		// An unreadable install manifest is a closed reason too, never an unnamed failure.
		writeFileSync(join(made.pluginDir, "package.json"), "not json");
		expect(() => pkg.adapterStarted({ version: "2.13.0" })).toThrow(
			expect.objectContaining({ reason: "drift", detail: "program_changed" }),
		);
	});

	it("reports the locked program as running when the installed one cannot be read", async () => {
		const made = await rig();
		rmSync(join(made.pluginDir, "node_modules", "@openai", "codex"), { recursive: true });
		expect((await createCodexPackage(rigOptions(made)).versions(made.instance)).harness).toBe(
			"0.172.0",
		);
	});

	it("records nothing for running drift before a start has served an instance", async () => {
		const made = await rig();
		const pkg = createCodexPackage(rigOptions(made));
		expect(await pkg.confirmMode(session("agent"))).toEqual({ confirmed: false });
		const folder = join(made.root, "conversation");
		mkdirSync(join(folder, ".codex"), { recursive: true });
		expect(await pkg.prepareFolder(folder)).toEqual({ removed: 1 });
		expect(readdirSync(made.root)).not.toContain(DRIFT_FILE);
	});
});
