/**
 * The sign-in step: an API key pasted at the person's terminal goes through the shell
 * pipe into a 0600 file, read by nothing of Uffici's.
 */

import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { readSignInRecord } from "@uffici-for-acp/core/kit";
import { afterEach, describe, expect, it } from "vitest";

import { CLAUDE_PLAN_OPTION, PLUGIN_OPTIONS_ENV } from "../src/config.ts";
import { hasPlanLogin, homePaths, layoutHome } from "../src/home.ts";
import { MACHINE_POLICY_SENTENCE } from "../src/policy.ts";
import {
	type InheritingSpawn,
	inheritingSpawn,
	MACHINE_PLAN_MENU_LINES,
	MACHINE_PLAN_WARNING_LINES,
	MENU_LINES,
	PASTE_LINE,
	PLAN_CONFIRM_WORD,
	PLAN_LOGIN_LINE,
	PLAN_MENU_LINES,
	PLAN_WARNING_LINES,
	SIGN_IN_EXIT,
	SIGN_IN_PIPE_SCRIPT,
	type SignInIo,
	SKIP_LINES,
	STEP_ENV,
	signInStep,
} from "../src/sign-in.ts";

const PTY_RUN = fileURLToPath(new URL("../../codex/test/support/pty-run.py", import.meta.url));
const KEY = "sk-ant-api03-not-a-real-key";
const PACKAGE = fileURLToPath(new URL("..", import.meta.url));

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function scratch(): { root: string; env: Record<string, string> } {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "claude-sign-in-")));
	roots.push(root);
	return {
		root,
		env: {
			[STEP_ENV.instanceHome]: join(root, "home"),
			[STEP_ENV.dataDir]: join(root, "data"),
			PATH: "/usr/bin:/bin",
		},
	};
}

/** A terminal that answers the menu with `answers`, in order, then nothing. */
function terminal(answers: (string | null)[]): SignInIo & { lines: string[]; closed: boolean } {
	const io = {
		lines: [] as string[],
		closed: false,
		write: (line: string) => io.lines.push(line),
		ask: async (question: string) => {
			io.lines.push(question);
			if (io.closed) throw new Error("the menu read after the pipe had the terminal");
			return answers.length === 0 ? null : (answers.shift() as string | null);
		},
		close: () => {
			io.closed = true;
		},
	};
	return io;
}

/** A pipe that writes `key` as the real one would, and answers `status`. */
function pipeWriting(key: string | undefined, status: number | null): InheritingSpawn {
	return async (argv) => {
		const file = argv.at(-1) as string;
		if (key !== undefined) writeFileSync(file, `${key}\n`, { mode: 0o600 });
		return status;
	};
}

const step = (env: Record<string, string>, io: SignInIo, spawn?: InheritingSpawn, policy = false) =>
	signInStep({
		env,
		pluginDir: PACKAGE,
		io,
		...(spawn === undefined ? {} : { spawn }),
		machinePolicy: () => policy,
		now: () => Date.parse("2026-12-27T15:00:00Z"),
	});

