/**
 * The sign-in step: an xAI API key pasted at the person's terminal goes through the shell
 * pipe into a 0600 file, read by nothing of Uffici's.
 */

import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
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

import { homePaths, SIGN_IN_METHOD_FILE } from "../src/home.ts";
import {
	type IssuerFetch,
	PLAN_DIR,
	PLAN_REFUSED_FILE,
	PLAN_SIGN_OUT_FAILED_FILE,
	planAuthFile,
	readPlanEntry,
} from "../src/plan-session.ts";
import { MACHINE_POLICY_SENTENCE } from "../src/policy.ts";
import {
	type InheritingSpawn,
	inheritingSpawn,
	LOGIN_HOME_DIR,
	MENU_LINES,
	NEXT_LOGIN_FILE,
	PASTE_LINE,
	PLAN_CONFIRM_WORD,
	PLAN_LOGIN_LINE,
	PLAN_MENU_LINES,
	PLAN_SIGN_OUT_FAILED_LINE,
	PLAN_WARNING_LINES,
	SIGN_IN_EXIT,
	SIGN_IN_PIPE_SCRIPT,
	type SignInIo,
	SKIP_LINES,
	STEP_ENV,
	signInStep,
} from "../src/sign-in.ts";

const PTY_RUN = fileURLToPath(new URL("../../codex/test/support/pty-run.py", import.meta.url));
const KEY = "xai-not-a-real-key";
const PACKAGE = fileURLToPath(new URL("..", import.meta.url));

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function scratch(): { root: string; env: Record<string, string> } {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "grok-sign-in-")));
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

const step = (
	env: Record<string, string>,
	io: SignInIo,
	spawn?: InheritingSpawn,
	policy = false,
	issuerFetch?: IssuerFetch,
) =>
	signInStep({
		env,
		pluginDir: PACKAGE,
		io,
		...(spawn === undefined ? {} : { spawn }),
		...(issuerFetch === undefined ? {} : { issuerFetch }),
		machinePolicy: () => policy,
		now: () => Date.parse("2026-12-27T15:00:00Z"),
	});

