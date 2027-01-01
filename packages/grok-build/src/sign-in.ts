/**
 * The `sign-in.js` step: an xAI API key, pasted at the person's own terminal, goes
 * through a shell pipe straight into a 0600 file in the instance home. No Uffici process
 * reads, holds or passes it: the menu reads its answer up to its newline and never past
 * it, and from the paste on the terminal belongs to the pipe alone. Each program process's
 * launch shell reads the file into that process's own environment.
 */

import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { readSignInRecord, writeSignInRecord } from "@uffici-for-acp/core/kit";
import { homePaths, layoutHome, planSessionOptions, signInMethodOf } from "./home.ts";
import {
	endLeftoverLogin,
	type IssuerFetch,
	NEXT_LOGIN_FILE,
	PLAN_SIGN_OUT_FAILED_FILE,
	PLAN_SIGN_OUT_REMEDY,
	planAuthFile,
	replacePlanSession,
} from "./plan-session.ts";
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
[ -n "$(/usr/bin/tr -d '[:space:]' < "$1.new")" ] || { /bin/rm -f "$1.new"; exit 30; }
/bin/mv -f "$1.new" "$1"
`;

export const MENU_LINES = [
	"How should this agent sign in?",
	"  1. An xAI API key, pasted here (press Enter for this one)",
	"  2. Skip for now",
] as const;

/**
 * The menu when the agent's `signIn` setting is `grokPlan`: the instance reads no key
 * under that setting, so a key is not offered here; the person moves the setting first.
 */
export const PLAN_MENU_LINES = [
	"This agent's Sign-in setting in Uffici is Grok plan.",
	"To use an xAI API key instead (recommended), set Sign-in to xAI API key on the agent's page in Uffici, then run uffici sign-in again.",
	"How should this agent sign in?",
	"  1. A Grok plan, through the coding agent's own login (read the warning first)",
	"  2. Skip for now",
] as const;

/** 🔴 The warning a plan's sign-in is shown with, in the portal's words. */
export const PLAN_WARNING_LINES = [
	"Warning: a Grok plan is a personal subscription, under xAI's consumer terms.",
	"Those terms are for one person's own use: the Grok account you sign in with is used for this agent's work, and everyone the agent works for is served through it.",
	"xAI may limit or close that account. Uffici keeps the sign-in on this machine only; it never reaches Uffici's platform.",
	"An xAI API key is the supported way: set this agent's Sign-in to xAI API key in Uffici, then run uffici sign-in again.",
] as const;

/** The answer a plan's sign-in needs, typed in full. */
export const PLAN_CONFIRM_WORD = "yes";

/** Said when Uffici could not end a Grok plan's sign-in at xAI: the person ends it there. */
export const PLAN_SIGN_OUT_FAILED_LINE = `Uffici could not end an earlier Grok plan sign-in at xAI. ${PLAN_SIGN_OUT_REMEDY}`;

/** How long a sign-in waits for xAI to end a leftover login, before the login starts. */
export const LEFTOVER_REVOKE_TIMEOUT_MS = 10_000;

export const PLAN_LOGIN_LINE =
	"The coding agent's own login starts now. Open the address it shows, enter its code, and sign in with your Grok account.";

/** The program's own login home, in the plan's folder: removed with the plan's session. */
export const LOGIN_HOME_DIR = "login-home";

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
	/** The issuer's fetch (tests): the earlier plan is revoked through it. */
	readonly issuerFetch?: IssuerFetch;
}

/** Where a new plan login is written before it replaces the session in force. */
export { NEXT_LOGIN_FILE } from "./plan-session.ts";

type Choice = "key" | "plan" | "skip";

function choose(answer: string, plan: boolean): Choice | undefined {
	const trimmed = answer.trim();
	if (trimmed === "1") return plan ? "plan" : "key";
	if (trimmed === "" && !plan) return "key";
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

/**
 * 🔴 The plan's sign-in: the program's own device login, its session written to the plan's
 * file in the instance home (`GROK_AUTH_PATH`), outside every program home. No Uffici
 * process reads the code or the token: the login owns the terminal, and the step checks
 * only that a session is there.
 */
async function planSignIn(
	instance: { readonly home: string; readonly dataDir: string },
	options: SignInOptions,
): Promise<number> {
	const program = programPath(options.pluginDir);
	// 🔴 The login writes beside the session in force, never over it: the earlier session is
	// ended at the issuer only once the new one is there (#3972 review).
	const planDir = join(planAuthFile(instance.home), "..");
	const authFile = join(planDir, NEXT_LOGIN_FILE);
	const loginHome = join(planDir, LOGIN_HOME_DIR);
	const sessionOptions = {
		...planSessionOptions(instance, { env: options.env, pluginDir: options.pluginDir }),
		...(options.issuerFetch === undefined ? {} : { fetch: options.issuerFetch }),
	};
	// A login an earlier interrupted sign-in left is a live session: revoked, never just
	// deleted, and within a bound short enough that the step never sits silent long.
	const leftoverOptions = { ...sessionOptions, timeoutMs: LEFTOVER_REVOKE_TIMEOUT_MS };
	await endLeftoverLogin(leftoverOptions);
	mkdirSync(loginHome, { recursive: true, mode: 0o700 });
	options.io.write(PLAN_LOGIN_LINE);
	const path = options.env.PATH;
	const status = await ignoringInterrupt(() =>
		(options.spawn ?? inheritingSpawn)([program, "--no-auto-update", "login", "--device-auth"], {
			HOME: homePaths(instance).osHome,
			GROK_HOME: loginHome,
			GROK_AUTH_PATH: authFile,
			...(path === undefined ? {} : { PATH: path }),
		}),
	);
	const replaced = status === 0 && (await replacePlanSession(sessionOptions, authFile));
	// 🔴 A login that wrote its session and then failed is a live session too (#3972 review).
	if (replaced) rmSync(authFile, { force: true });
	else await endLeftoverLogin(leftoverOptions);
	// 🔴 A revoke that failed, in this sign-in or before it, is told here (#3972 review).
	const signOutFailed = existsSync(join(instance.home, PLAN_SIGN_OUT_FAILED_FILE));
	if (signOutFailed) options.io.write(PLAN_SIGN_OUT_FAILED_LINE);
	if (!replaced) {
		return status === SIGN_IN_EXIT.noTerminal ? SIGN_IN_EXIT.noTerminal : SIGN_IN_EXIT.failed;
	}
	// Told, and the plan's new session is the state now (as a working key's is).
	rmSync(join(instance.home, PLAN_SIGN_OUT_FAILED_FILE), { force: true });
	const now = new Date((options.now ?? Date.now)()).toISOString();
	writeSignInRecord(instance.dataDir, {
		...readSignInRecord(instance.dataDir),
		signInCompletedAt: now,
	});
	return 0;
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
	if (!existsSync(paths.template)) {
		try {
			layoutHome(instance, { pluginDir: options.pluginDir });
		} catch {
			io.close();
			return SIGN_IN_EXIT.failed;
		}
	}
	const plan = signInMethodOf(instance) === "grokPlan";
	for (const line of plan ? PLAN_MENU_LINES : MENU_LINES) io.write(line);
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
		for (const line of PLAN_WARNING_LINES) io.write(line);
		const confirm = await io.ask(`Type ${PLAN_CONFIRM_WORD} to sign in with a Grok plan anyway: `);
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
			// 🔴 A plan's failed revoke is told before its notice goes: a working key is the
			// state now, and the plan's grant at xAI is the person's to end (#3972 review).
			const failedRevoke = join(instanceHome, PLAN_SIGN_OUT_FAILED_FILE);
			if (existsSync(failedRevoke)) io.write(PLAN_SIGN_OUT_FAILED_LINE);
			rmSync(failedRevoke, { force: true });
			const now = new Date((options.now ?? Date.now)()).toISOString();
			writeSignInRecord(dataDir, { ...readSignInRecord(dataDir), signInCompletedAt: now });
		}
	}
	if ((options.machinePolicy ?? (() => machinePolicy()))()) io.write(MACHINE_POLICY_SENTENCE);
	return code;
}
