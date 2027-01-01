/**
 * The sign-in step (#3387 requirements 1–5, 15, 16), against a scripted stand-in for
 * Codex's program that records its arguments, its environment and its standard input.
 * No credential and no real sign-in: the "secrets" are markers.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readSignInRecord, SIGN_IN_RECORD_FILE } from "@uffici-for-acp/core/kit";
import { CUT_MARK, MENU_LINE_MAX_BYTES } from "@uffici-for-acp/core/menu-line";
import { describe, expect, it } from "vitest";
import { homePaths } from "../src/home.ts";
import { MACHINE_POLICY_SENTENCE } from "../src/policy.ts";
import {
	FILE_STORE_ARGS,
	inheritingSpawn,
	PASTE_LINE,
	SIGN_IN_ENV_NAMES,
	SIGN_IN_EXIT,
	SIGN_IN_PIPE_SCRIPT,
	SIGN_IN_WAYS,
	type SignInIo,
	SKIP_LINES,
	signInStep,
} from "../src/sign-in.ts";
import { makeRig } from "./support/plugin-dir.ts";

const SECRET = "SECRET-MARKER-7f3a"; // gitleaks:allow — a marker, never a credential
const ACCOUNT = "ACCOUNT-MARKER-1c9e";
const DEVICE_CODE = "DEVICE-CODE-MARKER-5b2d";
const PTY_RUN = fileURLToPath(new URL("./support/pty-run.py", import.meta.url));

/** A stand-in for Codex's program: records argv, environment and (for a pipe) its input. */
function standIn(dir: string, exit = 0): { program: string; record: string } {
	const record = join(dir, "record");
	const program = join(dir, "codex-stand-in");
	writeFileSync(
		program,
		[
			"#!/bin/sh",
			`printf '%s\\n' "$@" > '${record}.argv'`,
			`env > '${record}.env'`,
			`case "$*" in *--with-api-key|*--with-access-token) /bin/cat > '${record}.stdin' ;; esac`,
			`echo '${ACCOUNT}'`,
			`echo '${DEVICE_CODE}'`,
			`exit ${exit}`,
			"",
		].join("\n"),
	);
	chmodSync(program, 0o755);
	return { program, record };
}

interface FakeIo extends SignInIo {
	readonly lines: string[];
	readonly asked: string[];
	closedBeforeSpawn: boolean | undefined;
	closed: boolean;
}

function fakeIo(answers: (string | null)[]): FakeIo {
	const io: FakeIo = {
		lines: [],
		asked: [],
		closed: false,
		closedBeforeSpawn: undefined,
		write: (line) => io.lines.push(line),
		ask: async (question) => {
			// 🔴 No read after the menu reader closed.
			if (io.closed) throw new Error("read after close");
			io.asked.push(question);
			const answer = answers.shift();
			return answer === undefined ? "" : answer;
		},
		close: () => {
			io.closed = true;
		},
	};
	return io;
}

async function stepRig() {
	const rig = await makeRig();
	const dir = mkdtempSync(join(tmpdir(), "sign-in-step-"));
	return {
		rig,
		dir,
		env: {
			UFFICI_INSTANCE_HOME: rig.instance.home,
			UFFICI_PLUGIN_DATA: rig.instance.dataDir,
			PATH: "/usr/bin:/bin",
			LANG: "C",
			OPENAI_API_KEY: "should-never-reach-codex", // gitleaks:allow — a fixture: no way may carry it
		} as Record<string, string>,
	};
}

/** A hash over every file under `dir`: names, modes and bytes. */
function treeHash(dir: string): string {
	const hash = createHash("sha256");
	const walk = (path: string) => {
		for (const name of readdirSync(path).sort()) {
			const full = join(path, name);
			const stat = statSync(full);
			hash.update(`${full}:${stat.mode}\n`);
			if (stat.isDirectory()) walk(full);
			else hash.update(readFileSync(full));
		}
	};
	walk(dir);
	return hash.digest("hex");
}

/** Every file's text under `dir`, joined. */
function everything(dir: string): string {
	if (!existsSync(dir)) return "";
	let out = "";
	for (const name of readdirSync(dir, { recursive: true }) as string[]) {
		const full = join(dir, name);
		if (statSync(full).isFile()) out += readFileSync(full, "utf8");
	}
	return out;
}

