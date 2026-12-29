/**
 * The `sign-in.js` step: an xAI API key, pasted at the person's own terminal, goes
 * through a shell pipe straight into a 0600 file in the instance home. No Uffici process
 * reads, holds or passes it: the menu reads its answer up to its newline and never past
 * it, and from the paste on the terminal belongs to the pipe alone. Each program process's
 * launch shell reads the file into that process's own environment.
 */

import { spawn } from "node:child_process";
import { existsSync, lstatSync } from "node:fs";
import { readSignInRecord, writeSignInRecord } from "@uffici-for-acp/core/kit";
import { homePaths, layoutHome } from "./home.ts";
import { MACHINE_POLICY_SENTENCE, machinePolicy } from "./policy.ts";

export const SIGN_IN_EXIT = { failed: 30, notByHand: 31, noTerminal: 32 } as const;

export const STEP_ENV = {
	instanceHome: "UFFICI_INSTANCE_HOME",
	dataDir: "UFFICI_PLUGIN_DATA",
} as const;

/**
 * 🔴 The pipe: echo off, one line, written by `head` into the file with the umask that
 * keeps it the owner's alone. A line with nothing but blanks leaves no file and fails.
 */
export const SIGN_IN_PIPE_SCRIPT = `s=$(/bin/stty -g) || exit 32
trap '/bin/stty "$s"; printf "\\n" >&2' EXIT
trap 'exit 130' HUP INT TERM
/bin/stty -echo || exit 32
umask 077
/usr/bin/head -n 1 > "$1.new" || exit 30
/bin/grep -q '[^[:space:]]' "$1.new" || { /bin/rm -f "$1.new"; exit 30; }
/bin/mv -f "$1.new" "$1"
`;

export const MENU_LINES = [
	"How should this agent sign in?",
	"  1. An xAI API key, pasted here (press Enter for this one)",
	"  2. Skip for now",
] as const;

export const PASTE_LINE = "Paste it and press Enter. Nothing is shown as you type.";

export const SKIP_LINES = [
	"Skipped. Run `uffici sign-in` to sign this agent in later.",
	"`uffici sign-in --print-command` prints the command, to run it yourself.",
] as const;

export interface SignInIo {
	write(line: string): void;
	ask(question: string): Promise<string | null>;
	close(): void;
}

export type InheritingSpawn = (
	argv: readonly string[],
	env: Readonly<Record<string, string>>,
) => Promise<number | null>;

export interface SignInOptions {
	readonly env: Readonly<Record<string, string | undefined>>;
	readonly pluginDir: string;
	readonly io: SignInIo;
	readonly spawn?: InheritingSpawn;
	readonly machinePolicy?: () => boolean;
	readonly now?: () => number;
}

type Choice = "key" | "skip";

function choose(answer: string): Choice | undefined {
	const trimmed = answer.trim();
	if (trimmed === "" || trimmed === "1") return "key";
	return trimmed === "2" ? "skip" : undefined;
}

async function ignoringInterrupt<T>(fn: () => Promise<T>): Promise<T> {
	const ignore = () => {};
	process.on("SIGINT", ignore);
	try {
		return await fn();
	} finally {
		process.off("SIGINT", ignore);
	}
}

export const inheritingSpawn: InheritingSpawn = (argv, env) =>
	new Promise((resolve) => {
		const [command, ...args] = argv;
		const child = spawn(command as string, args, { env: { ...env }, stdio: "inherit" });
		child.on("error", () => resolve(null));
		child.on("exit", (code) => resolve(code));
	});

export async function signInStep(options: SignInOptions): Promise<number> {
	const { env, io } = options;
	const instanceHome = env[STEP_ENV.instanceHome];
	const dataDir = env[STEP_ENV.dataDir];
	if (!instanceHome || !dataDir) {
		io.close();
		return SIGN_IN_EXIT.notByHand;
	}
	const instance = { home: instanceHome, dataDir };
	const paths = homePaths(instance);
	if (!existsSync(paths.template)) {
		try {
			layoutHome(instance, { pluginDir: options.pluginDir });
		} catch {
			io.close();
			return SIGN_IN_EXIT.failed;
		}
	}
	for (const line of MENU_LINES) io.write(line);
	let answer = await io.ask("Choose a number: ");
	let choice = answer === null ? undefined : choose(answer);
	while (answer !== null && choice === undefined) {
		answer = await io.ask("Choose a number from 1 to 2: ");
		choice = answer === null ? undefined : choose(answer);
	}
	// 🔴 From here on nothing reads standard input: the pipe has the terminal.
	io.close();
	if (answer === null || choice === undefined) return SIGN_IN_EXIT.noTerminal;
	let code = 0;
	if (choice === "skip") {
		for (const line of SKIP_LINES) io.write(line);
	} else {
		io.write(PASTE_LINE);
		const path = env.PATH;
		const status = await ignoringInterrupt(() =>
			(options.spawn ?? inheritingSpawn)(
				["/bin/sh", "-c", SIGN_IN_PIPE_SCRIPT, "uffici-sign-in", paths.apiKeyFile],
				path === undefined ? {} : { PATH: path },
			),
		);
		code =
			status === 0 && lstatSync(paths.apiKeyFile, { throwIfNoEntry: false })?.isFile() === true
				? 0
				: status === SIGN_IN_EXIT.noTerminal
					? SIGN_IN_EXIT.noTerminal
					: SIGN_IN_EXIT.failed;
		if (code === 0) {
			const now = new Date((options.now ?? Date.now)()).toISOString();
			writeSignInRecord(dataDir, { ...readSignInRecord(dataDir), signInCompletedAt: now });
		}
	}
	if ((options.machinePolicy ?? (() => machinePolicy()))()) io.write(MACHINE_POLICY_SENTENCE);
	return code;
}
