/**
 * The `sign-in.js` step: an Anthropic API key, pasted at the person's own terminal, goes
 * through a shell pipe straight into a 0600 file in the instance home. No Uffici process
 * reads, holds or passes it: the menu reads its answer up to its newline and never past
 * it, and from the paste on the terminal belongs to the pipe alone. The program reads the
 * file through its settings' key helper.
 *
 * 🔴 A Claude plan's sign-in is offered only when the agent's `signIn` setting is
 * `claudePlan`, which the portal sets only where the cell switches it on and a manager
 * accepted the warning: Anthropic does not allow a third party to offer it without its
 * approval. It runs the program's own `auth login` at the person's terminal; the program
 * keeps the token, and no Uffici process reads it. The warning is shown again here, and
 * the person types yes. The machine's plan option (`CLAUDE_PLAN_OPTION`, given at setup for
 * testing) offers it the same way, whatever the agent's setting.
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, rmSync, writeFileSync } from "node:fs";
import { readSignInRecord, writeSignInRecord } from "@uffici-for-acp/core/kit";
import { machineAsksPlan } from "./config.ts";
import {
	hasPlanLogin,
	homePaths,
	layoutHome,
	planByMachine,
	programAuthEnv,
	signInMethodOf,
} from "./home.ts";
import { MACHINE_POLICY_SENTENCE, machinePolicy } from "./policy.ts";
import { programPath } from "./program.ts";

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
	"  1. An Anthropic API key, pasted here (press Enter for this one)",
	"  2. Skip for now",
] as const;

/**
 * The menu when the agent's `signIn` setting is `claudePlan`: the instance reads no key
 * under that setting, so a key is not offered here; the person moves the setting first.
 */
export const PLAN_MENU_LINES = [
	"This agent's Sign-in setting in Uffici is Claude plan.",
	"To use an Anthropic API key instead (recommended), set Sign-in to API key on the agent's page in Uffici, then run uffici sign-in again.",
	"How should this agent sign in?",
	"  1. A Claude plan, through the coding agent's own login (read the warning first)",
	"  2. Skip for now",
] as const;

/** The menu when this machine was set up with the plan option: the agent's setting does not decide. */
export const MACHINE_PLAN_MENU_LINES = [
	"This machine was set up to sign this agent in with a Claude plan.",
	"To use an Anthropic API key instead (recommended), run the uffici setup command this machine was set up with again, adding --plugin-option none, then run uffici sign-in again.",
	"How should this agent sign in?",
	"  1. A Claude plan, through the coding agent's own login (read the warning first)",
	"  2. Skip for now",
] as const;

/** 🔴 The warning a plan's sign-in is shown with, in the portal's words. */
export const PLAN_WARNING_LINES = [
	"Warning: a Claude plan is not the supported way to sign this agent in.",
	"Anthropic does not allow products like Uffici to offer sign-in with a Claude plan without its approval, and Uffici does not have that approval.",
	"Anthropic may limit or block the Claude account you sign in with here. Use it only to test.",
	"An Anthropic API key is the supported way: set this agent's Sign-in to API key in Uffici, then run uffici sign-in again.",
] as const;

/** 🔴 The same warning on a machine set up with the plan option: its last line says how to leave it. */
export const MACHINE_PLAN_WARNING_LINES = [
	...PLAN_WARNING_LINES.slice(0, -1),
	"An Anthropic API key is the supported way: run the uffici setup command this machine was set up with again, adding --plugin-option none, then run uffici sign-in again.",
] as const;

/** The answer a plan's sign-in needs, typed in full. */
export const PLAN_CONFIRM_WORD = "yes";

export const PLAN_LOGIN_LINE =
	"The coding agent's own login starts now. Follow its steps in this terminal.";

/** Asks the program whether its login holds, and answers only that. */
export type AuthStatus = (
	program: string,
	env: Readonly<Record<string, string>>,
) => { readonly loggedIn: boolean };

export const programAuthStatus: AuthStatus = (program, env) => {
	const run = spawnSync(program, ["auth", "status", "--json"], {
		env: { ...env },
		encoding: "utf8",
		stdio: ["ignore", "pipe", "ignore"],
		timeout: 30_000,
	});
	try {
		return { loggedIn: (JSON.parse(run.stdout) as { loggedIn?: unknown }).loggedIn === true };
	} catch {
		return { loggedIn: false };
	}
};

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
	readonly authStatus?: AuthStatus;
	/** The system and architecture the program is for; this machine's, replaced in a test. */
	readonly system?: NodeJS.Platform;
	readonly arch?: string;
}