describe("the sign-in step", () => {
	it("refuses to run by hand, outside setup", async () => {
		const io = terminal([]);
		expect(await step({}, io)).toBe(SIGN_IN_EXIT.notByHand);
		expect(io.closed).toBe(true);
	});

	it("offers the key and a skip, never a plan's own sign-in", async () => {
		const { env } = scratch();
		const io = terminal(["2"]);
		expect(await step(env, io)).toBe(0);
		expect(io.lines.slice(0, 3)).toEqual([...MENU_LINES]);
		expect(io.lines).toEqual(expect.arrayContaining([...SKIP_LINES]));
		expect(JSON.stringify(MENU_LINES)).not.toMatch(/grok\.com|subscription|SuperGrok/);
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

	it("clears a plan's failed sign-out once a key works (#3972 review)", async () => {
		const { env } = scratch();
		const home = env[STEP_ENV.instanceHome] as string;
		mkdirSync(home, { recursive: true });
		writeFileSync(join(home, PLAN_SIGN_OUT_FAILED_FILE), "");
		expect(await step(env, terminal(["1"]), pipeWriting(KEY, 1))).toBe(SIGN_IN_EXIT.failed);
		expect(existsSync(join(home, PLAN_SIGN_OUT_FAILED_FILE))).toBe(true);
		const io = terminal(["1"]);
		expect(await step(env, io, pipeWriting(KEY, 0))).toBe(0);
		// 🔴 Told before it goes (#3972 review).
		expect(io.lines).toContain(PLAN_SIGN_OUT_FAILED_LINE);
		expect(existsSync(join(home, PLAN_SIGN_OUT_FAILED_FILE))).toBe(false);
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

/** An instance whose agent's Sign-in setting is a Grok plan. */
function planScratch(): { root: string; env: Record<string, string>; home: string } {
	const { root, env } = scratch();
	const home = env[STEP_ENV.instanceHome] as string;
	mkdirSync(home, { recursive: true });
	writeFileSync(join(home, SIGN_IN_METHOD_FILE), "grokPlan\n");
	return { root, env, home };
}

/** The program's login, writing a session as the real one would, and answering `status`. */
function loginWriting(
	session: boolean,
	status: number | null,
	refreshToken = "r",
	trusted = false,
) {
	const calls: { argv: readonly string[]; env: Readonly<Record<string, string>> }[] = [];
	const spawn: InheritingSpawn = async (argv, env) => {
		calls.push({ argv, env });
		if (session) {
			writeFileSync(
				env.GROK_AUTH_PATH as string,
				JSON.stringify({
					"https://auth.x.ai::u": {
						key: "a",
						auth_mode: "oidc",
						refresh_token: refreshToken,
						...(trusted ? { oidc_issuer: "https://auth.x.ai", oidc_client_id: "c" } : {}),
					},
				}),
			);
		}
		return status;
	};
	return { calls, spawn };
}

describe("🔴 the sign-in step, under a Grok plan", () => {
	it("offers the plan's login and a skip, never a key, and takes no Enter for the plan", async () => {
		const { env } = planScratch();
		const io = terminal(["", "2"]);
		expect(await step(env, io)).toBe(0);
		expect(io.lines.slice(0, PLAN_MENU_LINES.length)).toEqual([...PLAN_MENU_LINES]);
		expect(io.lines).not.toContain(PASTE_LINE);
		expect(io.lines).toEqual(expect.arrayContaining([...SKIP_LINES]));
	});

	it("shows the warning and skips unless the person types yes in full", async () => {
		for (const answer of ["y", "no", ""]) {
			const { env } = planScratch();
			const login = loginWriting(true, 0);
			const io = terminal(["1", answer]);
			expect(await step(env, io, login.spawn)).toBe(0);
			expect(io.lines).toEqual(expect.arrayContaining([...PLAN_WARNING_LINES]));
			expect(io.lines).toEqual(expect.arrayContaining([...SKIP_LINES]));
			expect(login.calls).toEqual([]);
		}
		const { env } = planScratch();
		expect(await step(env, terminal(["1"]))).toBe(SIGN_IN_EXIT.noTerminal);
	});

	it("runs the program's device login into the plan's file, outside every program home", async () => {
		const { env, home } = planScratch();
		writeFileSync(join(home, PLAN_REFUSED_FILE), "");
		writeFileSync(join(home, PLAN_SIGN_OUT_FAILED_FILE), "");
		const login = loginWriting(true, 0);
		const io = terminal(["1", ` ${PLAN_CONFIRM_WORD.toUpperCase()} `]);
		expect(await step(env, io, login.spawn)).toBe(0);
		expect(io.lines).toContain(PLAN_LOGIN_LINE);
		// The earlier failed revoke is told before its marker goes.
		expect(io.lines).toContain(PLAN_SIGN_OUT_FAILED_LINE);
		expect(login.calls).toHaveLength(1);
		const call = login.calls[0] as (typeof login.calls)[number];
		expect(call.argv.slice(1)).toEqual(["--no-auto-update", "login", "--device-auth"]);
		expect(call.argv[0]).toBe(join(PACKAGE, "program", "grok"));
		expect(call.env).toEqual({
			HOME: homePaths({ home, dataDir: "" }).osHome,
			GROK_HOME: join(home, "grok-plan", LOGIN_HOME_DIR),
			GROK_AUTH_PATH: join(home, PLAN_DIR, NEXT_LOGIN_FILE),
			PATH: "/usr/bin:/bin",
		});
		expect(readPlanEntry(planAuthFile(home))?.fields.refresh_token).toBe("r");
		expect(existsSync(join(home, PLAN_DIR, NEXT_LOGIN_FILE))).toBe(false);
		expect(statSync(join(home, "grok-plan", LOGIN_HOME_DIR)).mode & 0o777).toBe(0o700);
		expect(existsSync(join(home, PLAN_REFUSED_FILE))).toBe(false);
		expect(existsSync(join(home, PLAN_SIGN_OUT_FAILED_FILE))).toBe(false);
		expect(readSignInRecord(env[STEP_ENV.dataDir] as string).signInCompletedAt).toBe(
			"2026-12-27T15:00:00.000Z",
		);
	});

	it("🔴 ends the earlier session at xAI only once the new login is there (#3972 review)", async () => {
		const { env, home } = planScratch();
		mkdirSync(join(home, PLAN_DIR), { recursive: true });
		const old = {
			"https://auth.x.ai::u": {
				key: "a",
				auth_mode: "oidc",
				refresh_token: "old",
				oidc_issuer: "https://auth.x.ai",
				oidc_client_id: "c",
			},
		};
		writeFileSync(planAuthFile(home), JSON.stringify(old));
		const revoked: string[] = [];
		const fetch: IssuerFetch = async (url, init) => {
			revoked.push(`${url} ${String(init.body)}`);
			return new Response(null, { status: 200 });
		};
		// A failed login keeps the earlier session as it was, never revoked.
		expect(
			await step(env, terminal(["1", "yes"]), loginWriting(false, 1).spawn, false, fetch),
		).toBe(SIGN_IN_EXIT.failed);
		expect(revoked).toEqual([]);
		expect(readPlanEntry(planAuthFile(home))?.fields.refresh_token).toBe("old");
		// A new login revokes the earlier session's refresh token, then takes the file.
		expect(
			await step(env, terminal(["1", "yes"]), loginWriting(true, 0, "new").spawn, false, fetch),
		).toBe(0);
		expect(revoked).toHaveLength(1);
		expect(revoked[0]).toContain("https://auth.x.ai/oauth2/revoke");
		expect(revoked[0]).toContain("token=old");
		expect(readPlanEntry(planAuthFile(home))?.fields.refresh_token).toBe("new");
	});

	it("🔴 revokes a login that wrote its session and then failed (#3972 review)", async () => {
		const { env, home } = planScratch();
		const revoked: string[] = [];
		const fetch: IssuerFetch = async (_url, init) => {
			revoked.push(String(init.body));
			return new Response(null, { status: 200 });
		};
		const io = terminal(["1", "yes"]);
		expect(await step(env, io, loginWriting(true, 1, "half", true).spawn, false, fetch)).toBe(
			SIGN_IN_EXIT.failed,
		);
		expect(revoked).toHaveLength(1);
		expect(revoked[0]).toContain("token=half");
		expect(existsSync(join(home, PLAN_DIR, NEXT_LOGIN_FILE))).toBe(false);
		expect(io.lines).not.toContain(PLAN_SIGN_OUT_FAILED_LINE);
	});

	it("🔴 revokes a leftover login before the new login starts (#3972 review)", async () => {
		const { env, home } = planScratch();
		mkdirSync(join(home, PLAN_DIR), { recursive: true });
		writeFileSync(
			join(home, PLAN_DIR, NEXT_LOGIN_FILE),
			JSON.stringify({
				"https://auth.x.ai::u": {
					key: "a",
					auth_mode: "oidc",
					refresh_token: "left",
					oidc_issuer: "https://auth.x.ai",
					oidc_client_id: "c",
				},
			}),
		);
		const order: string[] = [];
		const fetch: IssuerFetch = async (_url, init) => {
			order.push(`revoke ${String(init.body)}`);
			return new Response(null, { status: 200 });
		};
		const login = loginWriting(true, 0, "new");
		const spawn: InheritingSpawn = async (argv, environment) => {
			order.push("login");
			return login.spawn(argv, environment);
		};
		expect(await step(env, terminal(["1", "yes"]), spawn, false, fetch)).toBe(0);
		expect(order[0]).toContain("token=left");
		expect(order[1]).toBe("login");
		expect(readPlanEntry(planAuthFile(home))?.fields.refresh_token).toBe("new");
	});

	it("🔴 tells the person when xAI would not end the earlier session (#3972 review)", async () => {
		const { env, home } = planScratch();
		mkdirSync(join(home, PLAN_DIR), { recursive: true });
		writeFileSync(
			planAuthFile(home),
			JSON.stringify({
				"https://auth.x.ai::u": {
					key: "a",
					auth_mode: "oidc",
					refresh_token: "old",
					oidc_issuer: "https://auth.x.ai",
					oidc_client_id: "c",
				},
			}),
		);
		const fetch: IssuerFetch = async () => new Response(null, { status: 503 });
		const io = terminal(["1", "yes"]);
		expect(await step(env, io, loginWriting(true, 0, "new").spawn, false, fetch)).toBe(0);
		expect(io.lines).toContain(PLAN_SIGN_OUT_FAILED_LINE);
		expect(readPlanEntry(planAuthFile(home))?.fields.refresh_token).toBe("new");
	});

	it("fails a login that failed or left no session, and says when there is no terminal", async () => {
		for (const [session, status, code] of [
			[false, 0, SIGN_IN_EXIT.failed],
			[true, 1, SIGN_IN_EXIT.failed],
			[false, null, SIGN_IN_EXIT.failed],
			[false, 32, SIGN_IN_EXIT.noTerminal],
		] as const) {
			const { env } = planScratch();
			const { PATH: _path, ...noPath } = env;
			const login = loginWriting(session, status);
			expect(await step(noPath, terminal(["1", "yes"]), login.spawn)).toBe(code);
			expect(login.calls[0]?.env.PATH).toBeUndefined();
			expect(readSignInRecord(env[STEP_ENV.dataDir] as string).signInCompletedAt).toBeUndefined();
		}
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
