/**
 * The manifest's `signIn` step (#3387 requirements 1–5, 15, 16): `uffici sign-in` runs it
 * on the person's terminal. It offers every way Codex signs in, then runs the LOCKED
 * program's own `login` for the way chosen, with the terminal handed straight to it.
 *
 * 🔴 No Uffici process ever holds the credential (requirement 13). A browser or a device
 * code is Codex's own exchange on the terminal; a key or a token is pasted into one pipe
 * that system tools carry from the terminal to Codex (`SIGN_IN_PIPE_SCRIPT`): this step
 * starts it, then reads nothing until it ends, and never opens the file Codex writes.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readSignInRecord, writeSignInRecord } from "@uffici-for-acp/core/kit";
import { homePaths, layoutHome } from "./home.ts";
import { MACHINE_POLICY_SENTENCE, machinePolicy } from "./policy.ts";

/** The step's exit codes: each has its sentence in the manifest's `signIn.failures`. */
export const SIGN_IN_EXIT = { failed: 30, notByHand: 31, noTerminal: 32 } as const;

/** The variables the companion sets for the step: without them it was run by hand. */
export const STEP_ENV = {
	instanceHome: "UFFICI_INSTANCE_HOME",
	dataDir: "UFFICI_PLUGIN_DATA",
	localDisplay: "UFFICI_LOCAL_DISPLAY",
} as const;

/** EXACTLY the names a way's environment holds: the adapter's list less its own two. */
export const SIGN_IN_ENV_NAMES = ["PATH", "USER", "LANG", "CODEX_HOME", "HOME"] as const;

/**
 * 🔴 Every way names the store (#3642 review): the sign-in lands in `codex-home` even when
 * a `config.toml` there lacks the key, never in the system keychain, where the plugin's
 * sign-out and the uninstall never reach.
 */
export const FILE_STORE_ARGS = ["-c", "cli_auth_credentials_store=file"] as const;

/** One way Codex signs in: what the menu says, and the program's arguments. */
export interface SignInWay {
	readonly way: "browser" | "device_code" | "api_key" | "access_token";
	readonly label: string;
	readonly args: readonly string[];
	/** Read from standard input by Codex, through `SIGN_IN_PIPE_SCRIPT`. */
	readonly piped: boolean;
}

/** Every way, in the menu's order. The two piped flags appear nowhere else in the source. */
export const SIGN_IN_WAYS: readonly SignInWay[] = [
	{
		way: "browser",
		label: "ChatGPT, signing in in a browser on this machine",
		args: [...FILE_STORE_ARGS, "login"],
		piped: false,
	},
	{
		way: "device_code",
		label: "ChatGPT, with a code you enter in a browser on any device",
		args: [...FILE_STORE_ARGS, "login", "--device-auth"],
		piped: false,
	},
	{
		way: "api_key",
		label: "An OpenAI API key, pasted here",
		args: [...FILE_STORE_ARGS, "login", "--with-api-key"],
		piped: true,
	},
	{
		way: "access_token",
		label: "A Codex access token, pasted here",
		args: [...FILE_STORE_ARGS, "login", "--with-access-token"],
		piped: true,
	},
];

/** The way offered first when the person just presses Enter. */
export const DEFAULT_WAY = "device_code";

/**
 * 🔴 The pipe (requirement 15), byte for byte: echo off while the line is typed, the
 * terminal's mode restored on every exit, one line read by `head` and handed to Codex.
 * No terminal: `stty` fails and nothing is read (exit 32).
 */
export const SIGN_IN_PIPE_SCRIPT = `s=$(/bin/stty -g) || exit 32
trap '/bin/stty "$s"; printf "\\n" >&2' EXIT
trap 'exit 130' HUP INT TERM
/bin/stty -echo || exit 32
/usr/bin/head -n 1 | "$1" -c cli_auth_credentials_store=file login "$2"
`;

/** The one line this step prints before the pipe starts. */
export const PASTE_LINE = "Paste it and press Enter. Nothing is shown as you type.";

/** What `skip` prints. */
export const SKIP_LINES = [
	"Skipped. Run `uffici sign-in` to sign this agent in later.",
	"`uffici sign-in --print-command` prints the commands, to run them yourself.",
] as const;

/** The step's terminal: the menu's one question, and what it prints. */
export interface SignInIo {
	/** Prints one line. */
	write(line: string): void;
	/**
	 * Asks the menu's question; answers the line typed (empty for the default), or null
	 * when standard input ended first.
	 */
	ask(question: string): Promise<string | null>;
	/** 🔴 Closes the menu reader: nothing is read from standard input after this. */
	close(): void;
}

/** Starts one process with all three streams inherited; answers its exit status. */
export type InheritingSpawn = (
	argv: readonly string[],
	env: Readonly<Record<string, string>>,
) => Promise<number | null>;

export interface SignInOptions {
	readonly env: Readonly<Record<string, string | undefined>>;
	readonly pluginDir: string;
	readonly io: SignInIo;
	readonly spawn?: InheritingSpawn;
	/** Whether machine policy is present; this machine's in production. */
	readonly machinePolicy?: () => boolean;
	readonly now?: () => number;
	/** The operating system; this machine's in production. */
	readonly system?: NodeJS.Platform;
}

/**
 * The menu for this environment: `browser` only at a macOS machine's own desktop. On Linux
 * the way's environment carries no display variable, and whether Codex's login then opens
 * a browser or prints its address is not probed yet (#3387 requirement 16), so it is not
 * offered there; the device code is.
 */