type Choice = "key" | "plan" | "skip";

/** The menu's answer: under the plan setting `1` is the plan and nothing is the default. */
function choose(answer: string, plan: boolean): Choice | undefined {
	const trimmed = answer.trim();
	if (plan) return trimmed === "1" ? "plan" : trimmed === "2" ? "skip" : undefined;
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

/** The plan's sign-in: the program's own login, then its own word that it holds. */
async function planSignIn(
	instance: { readonly home: string; readonly dataDir: string },
	options: SignInOptions,
): Promise<number> {
	let program: string;
	try {
		program = programPath(options.pluginDir, options.system, options.arch);
	} catch {
		return SIGN_IN_EXIT.failed;
	}
	const env = programAuthEnv(instance, options.env.PATH);
	rmSync(homePaths(instance).planSignedIn, { force: true });
	rmSync(homePaths(instance).planSignOutFailed, { force: true });
	options.io.write(PLAN_LOGIN_LINE);
	const status = await ignoringInterrupt(() =>
		(options.spawn ?? inheritingSpawn)([program, "auth", "login", "--claudeai"], env),
	);
	if (status !== 0 || !(options.authStatus ?? programAuthStatus)(program, env).loggedIn) {
		return status === SIGN_IN_EXIT.noTerminal ? SIGN_IN_EXIT.noTerminal : SIGN_IN_EXIT.failed;
	}
	writeFileSync(homePaths(instance).planSignedIn, "", { mode: 0o600 });
	const now = new Date((options.now ?? Date.now)()).toISOString();
	writeSignInRecord(instance.dataDir, {
		...readSignInRecord(instance.dataDir),
		signInCompletedAt: now,
	});
	return hasPlanLogin(instance) ? 0 : SIGN_IN_EXIT.failed;
}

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
	if (!existsSync(paths.settingsFile)) {
		try {
			layoutHome(instance, { pluginDir: options.pluginDir, env });
		} catch {
			io.close();
			return SIGN_IN_EXIT.failed;
		}
	}
	const machinePlan = machineAsksPlan(env);
	// A plan the machine's option put in force is not the agent's: once the option is gone,
	// the agent's own setting (the key) decides, before the next start rewrites the method.
	const plan =
		machinePlan || (signInMethodOf(instance) === "claudePlan" && !planByMachine(instance));
	const menu = machinePlan ? MACHINE_PLAN_MENU_LINES : plan ? PLAN_MENU_LINES : MENU_LINES;
	for (const line of menu) io.write(line);
	let answer = await io.ask("Choose a number: ");
	let choice = answer === null ? undefined : choose(answer, plan);
	while (answer !== null && choice === undefined) {
		answer = await io.ask("Choose a number from 1 to 2: ");
		choice = answer === null ? undefined : choose(answer, plan);
	}
	if (answer === null || choice === undefined) {
		io.close();
		return SIGN_IN_EXIT.noTerminal;
	}
	if (choice === "plan") {
		for (const line of machinePlan ? MACHINE_PLAN_WARNING_LINES : PLAN_WARNING_LINES)
			io.write(line);
		const confirm = await io.ask(
			`Type ${PLAN_CONFIRM_WORD} to sign in with a Claude plan anyway: `,
		);
		if (confirm === null) {
			io.close();
			return SIGN_IN_EXIT.noTerminal;
		}
		if (confirm.trim().toLowerCase() !== PLAN_CONFIRM_WORD) choice = "skip";
	}
	// 🔴 From here on nothing reads standard input: the pipe has the terminal.
	io.close();
	let code = 0;
	if (choice === "skip") {
		for (const line of SKIP_LINES) io.write(line);
	} else if (choice === "plan") {
		code = await planSignIn(instance, options);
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
			// The person was told to end the plan's sign-in at their account, then sign in.
			rmSync(paths.planSignOutFailed, { force: true });
			const now = new Date((options.now ?? Date.now)()).toISOString();
			writeSignInRecord(dataDir, { ...readSignInRecord(dataDir), signInCompletedAt: now });
		}
	}
	if ((options.machinePolicy ?? (() => machinePolicy()))()) io.write(MACHINE_POLICY_SENTENCE);
	return code;
}