describe("the sign-in step", () => {
	it("🔴 run by hand, without the companion's two variables, exits 31 and creates nothing", async () => {
		const dir = mkdtempSync(join(tmpdir(), "sign-in-hand-"));
		const io = fakeIo([]);
		let spawned = false;
		for (const env of [{}, { UFFICI_INSTANCE_HOME: join(dir, "home") }]) {
			expect(
				await signInStep("/nonexistent", {
					env,
					pluginDir: dir,
					io,
					spawn: async () => {
						spawned = true;
						return 0;
					},
				}),
			).toBe(SIGN_IN_EXIT.notByHand);
		}
		expect(spawned).toBe(false);
		expect(readdirSync(dir)).toEqual([]);
		expect(io.asked).toEqual([]);
	});

	it("🔴 runs the device code by default with exactly the five names, records the completion, and keeps the markers out of the data", async () => {
		const { rig, dir, env } = await stepRig();
		const { program, record } = standIn(dir);
		const io = fakeIo([""]);
		const code = await signInStep(program, {
			env,
			pluginDir: rig.pluginDir,
			io,
			spawn: async (argv, wayEnv) => {
				io.closedBeforeSpawn = io.closed;
				return inheritingSpawn(argv, wayEnv);
			},
			machinePolicy: () => false,
			now: () => Date.parse("2026-12-13T10:00:00Z"),
		});
		expect(code).toBe(0);
		expect(io.closedBeforeSpawn).toBe(true);
		expect(readFileSync(`${record}.argv`, "utf8")).toBe(
			"-c\ncli_auth_credentials_store=file\nlogin\n--device-auth\n",
		);
		const names = readFileSync(`${record}.env`, "utf8")
			.split("\n")
			.filter((line) => line.includes("="))
			.map((line) => line.split("=")[0] ?? "");
		// `sh` itself adds PWD, SHLVL and `_`; every other name is the step's.
		expect(names.filter((name) => !["PWD", "SHLVL", "_"].includes(name)).sort()).toEqual(
			[...SIGN_IN_ENV_NAMES].filter((name) => name !== "USER").sort(),
		);
		const paths = homePaths(rig.instance);
		expect(readFileSync(`${record}.env`, "utf8")).toContain(`CODEX_HOME=${paths.codexHome}\n`);
		expect(readFileSync(`${record}.env`, "utf8")).toContain(`HOME=${paths.osHome}\n`);
		expect(readSignInRecord(rig.instance.dataDir).signInCompletedAt).toBe(
			"2026-12-13T10:00:00.000Z",
		);
		// The program's own output went to the terminal only.
		const data = everything(rig.instance.dataDir);
		for (const marker of [ACCOUNT, DEVICE_CODE]) expect(data).not.toContain(marker);
		expect(io.lines.join("\n")).not.toContain(ACCOUNT);
	});

	it("maps a way that fails to exit 30, writes no completion, and runs again on the same home", async () => {
		const { rig, dir, env } = await stepRig();
		const failing = standIn(join(dir), 1);
		expect(
			await signInStep(failing.program, {
				env,
				pluginDir: rig.pluginDir,
				io: fakeIo(["1"]),
				spawn: inheritingSpawn,
				machinePolicy: () => false,
			}),
		).toBe(SIGN_IN_EXIT.failed);
		expect(existsSync(join(rig.instance.dataDir, SIGN_IN_RECORD_FILE))).toBe(false);
		const ok = standIn(mkdtempSync(join(tmpdir(), "sign-in-again-")));
		const options = {
			env,
			pluginDir: rig.pluginDir,
			spawn: inheritingSpawn,
			machinePolicy: () => false,
		};
		expect(await signInStep(ok.program, { ...options, io: fakeIo(["1"]) })).toBe(0);
		expect(await signInStep(ok.program, { ...options, io: fakeIo(["1"]) })).toBe(0);
	});

	it("🔴 lays the home out with the defaults only when it has no configuration, and writes nothing in a home that has one", async () => {
		const { rig, env } = await stepRig();
		const paths = homePaths(rig.instance);
		expect(existsSync(paths.configFile)).toBe(false);
		const run = () =>
			signInStep("/nonexistent", {
				env,
				pluginDir: rig.pluginDir,
				io: fakeIo([String(SIGN_IN_WAYS.length)]),
				spawn: async () => 0,
				machinePolicy: () => false,
			});
		expect(await run()).toBe(0);
		expect(existsSync(paths.configFile)).toBe(true);
		const before = treeHash(paths.codexHome);
		const home = treeHash(rig.instance.home);
		expect(await run()).toBe(0);
		expect(treeHash(paths.codexHome)).toBe(before);
		expect(treeHash(rig.instance.home)).toBe(home);
	});

	it("offers the browser only at a macOS machine's own desktop, and skip runs nothing", async () => {
		const { rig, env } = await stepRig();
		let spawned = 0;
		const options = {
			pluginDir: rig.pluginDir,
			spawn: async () => {
				spawned += 1;
				return 0;
			},
			machinePolicy: () => false,
			system: "darwin" as const,
		};
		const without = fakeIo(["4"]);
		expect(await signInStep("/p", { ...options, env, io: without })).toBe(0);
		expect(without.lines.join("\n")).not.toMatch(/browser on this machine/);
		// Three ways and skip: 4 is skip.
		expect(without.lines.slice(-SKIP_LINES.length)).toEqual([...SKIP_LINES]);
		expect(without.lines.join("\n")).not.toMatch(/model/i);
		const withDisplay = fakeIo(["5"]);
		expect(
			await signInStep("/p", {
				...options,
				env: { ...env, UFFICI_LOCAL_DISPLAY: "1" },
				io: withDisplay,
			}),
		).toBe(0);
		expect(withDisplay.lines[1]).toMatch(/1\. ChatGPT, signing in in a browser on this machine/);
		expect(withDisplay.lines.slice(-SKIP_LINES.length)).toEqual([...SKIP_LINES]);
		// Linux, even at its desktop: the way's environment has no display (#3642 review).
		const linux = fakeIo(["4"]);
		expect(
			await signInStep("/p", {
				...options,
				system: "linux",
				env: { ...env, UFFICI_LOCAL_DISPLAY: "1" },
				io: linux,
			}),
		).toBe(0);
		expect(linux.lines.join("\n")).not.toMatch(/browser on this machine/);
		expect(spawned).toBe(0);
	});

	it("exits 30, with no menu and nothing run, when the home cannot be laid out", async () => {
		const { rig, env } = await stepRig();
		const io = fakeIo([""]);
		let spawned = 0;
		const code = await signInStep("/p", {
			env: { ...env, UFFICI_INSTANCE_HOME: join(rig.instance.home, "not-the-instance-place") },
			pluginDir: rig.pluginDir,
			io,
			spawn: async () => {
				spawned += 1;
				return 0;
			},
			machinePolicy: () => false,
		});
		expect(code).toBe(SIGN_IN_EXIT.failed);
		expect([spawned, io.asked.length, io.closed]).toEqual([0, 0, true]);
	});

	it("🔴 exits 32 and runs nothing when standard input ends before an answer, or after an invalid one", async () => {
		const { rig, env } = await stepRig();
		for (const answers of [[null], ["seven", null]]) {
			let spawned = 0;
			const io = fakeIo(answers);
			const code = await signInStep("/p", {
				env,
				pluginDir: rig.pluginDir,
				io,
				spawn: async () => {
					spawned += 1;
					return 0;
				},
				machinePolicy: () => false,
			});
			expect(code).toBe(SIGN_IN_EXIT.noTerminal);
			expect(spawned).toBe(0);
			expect(io.closed).toBe(true);
			expect(existsSync(join(rig.instance.dataDir, SIGN_IN_RECORD_FILE))).toBe(false);
		}
	});

	it("🔴 asks again for an answer the menu reader cut at its cap, never reading it as the number it starts with", async () => {
		const { rig, env } = await stepRig();
		const io = fakeIo([`1${" ".repeat(MENU_LINE_MAX_BYTES - 1)}${CUT_MARK}`, "4"]);
		let spawned = 0;
		const code = await signInStep("/p", {
			env,
			pluginDir: rig.pluginDir,
			io,
			spawn: async () => {
				spawned += 1;
				return 0;
			},
			machinePolicy: () => false,
		});
		expect([code, spawned, io.asked.length]).toEqual([0, 0, 2]);
	});

	it("asks again for an answer that is no number on the menu", async () => {
		const { rig, env } = await stepRig();
		const io = fakeIo(["seven", "9", "0", "4"]);
		expect(
			await signInStep("/p", {
				env,
				pluginDir: rig.pluginDir,
				io,
				spawn: async () => 0,
				machinePolicy: () => false,
			}),
		).toBe(0);
		expect(io.asked).toHaveLength(4);
	});

	it("prints the machine policy's sentence at the end, read after the way ran", async () => {
		const { rig, env } = await stepRig();
		let calls = 0;
		const policy = () => {
			calls += 1;
			return calls === 2;
		};
		const first = fakeIo(["1"]);
		await signInStep("/p", {
			env,
			pluginDir: rig.pluginDir,
			io: first,
			spawn: async () => 0,
			machinePolicy: policy,
		});
		expect(first.lines).not.toContain(MACHINE_POLICY_SENTENCE);
		const second = fakeIo(["1"]);
		await signInStep("/p", {
			env,
			pluginDir: rig.pluginDir,
			io: second,
			spawn: async () => 0,
			machinePolicy: policy,
		});
		expect(second.lines.at(-1)).toBe(MACHINE_POLICY_SENTENCE);
	});

	it("🔴 starts exactly the pipe for a key or a token, after its one line, with the menu reader closed", async () => {
		for (const [answer, flag] of [
			["2", "--with-api-key"],
			["3", "--with-access-token"],
		] as const) {
			const { rig, env } = await stepRig();
			const io = fakeIo([answer]);
			const started: { argv: readonly string[]; env: Readonly<Record<string, string>> }[] = [];
			const code = await signInStep("/locked/codex", {
				env,
				pluginDir: rig.pluginDir,
				io,
				spawn: async (argv, wayEnv) => {
					io.closedBeforeSpawn = io.closed;
					started.push({ argv, env: wayEnv });
					return 0;
				},
				machinePolicy: () => false,
			});
			expect(code).toBe(0);
			expect(io.closedBeforeSpawn).toBe(true);
			expect(io.lines.at(-1)).toBe(PASTE_LINE);
			expect(started).toEqual([
				{
					argv: ["/bin/sh", "-c", SIGN_IN_PIPE_SCRIPT, "uffici-sign-in", "/locked/codex", flag],
					env: {
						PATH: "/usr/bin:/bin",
						LANG: "C",
						CODEX_HOME: homePaths(rig.instance).codexHome,
						HOME: homePaths(rig.instance).osHome,
					},
				},
			]);
		}
	});

	it("maps the pipe's no-terminal exit to 32 and an interrupt to 30", async () => {
		const { rig, env } = await stepRig();
		for (const [status, expected] of [
			[32, SIGN_IN_EXIT.noTerminal],
			[130, SIGN_IN_EXIT.failed],
			[null, SIGN_IN_EXIT.failed],
		] as const) {
			expect(
				await signInStep("/p", {
					env,
					pluginDir: rig.pluginDir,
					io: fakeIo(["2"]),
					spawn: async () => status,
					machinePolicy: () => false,
				}),
			).toBe(expected);
		}
	});

	it("🔴 with standard input a pipe, not a terminal, the pipe exits 32 and the program never runs", async () => {
		const { rig, dir, env } = await stepRig();
		const { program, record } = standIn(dir);
		const code = await signInStep(program, {
			env,
			pluginDir: rig.pluginDir,
			io: fakeIo(["2"]),
			// The way's process gets a pipe on standard input: no terminal.
			spawn: async (argv, wayEnv) =>
				spawnSync(argv[0] as string, argv.slice(1), { env: { ...wayEnv }, input: `${SECRET}\n` })
					.status,
			machinePolicy: () => false,
		});
		expect(code).toBe(SIGN_IN_EXIT.noTerminal);
		expect(existsSync(`${record}.argv`)).toBe(false);
	});
});