export function offeredWays(
	env: Readonly<Record<string, string | undefined>>,
	system: NodeJS.Platform = process.platform,
): SignInWay[] {
	return SIGN_IN_WAYS.filter(
		(way) => way.way !== "browser" || (system === "darwin" && env[STEP_ENV.localDisplay] === "1"),
	);
}

/** A way's environment: EXACTLY `SIGN_IN_ENV_NAMES`, built from nothing. */
export function signInEnv(
	env: Readonly<Record<string, string | undefined>>,
	homes: { readonly codexHome: string; readonly osHome: string },
): Record<string, string> {
	const out: Record<string, string> = {};
	for (const name of ["PATH", "USER", "LANG"] as const) {
		const value = env[name];
		if (value !== undefined && value !== "") out[name] = value;
	}
	out.CODEX_HOME = homes.codexHome;
	out.HOME = homes.osHome;
	return out;
}

/** The menu, numbered, the default marked. */
function menu(ways: readonly SignInWay[]): string[] {
	return [
		"How should Codex sign in?",
		...ways.map(
			(way, index) =>
				`  ${index + 1}. ${way.label}${way.way === DEFAULT_WAY ? " (press Enter for this one)" : ""}`,
		),
		`  ${ways.length + 1}. Skip for now`,
	];
}

/** The choice for an answer: a way, `skip`, or undefined for an answer that is neither. */
function choose(answer: string, ways: readonly SignInWay[]): SignInWay | "skip" | undefined {
	const trimmed = answer.trim();
	if (trimmed === "") return ways.find((way) => way.way === DEFAULT_WAY);
	const index = Number.parseInt(trimmed, 10);
	if (String(index) !== trimmed) return undefined;
	if (index === ways.length + 1) return "skip";
	return ways[index - 1];
}

/** Runs `fn` with the interrupt signal ignored by this process: it reaches the way's. */
async function ignoringInterrupt<T>(fn: () => Promise<T>): Promise<T> {
	const ignore = () => {};
	process.on("SIGINT", ignore);
	try {
		return await fn();
	} finally {
		process.off("SIGINT", ignore);
	}
}

/** The production spawn: the terminal inherited on all three streams. */
export const inheritingSpawn: InheritingSpawn = (argv, env) =>
	new Promise((resolve) => {
		const [command, ...args] = argv;
		const child = spawn(command as string, args, { env: { ...env }, stdio: "inherit" });
		child.on("error", () => resolve(null));
		child.on("exit", (code) => resolve(code));
	});

/**
 * The step, against the program `program` (the locked program's path; no flag, variable
 * or file selects another). Answers the exit code.
 */
export async function signInStep(program: string, options: SignInOptions): Promise<number> {
	const { env, io } = options;
	const instanceHome = env[STEP_ENV.instanceHome];
	const dataDir = env[STEP_ENV.dataDir];
	if (
		instanceHome === undefined ||
		instanceHome === "" ||
		dataDir === undefined ||
		dataDir === ""
	) {
		io.close();
		return SIGN_IN_EXIT.notByHand;
	}
	const instance = { home: instanceHome, dataDir };
	const paths = homePaths(instance);
	// The home's first layout only: a configuration in place is the plugin's alone to write.
	if (!existsSync(paths.configFile)) {
		try {
			layoutHome(instance, { pluginDir: options.pluginDir });
		} catch {
			// A home the step cannot lay out is a failed sign-in, with its sentence (exit 30).
			io.close();
			return SIGN_IN_EXIT.failed;
		}
	}

	const ways = offeredWays(env, options.system);
	for (const line of menu(ways)) io.write(line);
	let answer = await io.ask("Choose a number: ");
	let choice = answer === null ? undefined : choose(answer, ways);
	while (answer !== null && choice === undefined) {
		answer = await io.ask(`Choose a number from 1 to ${ways.length + 1}: `);
		choice = answer === null ? undefined : choose(answer, ways);
	}
	if (answer === null || choice === undefined) {
		// Standard input ended before an answer: no person is at a terminal (exit 32).
		io.close();
		return SIGN_IN_EXIT.noTerminal;
	}
	// 🔴 From here on nothing reads standard input: the way's process has the terminal.
	io.close();

	let code = 0;
	if (choice === "skip") {
		for (const line of SKIP_LINES) io.write(line);
	} else {
		code = await runWay(program, choice, env, paths, options);
		if (code === 0) {
			// Requirement 10: the core's next pass finds the sign-in with no restart.
			const now = new Date((options.now ?? Date.now)()).toISOString();
			writeSignInRecord(dataDir, { ...readSignInRecord(dataDir), signInCompletedAt: now });
		}
	}
	if ((options.machinePolicy ?? (() => machinePolicy()))()) io.write(MACHINE_POLICY_SENTENCE);
	return code;
}

async function runWay(
	program: string,
	way: SignInWay,
	env: Readonly<Record<string, string | undefined>>,
	paths: { readonly codexHome: string; readonly osHome: string },
	options: SignInOptions,
): Promise<number> {
	const wayEnv = signInEnv(env, paths);
	const start = options.spawn ?? inheritingSpawn;
	if (way.piped) {
		options.io.write(PASTE_LINE);
		const flag = way.args.at(-1) as string;
		const status = await ignoringInterrupt(() =>
			start(["/bin/sh", "-c", SIGN_IN_PIPE_SCRIPT, "uffici-sign-in", program, flag], wayEnv),
		);
		if (status === 0) return 0;
		return status === SIGN_IN_EXIT.noTerminal ? SIGN_IN_EXIT.noTerminal : SIGN_IN_EXIT.failed;
	}
	const status = await ignoringInterrupt(() => start([program, ...way.args], wayEnv));
	return status === 0 ? 0 : SIGN_IN_EXIT.failed;
}