describe("the sign-in step", () => {
	it("refuses to run by hand, outside setup", async () => {
		const io = terminal([]);
		expect(await step({}, io)).toBe(SIGN_IN_EXIT.notByHand);
		expect(io.closed).toBe(true);
	});

	it("offers the key and a skip, never a Claude plan's own sign-in", async () => {
		const { env } = scratch();
		const io = terminal(["2"]);
		expect(await step(env, io)).toBe(0);
		expect(io.lines.slice(0, 3)).toEqual([...MENU_LINES]);
		expect(io.lines).toEqual(expect.arrayContaining([...SKIP_LINES]));
		expect(JSON.stringify(MENU_LINES)).not.toMatch(/claude\.ai|subscription|Pro|Max/);
	});

	it("takes Enter as the key, and closes the menu before the pipe has the terminal", async () => {
		const { env } = scratch();
		const io = terminal([""]);
		let closedFirst = false;
		const spawn: InheritingSpawn = async (argv, spawnEnv) => {
			closedFirst = io.closed;
			expect(argv.slice(0, 4)).toEqual(["/bin/sh", "-c", SIGN_IN_PIPE_SCRIPT, "uffici-sign-in"]);
			expect(spawnEnv).toEqual({ PATH: "/usr/bin:/bin" });
			return pipeWriting(KEY, 0)(argv, spawnEnv);
		};
		expect(await step(env, io, spawn)).toBe(0);
		expect(closedFirst).toBe(true);
		expect(io.lines).toContain(PASTE_LINE);
		const paths = homePaths({ home: env[STEP_ENV.instanceHome] as string, dataDir: "" });
		expect(statSync(paths.apiKeyFile).mode & 0o777).toBe(0o600);
		expect(readSignInRecord(env[STEP_ENV.dataDir] as string).signInCompletedAt).toBe(
			"2026-12-27T15:00:00.000Z",
		);
	});

	it("asks again on an answer it cannot read, and stops when the terminal ends", async () => {
		const { env } = scratch();
		const io = terminal(["9", "x"]);
		expect(await step(env, io)).toBe(SIGN_IN_EXIT.noTerminal);
		expect(io.lines.filter((l) => l.startsWith("Choose a number from 1 to 2"))).toHaveLength(2);
	});

	it("fails when the pipe fails or leaves no file, and says when there is no terminal", async () => {
		for (const [spawn, code] of [
			[pipeWriting(undefined, 0), SIGN_IN_EXIT.failed],
			[pipeWriting(KEY, 30), SIGN_IN_EXIT.failed],
			[pipeWriting(undefined, null), SIGN_IN_EXIT.failed],
			[pipeWriting(undefined, 32), SIGN_IN_EXIT.noTerminal],
		] as const) {
			const { env } = scratch();
			expect(await step(env, terminal(["1"]), spawn)).toBe(code);
			expect(readSignInRecord(env[STEP_ENV.dataDir] as string).signInCompletedAt).toBeUndefined();
		}
	});

	it("says a machine policy stops the agent, after the sign-in", async () => {
		const { env } = scratch();
		const io = terminal(["2"]);
		expect(await step(env, io, undefined, true)).toBe(0);
		expect(io.lines.at(-1)).toBe(MACHINE_POLICY_SENTENCE);
	});

	it("fails when the home cannot be laid out", async () => {
		const { root, env } = scratch();
		writeFileSync(join(root, "file"), "");
		const io = terminal(["1"]);
		expect(await step({ ...env, [STEP_ENV.instanceHome]: join(root, "file", "home") }, io)).toBe(
			SIGN_IN_EXIT.failed,
		);
		expect(io.closed).toBe(true);
	});

	it("runs a child on the inherited terminal, and answers null for one that cannot start", async () => {
		expect(await inheritingSpawn(["/bin/sh", "-c", "exit 7"], {})).toBe(7);
		expect(await inheritingSpawn(["/definitely/not/a/program"], {})).toBeNull();
	});
});

describe("🔴 the pipe, on a pseudo-terminal", () => {
	it("writes the pasted line alone, owner-only, never echoes it, and keeps what follows", () => {
		const { root } = scratch();
		const file = join(root, "api-key");
		const answer = spawnSync(
			"python3",
			[
				PTY_RUN,
				JSON.stringify({
					argv: ["/bin/sh", "-c", SIGN_IN_PIPE_SCRIPT, "uffici-sign-in", file],
					env: { PATH: "/usr/bin:/bin", LANG: "C" },
					send: [[0.5, `${KEY}\n`]],
				}),
			],
			{ encoding: "utf8", timeout: 30_000 },
		);
		expect(answer.status).toBe(0);
		const run = JSON.parse(answer.stdout) as { exit: number; seen: string };
		expect(run.exit).toBe(0);
		expect(run.seen).not.toContain(KEY);
		expect(readFileSync(file, "utf8")).toBe(`${KEY}\n`);
		expect(statSync(file).mode & 0o777).toBe(0o600);
		expect(existsSync(`${file}.new`)).toBe(false);
	});

	it("leaves no file for an empty or blank line, and fails without a terminal", () => {
		const { root } = scratch();
		const file = join(root, "api-key");
		for (const line of ["\n", "  \t\n"]) {
			const empty = spawnSync(
				"python3",
				[
					PTY_RUN,
					JSON.stringify({
						argv: ["/bin/sh", "-c", SIGN_IN_PIPE_SCRIPT, "uffici-sign-in", file],
						env: { PATH: "/usr/bin:/bin", LANG: "C" },
						send: [[0.5, line]],
					}),
				],
				{ encoding: "utf8", timeout: 30_000 },
			);
			expect((JSON.parse(empty.stdout) as { exit: number }).exit).toBe(SIGN_IN_EXIT.failed);
			expect(existsSync(file)).toBe(false);
			expect(existsSync(`${file}.new`)).toBe(false);
		}
		const noTerminal = spawnSync("/bin/sh", ["-c", SIGN_IN_PIPE_SCRIPT, "uffici-sign-in", file], {
			input: `${KEY}\n`,
		});
		expect(noTerminal.status).toBe(SIGN_IN_EXIT.noTerminal);
		expect(existsSync(file)).toBe(false);
	});
});