/**
 * The session's own shell on the terminal: it reads the terminal's mode before and after
 * running the pipe script exactly as the step starts it. Measured inside the session,
 * since the terminal is reset when its session ends. Its INT handler is reset in the
 * child, so the script's own interrupt trap is the one that runs.
 */
const SESSION =
	'trap ":" INT; /bin/stty -g > "$0.before"; /bin/sh -c "$PIPE_SCRIPT" uffici-sign-in "$1" "$2"; s=$?; /bin/stty -g > "$0.after"; exit $s';

/** Runs the pipe script on a fresh pseudo-terminal, typing `send`. */
function onTerminal(program: string, flag: string, send: [number, string][]) {
	const modes = join(mkdtempSync(join(tmpdir(), "sign-in-modes-")), "mode");
	const answer = spawnSync(
		"python3",
		[
			PTY_RUN,
			JSON.stringify({
				argv: ["/bin/sh", "-c", SESSION, modes, program, flag],
				env: { PATH: "/usr/bin:/bin", LANG: "C", PIPE_SCRIPT: SIGN_IN_PIPE_SCRIPT },
				send,
			}),
		],
		{ encoding: "utf8", timeout: 30_000 },
	);
	if (answer.status !== 0) throw new Error(`the terminal helper failed: ${answer.stderr}`);
	const run = JSON.parse(answer.stdout) as { exit: number; seen: string };
	return {
		...run,
		before: readFileSync(`${modes}.before`, "utf8"),
		after: readFileSync(`${modes}.after`, "utf8"),
	};
}

describe("🔴 the pipe, on a pseudo-terminal (#3387 requirement 15)", () => {
	it("carries the pasted line to the program exactly, never echoes it, and restores the terminal", () => {
		for (const flag of ["--with-api-key", "--with-access-token"]) {
			const dir = mkdtempSync(join(tmpdir(), "sign-in-pty-"));
			const { program, record } = standIn(dir);
			const run = onTerminal(program, flag, [[0.5, `${SECRET}\nafter-the-line\n`]]);
			expect(run.exit).toBe(0);
			expect(readFileSync(`${record}.stdin`, "utf8")).toBe(`${SECRET}\n`);
			expect(readFileSync(`${record}.argv`, "utf8")).toBe(
				`-c\ncli_auth_credentials_store=file\nlogin\n${flag}\n`,
			);
			expect(run.seen).not.toContain(SECRET);
			expect(run.after).toBe(run.before);
			// The secret is in no argv and no environment the program saw.
			expect(readFileSync(`${record}.env`, "utf8")).not.toContain(SECRET);
		}
	});

	it("restores the terminal after the program fails and after an interrupt mid-line", () => {
		const dir = mkdtempSync(join(tmpdir(), "sign-in-pty-fail-"));
		const failing = standIn(dir, 1);
		const failed = onTerminal(failing.program, "--with-api-key", [[0.5, `${SECRET}\n`]]);
		expect(failed.exit).toBe(1);
		expect(failed.after).toBe(failed.before);
		const interrupted = standIn(mkdtempSync(join(tmpdir(), "sign-in-pty-int-")));
		const run = onTerminal(interrupted.program, "--with-api-key", [
			[0.5, "SECRET-HALF"],
			[0.3, "\u0003"],
		]);
		expect(run.exit).toBe(130);
		expect(run.after).toBe(run.before);
		expect(run.seen).not.toContain("SECRET-HALF");
	});
});