describe("the plan's sign-in", () => {
	/** A home whose last start put the plan's sign-in in force. */
	function planHome() {
		const { env, root } = scratch();
		const instance = {
			home: env[STEP_ENV.instanceHome] as string,
			dataDir: env[STEP_ENV.dataDir] as string,
		};
		layoutHome(instance, { pluginDir: PACKAGE });
		writeFileSync(homePaths(instance).signInMethod, "claudePlan\n");
		return { env, root, instance };
	}
	const planStep = (
		env: Record<string, string>,
		io: SignInIo,
		spawn: InheritingSpawn,
		loggedIn: boolean,
		calls: string[][] = [],
	) =>
		signInStep({
			env,
			pluginDir: PACKAGE,
			io,
			spawn: async (argv, childEnv) => {
				calls.push([
					...argv,
					`HOME=${childEnv.HOME}`,
					`CLAUDE_CONFIG_DIR=${childEnv.CLAUDE_CONFIG_DIR}`,
				]);
				return spawn(argv, childEnv);
			},
			authStatus: () => ({ loggedIn }),
			machinePolicy: () => false,
			now: () => Date.parse("2026-12-27T15:00:00Z"),
			system: "linux",
			arch: "x64",
		});

	it("is never offered while the key is the agent's sign-in", async () => {
		const { env } = scratch();
		const io = terminal(["3"]);
		expect(await step(env, io)).toBe(SIGN_IN_EXIT.noTerminal);
		expect(io.lines.join("\n")).not.toContain("Claude plan");
	});

	it("🔴 under the plan setting, sends the key to the setting and the plan behind the warning", async () => {
		const { env, instance } = planHome();
		const io = terminal(["1", PLAN_CONFIRM_WORD]);
		const calls: string[][] = [];
		expect(await planStep(env, io, async () => 0, true, calls)).toBe(0);
		expect(io.lines.slice(0, PLAN_MENU_LINES.length)).toEqual([...PLAN_MENU_LINES]);
		expect(PLAN_MENU_LINES[1]).toContain("recommended");
		expect(PLAN_MENU_LINES[1]).toContain("set Sign-in to API key");
		const warning = io.lines.indexOf(PLAN_WARNING_LINES[0]);
		expect(warning).toBeGreaterThan(0);
		expect(io.lines.slice(warning, warning + PLAN_WARNING_LINES.length)).toEqual([
			...PLAN_WARNING_LINES,
		]);
		expect(io.lines).toContain(PLAN_LOGIN_LINE);
		const paths = homePaths(instance);
		expect(calls).toEqual([
			[
				expect.stringMatching(/claude$/),
				"auth",
				"login",
				"--claudeai",
				`HOME=${paths.osHome}`,
				`CLAUDE_CONFIG_DIR=${paths.claudeHome}`,
			],
		]);
		expect(hasPlanLogin(instance)).toBe(true);
		expect(existsSync(paths.apiKeyFile)).toBe(false);
		expect(readSignInRecord(instance.dataDir).signInCompletedAt).toBe("2026-12-27T15:00:00.000Z");
		expect(io.closed).toBe(true);
	});

	it("🔴 on a machine set up with the plan option, offers the plan behind its warning whatever the setting", async () => {
		const { env, instance } = planHome();
		// The agent's own setting is the key: the machine's option decides.
		writeFileSync(homePaths(instance).signInMethod, "apiKey\n");
		const io = terminal(["1", PLAN_CONFIRM_WORD]);
		const calls: string[][] = [];
		expect(
			await planStep(
				{ ...env, [PLUGIN_OPTIONS_ENV]: `x,${CLAUDE_PLAN_OPTION}` },
				io,
				async () => 0,
				true,
				calls,
			),
		).toBe(0);
		expect(io.lines.slice(0, MACHINE_PLAN_MENU_LINES.length)).toEqual([...MACHINE_PLAN_MENU_LINES]);
		expect(MACHINE_PLAN_MENU_LINES[1]).toContain("recommended");
		const warning = io.lines.indexOf(MACHINE_PLAN_WARNING_LINES[0]);
		expect(warning).toBeGreaterThan(0);
		expect(io.lines.slice(warning, warning + MACHINE_PLAN_WARNING_LINES.length)).toEqual([
			...MACHINE_PLAN_WARNING_LINES,
		]);
		expect(MACHINE_PLAN_WARNING_LINES.slice(0, -1)).toEqual(PLAN_WARNING_LINES.slice(0, -1));
		expect(calls.map((call) => call.slice(1, 4))).toEqual([["auth", "login", "--claudeai"]]);
		expect(hasPlanLogin(instance)).toBe(true);
		// Without its yes, nothing runs.
		const quiet: string[][] = [];
		await planStep(
			{ ...env, [PLUGIN_OPTIONS_ENV]: CLAUDE_PLAN_OPTION },
			terminal(["1", "no"]),
			async () => 0,
			true,
			quiet,
		);
		expect(quiet).toEqual([]);
	});

	it("🔴 offers the key again once the machine's option is gone, before the next start", async () => {
		const { env, instance } = planHome();
		writeFileSync(homePaths(instance).planByMachine, "");
		const io = terminal(["3"]);
		expect(await step(env, io)).toBe(SIGN_IN_EXIT.noTerminal);
		expect(io.lines.slice(0, MENU_LINES.length)).toEqual([...MENU_LINES]);
		expect(io.lines.join("\n")).not.toContain("Claude plan");
	});

	it("🔴 a home laid out with the machine's option offers the key once the option is gone", async () => {
		const { env } = scratch();
		const instance = {
			home: env[STEP_ENV.instanceHome] as string,
			dataDir: env[STEP_ENV.dataDir] as string,
		};
		layoutHome(instance, { pluginDir: PACKAGE, env: { [PLUGIN_OPTIONS_ENV]: CLAUDE_PLAN_OPTION } });
		const io = terminal(["3"]);
		expect(await step(env, io)).toBe(SIGN_IN_EXIT.noTerminal);
		expect(io.lines.slice(0, MENU_LINES.length)).toEqual([...MENU_LINES]);
	});

	it("🔴 lays a home with no settings file out as the machine's plan, from the step's own environment", async () => {
		const { env } = scratch();
		const instance = {
			home: env[STEP_ENV.instanceHome] as string,
			dataDir: env[STEP_ENV.dataDir] as string,
		};
		expect(existsSync(homePaths(instance).settingsFile)).toBe(false);
		await step({ ...env, [PLUGIN_OPTIONS_ENV]: CLAUDE_PLAN_OPTION }, terminal(["3"]));
		expect(readFileSync(homePaths(instance).signInMethod, "utf8").trim()).toBe("claudePlan");
		expect(existsSync(homePaths(instance).planByMachine)).toBe(true);
	});

	it("reads only the plan option's own word from the machine's options", async () => {
		const { env } = scratch();
		const io = terminal(["3"]);
		expect(await step({ ...env, [PLUGIN_OPTIONS_ENV]: "claude-plans,plan" }, io)).toBe(
			SIGN_IN_EXIT.noTerminal,
		);
		expect(io.lines.join("\n")).not.toContain("Claude plan");
	});

	it("runs no login unless the person types yes", async () => {
		const { env, instance } = planHome();
		const calls: string[][] = [];
		const io = terminal(["1", "y"]);
		expect(await planStep(env, io, async () => 0, true, calls)).toBe(0);
		expect(calls).toEqual([]);
		expect(io.lines).toEqual(expect.arrayContaining([...SKIP_LINES]));
		expect(hasPlanLogin(instance)).toBe(false);
		expect(await planStep(env, terminal(["1"]), async () => 0, true, calls)).toBe(
			SIGN_IN_EXIT.noTerminal,
		);
		expect(calls).toEqual([]);
	});

	it("fails when the login fails or the program does not hold it", async () => {
		const { env, instance } = planHome();
		expect(await planStep(env, terminal(["1", "yes"]), async () => 1, true)).toBe(
			SIGN_IN_EXIT.failed,
		);
		expect(await planStep(env, terminal(["1", "YES"]), async () => 0, false)).toBe(
			SIGN_IN_EXIT.failed,
		);
		expect(hasPlanLogin(instance)).toBe(false);
		expect(
			await planStep(env, terminal(["1", "yes"]), async () => SIGN_IN_EXIT.noTerminal, true),
		).toBe(SIGN_IN_EXIT.noTerminal);
	});

	it("never takes a key under the plan setting: no default, a skip, no key file", async () => {
		const { env, instance } = planHome();
		const io = terminal(["", "9", "2"]);
		expect(await planStep(env, io, pipeWriting(KEY, 0), true)).toBe(0);
		expect(io.lines).toContain("Choose a number from 1 to 2: ");
		expect(io.lines).toEqual(expect.arrayContaining([...SKIP_LINES]));
		expect(existsSync(homePaths(instance).apiKeyFile)).toBe(false);
		expect(hasPlanLogin(instance)).toBe(false);
	});
});

/**
 * Every program the pipe names by path is at that path on macOS AND Linux: no CI job
 * runs on a Mac, and `/bin/grep` (Linux only) failed every key sign-in there (#4107).
 */
describe("the pipe names only programs at the same path on macOS and Linux", () => {
	it("uses no other absolute program path", () => {
		const PORTABLE = ["/bin/mv", "/bin/rm", "/bin/stty", "/usr/bin/head", "/usr/bin/tr"];
		const named = [...SIGN_IN_PIPE_SCRIPT.matchAll(/\/(?:usr\/)?s?bin\/[a-z]+/g)].map((m) => m[0]);
		expect(named.length).toBeGreaterThan(0);
		expect(named.filter((path) => !PORTABLE.includes(path))).toEqual([]);
	});
});