describe("🔴 the step's source (#3387 requirement 3, 13)", () => {
	const SOURCE_DIR = fileURLToPath(new URL("../src", import.meta.url));
	const sources = (readdirSync(SOURCE_DIR, { recursive: true }) as string[])
		.filter((name) => name.endsWith(".ts"))
		.map((name) => ({ name, text: readFileSync(join(SOURCE_DIR, name), "utf8") }));

	it("names the two piped flags only in SIGN_IN_WAYS", () => {
		expect(sources.length).toBeGreaterThan(20);
		for (const { name, text } of sources) {
			const count = (text.match(/--with-api-key|--with-access-token/g) ?? []).length;
			expect([name, count]).toEqual([name, name === "sign-in.ts" ? 2 : 0]);
		}
	});

	it("holds the pipe script byte for byte, reads no KEY or TOKEN variable, and lets nothing select the program", () => {
		expect(SIGN_IN_PIPE_SCRIPT).toBe(
			[
				"s=$(/bin/stty -g) || exit 32",
				`trap '/bin/stty "$s"; printf "\\n" >&2' EXIT`,
				"trap 'exit 130' HUP INT TERM",
				"/bin/stty -echo || exit 32",
				'/usr/bin/head -n 1 | "$1" -c cli_auth_credentials_store=file login "$2"',
				"",
			].join("\n"),
		);
		const step = readFileSync(join(SOURCE_DIR, "sign-in.ts"), "utf8");
		const entry = readFileSync(join(SOURCE_DIR, "bin", "sign-in.ts"), "utf8");
		for (const text of [step, entry]) {
			expect(text).not.toMatch(/env\[[^\]]*(KEY|TOKEN)/);
			expect(text).not.toMatch(/process\.env\.[A-Z_]*(KEY|TOKEN)/);
			expect(text).not.toMatch(/stdio: \[|stdio: "pipe"|"ignore"/);
		}
		// 🔴 Every way names the file store: never the system keychain (#3642 review).
		expect(FILE_STORE_ARGS).toEqual(["-c", "cli_auth_credentials_store=file"]);
		for (const way of SIGN_IN_WAYS) {
			expect(way.args.slice(0, 3)).toEqual([...FILE_STORE_ARGS, "login"]);
		}
		// The entry never opens process.stdin: its reader stops at the menu's newline.
		expect(entry).not.toMatch(/process\.stdin|readline/);
		// The entry binds the program to the locked one: no flag, variable or file picks another.
		expect(entry).toMatch(/signInStep\(programPath\(pluginDirectory\(import\.meta\.url\)\)/);
		expect(entry).not.toMatch(/process\.argv/);
		expect(step).toMatch(/stdio: "inherit"/);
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
