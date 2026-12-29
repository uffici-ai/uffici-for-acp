/**
 * The instance home and the start: the two homes laid out, the program's settings file
 * written whole from the settings a start is passed, and the adapter's command.
 *
 * 🔴 Every start empties both homes but the settings file, the key and each session's
 * transcript (`projects/<folder>/<session>.jsonl`): nothing else the program kept (its
 * caches, a plugin, an instruction or memory file) outlives a start, so a held session
 * resumes with its history and the rest is written again from the settings in force.
 * A session's transcript goes only with `removeSession`.
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { type AgentCommand, type Instance, InstanceNotReady } from "@uffici-for-acp/core";
import {
	DRIFT_FILE,
	isDevelopmentPluginDir,
	type RecordedDrift,
	readRecordedDrift as readKitDrift,
	recordRunningDrift as recordKitDrift,
	releasedPluginVersion,
} from "@uffici-for-acp/core/kit";

import {
	API_KEY_FILE,
	buildSettingsFile,
	type ClaudeSettings,
	claudeSettings,
	DEFAULT_SETTINGS,
	fileGuardCommand,
	InvalidSettings,
	SIGN_IN_VALUES,
	type SignInMethod,
	withMachineOptions,
} from "./config.ts";
import { adapterEnv, DEV_MODEL_VARIABLE } from "./env.ts";
import { MACHINE_POLICY_SENTENCE, machinePolicy } from "./policy.ts";
import { adapterEntry, PROGRAM_CHANGED_SENTENCE, programPath, programState } from "./program.ts";

/** The plugin directory's build, read by the core kit's one copy. */
export { isDevelopmentPluginDir, releasedPluginVersion };

/** The manifest's `instanceHome`. */
export const INSTANCE_HOME_RELATIVE = "instances/claude-code";
/** `CLAUDE_CONFIG_DIR`. */
export const CLAUDE_HOME_DIR = "claude-home";
/** The `HOME` of the adapter, the program and every command. */
export const OS_HOME_DIR = "os-home";
/** The program's settings file, inside its home. */
export const SETTINGS_FILE = "settings.json";
/** The notice, copied from the plugin directory. */
export const NOTICE_FILE = "NOTICE.txt";
/** In the data directory: the hash of the settings file last written. */
export const SETTINGS_HASH_FILE = "settings.hash";
/** Where a development build's adapter writes its stderr, in the data directory. */
export const ADAPTER_STDERR_FILE = "adapter-stderr.log";

/** The names a start keeps in the program's home: everything else goes. */
export const KEPT_NAMES: readonly string[] = [SETTINGS_FILE, API_KEY_FILE];

/**
 * The program's session store, in its home: one folder per working folder, one transcript
 * (`<session>.jsonl`) per session. A start keeps the transcripts and nothing else there,
 * so a restarted adapter resumes every held session; removing a session removes the store.
 */
export const SESSION_STORE_DIR = "projects";
const SESSION_TRANSCRIPT = /^[A-Za-z0-9-]+\.jsonl$/;

/**
 * 🔴 What the program's own plan login keeps, by name, never opened: its token and its
 * account file. Kept by a start only while the plan sign-in is in force; the program's
 * `auth logout`, then these names, sign it out.
 */
export const PLAN_LOGIN_NAMES: readonly string[] = [".credentials.json", ".claude.json"];

/** The instance's sign-in method in force, written with the settings: `apiKey` or `claudePlan`. */
export const SIGN_IN_METHOD_FILE = "sign-in-method";

/**
 * Written by a start whose plan sign-in the MACHINE's plan option put in force over the
 * agent's own setting, removed by every other start: the sign-in step and the doctor tell
 * the two apart, and once the option is gone the agent's own setting decides again.
 */
export const PLAN_BY_MACHINE_FILE = "plan-by-machine";

/** Written by a plan sign-in that the program reported signed in. */
export const PLAN_SIGNED_IN_FILE = "plan-signed-in";
/** Left when the program's `auth logout` failed as the Sign-in setting left the plan. */
export const PLAN_SIGN_OUT_FAILED_FILE = "plan-sign-out-failed";

/** The closed kinds a start or a re-check finds. */
export const DRIFT_KINDS = [
	"settings_hash",
	"dev_model_seam",
	"mode",
	"permission_request",
] as const;
export type DriftKind = (typeof DRIFT_KINDS)[number];

/**
 * The kinds seen while the adapter runs, kept in `drift.json` (the core kit's record): a
 * session whose mode is not the fixed one, and a permission request the package did not
 * expect. Both clear at the instance's next start.
 */
export const RUNNING_DRIFT_KINDS: readonly DriftKind[] = ["mode", "permission_request"];

/** Records one running drift kind for the doctor; never a text. */
export function recordRunningDrift(dataDir: string, kind: DriftKind, now = new Date()): void {
	recordKitDrift(dataDir, RUNNING_DRIFT_KINDS, kind, now);
}

/** The running drift recorded since the last start. */
export function readRecordedDrift(dataDir: string): RecordedDrift<DriftKind>[] {
	return readKitDrift(dataDir, RUNNING_DRIFT_KINDS);
}

/** The sentence a start ends with for drift the package cannot repair. */
export const UNREPAIRABLE_DRIFT_SENTENCE =
	"This agent's instance holds something setup did not put there. Run setup again.";

export interface HomeOptions {
	readonly pluginDir: string;
	readonly system?: NodeJS.Platform | undefined;
	readonly arch?: string | undefined;
	/** The plugin's own environment, read for the development seam and the machine's plugin options. */
	readonly env?: Readonly<Record<string, string | undefined>>;
	/** Where machine policy is looked for; `/` on a machine. */
	readonly policyRoot?: string;
	/** The Node runtime the adapter runs with; the plugin's own by default. */
	readonly node?: string;
	/** The plan's sign-out; the program's own `auth logout` by default (a test's stand-in). */
	readonly logout?: typeof programLogout;
}

export interface HomePaths {
	readonly claudeHome: string;
	readonly osHome: string;
	readonly notice: string;
	readonly settingsFile: string;
	readonly apiKeyFile: string;
	readonly settingsHash: string;
	readonly signInMethod: string;
	readonly planSignedIn: string;
	readonly planSignOutFailed: string;
	readonly planByMachine: string;
}

export function homePaths(instance: Pick<Instance, "home" | "dataDir">): HomePaths {
	const claudeHome = join(instance.home, CLAUDE_HOME_DIR);
	return {
		claudeHome,
		osHome: join(instance.home, OS_HOME_DIR),
		notice: join(instance.home, NOTICE_FILE),
		settingsFile: join(claudeHome, SETTINGS_FILE),
		apiKeyFile: join(claudeHome, API_KEY_FILE),
		settingsHash: join(instance.dataDir, SETTINGS_HASH_FILE),
		signInMethod: join(instance.home, SIGN_IN_METHOD_FILE),
		planSignedIn: join(instance.home, PLAN_SIGNED_IN_FILE),
		planSignOutFailed: join(instance.home, PLAN_SIGN_OUT_FAILED_FILE),
		planByMachine: join(instance.home, PLAN_BY_MACHINE_FILE),
	};
}

/** The system the settings file is written for. */
export function instanceSystem(system: NodeJS.Platform = process.platform): "linux" | "darwin" {
	if (system === "linux" || system === "darwin") return system;
	throw new InstanceNotReady("drift", PROGRAM_CHANGED_SENTENCE, "program_changed");
}

const LOOPBACK_ORIGIN = /^http:\/\/(127\.0\.0\.1|localhost):([1-9][0-9]{0,4})$/;

/** The development model seam: none, honoured with its origin, or refused. */
export type DevModelSeam =
	| { readonly kind: "none" }
	| { readonly kind: "honoured"; readonly origin: string }
	| { readonly kind: "refused" };

/**
 * `ACP_DEV_MODEL_BASE_URL` is honoured only in a development plugin directory and only
 * for a loopback origin; present anywhere else, it is refused.
 */
export function devModelSeam(
	env: Readonly<Record<string, string | undefined>>,
	pluginDir: string,
): DevModelSeam {
	const value = env[DEV_MODEL_VARIABLE];
	if (value === undefined) return { kind: "none" };
	const match = LOOPBACK_ORIGIN.exec(value);
	if (match === null || Number(match[2]) > 65535 || !isDevelopmentPluginDir(pluginDir)) {
		return { kind: "refused" };
	}
	return { kind: "honoured", origin: value };
}

function settingsHash(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

function ensureDir(path: string): void {
	mkdirSync(path, { recursive: true, mode: 0o700 });
	chmodSync(path, 0o700);
}

function entries(dir: string): string[] {
	return existsSync(dir) ? readdirSync(dir).sort() : [];
}

/** Removes `path` itself, never following a link. */
function removeEntry(path: string): void {
	const stat = lstatSync(path, { throwIfNoEntry: false });
	if (stat === undefined) return;
	if (stat.isSymbolicLink() || !stat.isDirectory()) rmSync(path, { force: true });
	else rmSync(path, { recursive: true, force: true });
}

/** The file guard's command for these options: the plugin's own Node by default. */
export function guardOf(options: Pick<HomeOptions, "pluginDir" | "node">): string {
	return fileGuardCommand(options.pluginDir, options.node ?? process.execPath);
}

/** Writes the settings file whole and keeps the hash of what it wrote. */
export function writeSettings(
	paths: HomePaths,
	settings: ClaudeSettings,
	system: "linux" | "darwin",
	fileGuard: string,
): string {
	const place = { system, claudeHome: paths.claudeHome, fileGuard };
	const text = `${JSON.stringify(buildSettingsFile(settings, place), null, "\t")}\n`;
	writeFileSync(paths.settingsFile, text, { mode: 0o600 });
	chmodSync(paths.settingsFile, 0o600);
	mkdirSync(join(paths.settingsHash, ".."), { recursive: true });
	writeFileSync(paths.settingsHash, `${settingsHash(text)}\n`, { mode: 0o600 });
	writeFileSync(paths.signInMethod, `${settings.signIn}\n`, { mode: 0o600 });
	return text;
}

/**
 * Lays the home out: both homes at `0700`, the notice, and the default settings file, with
 * the machine's plugin options applied, so a plan machine's home names the plan from setup.
 */
export function layoutHome(
	instance: Pick<Instance, "home" | "dataDir">,
	options: HomeOptions,
): void {
	const paths = homePaths(instance);
	ensureDir(instance.home);
	ensureDir(paths.claudeHome);
	ensureDir(paths.osHome);
	copyFileSync(join(options.pluginDir, NOTICE_FILE), paths.notice);
	if (!existsSync(paths.settingsFile)) {
		const settings = withMachineOptions(DEFAULT_SETTINGS, options.env);
		writeSettings(paths, settings, instanceSystem(options.system), guardOf(options));
		// As start() does: a plan the machine's option put in force is marked as the machine's,
		// so dropping the option offers the key again.
		if (settings.signIn !== DEFAULT_SETTINGS.signIn) {
			writeFileSync(paths.planByMachine, "", { mode: 0o600 });
		}
	}
}

/**
 * Empties the program's home but the settings file and the key, and the OS home whole:
 * its sessions, its memory, any instruction, command, agent, plugin or hook. Answers how
 * many entries it removed.
 */
export function clearProgramState(
	instance: Pick<Instance, "home" | "dataDir">,
	keepPlanLogin = false,
	keepSessions = false,
): number {
	const paths = homePaths(instance);
	const kept = keepPlanLogin ? [...KEPT_NAMES, ...PLAN_LOGIN_NAMES] : KEPT_NAMES;
	let removed = 0;
	for (const name of entries(paths.claudeHome)) {
		if (kept.includes(name)) continue;
		if (keepSessions && name === SESSION_STORE_DIR) {
			removed += pruneSessionStore(join(paths.claudeHome, name));
			continue;
		}
		removeEntry(join(paths.claudeHome, name));
		removed += 1;
	}
	for (const name of entries(paths.osHome)) {
		removeEntry(join(paths.osHome, name));
		removed += 1;
	}
	return removed;
}

/**
 * Leaves the session store holding transcripts alone: a project folder keeps only its
 * `<session>.jsonl` files, and anything else in the store (a link, a file, a memory or
 * notes folder) goes. Answers how many entries it removed.
 */
function pruneSessionStore(store: string): number {
	const stat = lstatSync(store, { throwIfNoEntry: false });
	if (stat === undefined) return 0;
	if (!stat.isDirectory()) {
		removeEntry(store);
		return 1;
	}
	let removed = 0;
	for (const project of entries(store)) {
		const path = join(store, project);
		if (!lstatSync(path).isDirectory()) {
			removeEntry(path);
			removed += 1;
			continue;
		}
		for (const name of entries(path)) {
			const entry = join(path, name);
			if (SESSION_TRANSCRIPT.test(name) && lstatSync(entry).isFile()) continue;
			removeEntry(entry);
			removed += 1;
		}
	}
	return removed;
}

/** What no start can repair: a machine policy, a changed program, a refused seam. */
async function unrepairable(options: HomeOptions): Promise<void> {
	if (machinePolicy(options.policyRoot, options.system)) {
		throw new InstanceNotReady("machine_policy", MACHINE_POLICY_SENTENCE);
	}
	if ((await programState(options.pluginDir, options.system, options.arch)) !== "ok") {
		throw new InstanceNotReady("drift", PROGRAM_CHANGED_SENTENCE, "program_changed");
	}
	if (!existsSync(adapterEntry(options.pluginDir))) {
		throw new InstanceNotReady("drift", PROGRAM_CHANGED_SENTENCE, "program_changed");
	}
	if (devModelSeam(options.env ?? {}, options.pluginDir).kind === "refused") {
		throw new InstanceNotReady("drift", UNREPAIRABLE_DRIFT_SENTENCE, "dev_model_seam");
	}
	instanceSystem(options.system);
}

/** The drift a start repairs, sorted; throws for what no start repairs. */
export async function detectDrift(instance: Instance, options: HomeOptions): Promise<DriftKind[]> {
	await unrepairable(options);
	const paths = homePaths(instance);
	const found = new Set<DriftKind>();
	const recorded = existsSync(paths.settingsHash)
		? readFileSync(paths.settingsHash, "utf8").trim()
		: null;
	if (
		!existsSync(paths.settingsFile) ||
		recorded !== settingsHash(readFileSync(paths.settingsFile, "utf8"))
	) {
		found.add("settings_hash");
	}
	if (devModelSeam(options.env ?? {}, options.pluginDir).kind === "honoured") {
		found.add("dev_model_seam");
	}
	for (const { kind } of readRecordedDrift(instance.dataDir)) found.add(kind);
	return [...found].sort();
}

/** Repairs what a start repairs, writes the settings file whole, and answers the adapter's command. */
export async function start(
	instance: Instance,
	env: Readonly<Record<string, string>>,
	settings: Readonly<Record<string, unknown>>,
	options: HomeOptions,
): Promise<AgentCommand> {
	await unrepairable(options);
	let claude: ClaudeSettings;
	let byMachine: boolean;
	try {
		const own = claudeSettings(settings);
		claude = withMachineOptions(own, options.env);
		byMachine = claude.signIn !== own.signIn;
	} catch (thrown) {
		if (thrown instanceof InvalidSettings) throw new InstanceNotReady("drift", thrown.message);
		throw thrown;
	}
	const paths = homePaths(instance);
	ensureDir(paths.claudeHome);
	ensureDir(paths.osHome);
	await signOutLeftPlan(instance, claude.signIn, options);
	rmSync(join(instance.dataDir, DRIFT_FILE), { force: true });
	clearProgramState(instance, claude.signIn === "claudePlan", true);
	writeSettings(paths, claude, instanceSystem(options.system), guardOf(options));
	if (byMachine) writeFileSync(paths.planByMachine, "", { mode: 0o600 });
	else rmSync(paths.planByMachine, { force: true });
	const seam = devModelSeam(options.env ?? {}, options.pluginDir);
	return {
		command: options.node ?? process.execPath,
		args: [adapterEntry(options.pluginDir)],
		env: adapterEnv(env, {
			claudeHome: paths.claudeHome,
			osHome: paths.osHome,
			program: programPath(options.pluginDir, options.system, options.arch),
			...(seam.kind === "honoured" ? { devModelOrigin: seam.origin } : {}),
		}),
		cwd: paths.osHome,
		...(isDevelopmentPluginDir(options.pluginDir)
			? { stderrFile: join(instance.dataDir, ADAPTER_STDERR_FILE) }
			: {}),
	};
}

/** Removes the program's whole state, the key and the plan's login: the instance is signed out. */
export function clearInstance(instance: Pick<Instance, "home" | "dataDir">): void {
	clearProgramState(instance);
	const paths = homePaths(instance);
	rmSync(paths.apiKeyFile, { force: true });
	rmSync(paths.planSignedIn, { force: true });
}

/** The sign-in method the last start wrote; `apiKey` when none was written. */
export function signInMethodOf(instance: Pick<Instance, "home" | "dataDir">): SignInMethod {
	let text = "";
	try {
		text = readFileSync(homePaths(instance).signInMethod, "utf8").trim();
	} catch {
		return "apiKey";
	}
	return (SIGN_IN_VALUES as readonly string[]).includes(text) ? (text as SignInMethod) : "apiKey";
}

/** The program's own command line for its homes: `auth login`, `auth status`, `auth logout`. */
export function programAuthEnv(
	instance: Pick<Instance, "home" | "dataDir">,
	path: string | undefined,
): Record<string, string> {
	const paths = homePaths(instance);
	return {
		HOME: paths.osHome,
		CLAUDE_CONFIG_DIR: paths.claudeHome,
		CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
		DISABLE_AUTOUPDATER: "1",
		...(path === undefined ? {} : { PATH: path }),
	};
}

/**
 * Signs the plan's login out through the program itself, which ends its token where the
 * program keeps it (a file on Linux, the keychain on macOS): never read by Uffici. Answers
 * the program's exit status, `null` when it did not run or ran past `timeoutMs`.
 */
export async function programLogout(
	instance: Pick<Instance, "home" | "dataDir">,
	options: Pick<HomeOptions, "pluginDir" | "system" | "arch" | "env">,
	timeoutMs = 30_000,
): Promise<number | null> {
	let program: string;
	try {
		program = programPath(options.pluginDir, options.system, options.arch);
	} catch {
		return null;
	}
	return await new Promise((resolve) => {
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(program, ["auth", "logout"], {
				cwd: homePaths(instance).osHome,
				env: programAuthEnv(instance, options.env?.PATH),
				stdio: "ignore",
			});
		} catch {
			resolve(null);
			return;
		}
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			resolve(null);
		}, timeoutMs);
		child.once("error", () => {
			clearTimeout(timer);
			resolve(null);
		});
		child.once("exit", (code) => {
			clearTimeout(timer);
			resolve(code);
		});
	});
}

/**
 * 🔴 Ends the plan's login when the agent's setting no longer asks for it: the program's own
 * `auth logout`, then the marker, before a start removes the login's files by name. A
 * logout that failed or ran too long is RECORDED, so the doctor tells the person to end the
 * device's sign-in at their Claude account: the files go either way, the token may not.
 */
async function signOutLeftPlan(
	instance: Pick<Instance, "home" | "dataDir">,
	signIn: SignInMethod,
	options: HomeOptions,
): Promise<void> {
	if (signIn === "claudePlan") return;
	if (!hasPlanLogin(instance) && signInMethodOf(instance) !== "claudePlan") return;
	await endPlanLogin(instance, options);
}

/**
 * 🔴 The plan's sign-out, for every path that ends the plan's login (a settings move, an
 * organization change): the program's own `auth logout`, its failure RECORDED for the
 * doctor, then the marker. The login's files are removed by the caller either way.
 */
export async function endPlanLogin(
	instance: Pick<Instance, "home" | "dataDir">,
	options: HomeOptions,
): Promise<void> {
	const paths = homePaths(instance);
	const status = await (options.logout ?? programLogout)(instance, options);
	if (status === 0) rmSync(paths.planSignOutFailed, { force: true });
	else writeFileSync(paths.planSignOutFailed, "", { mode: 0o600 });
	rmSync(paths.planSignedIn, { force: true });
	// The plan is no longer this home's sign-in: the next start must not sign it out again
	// (an exit 0 with nothing left would erase the record). `start` writes the method anew.
	rmSync(paths.signInMethod, { force: true });
	rmSync(paths.planByMachine, { force: true });
}

/** The instance's clear, the plan signed out first where it is or was the sign-in. */
export async function signOutAndClear(
	instance: Pick<Instance, "home" | "dataDir">,
	options: HomeOptions,
): Promise<void> {
	if (hasPlanLogin(instance) || signInMethodOf(instance) === "claudePlan") {
		await endPlanLogin(instance, options);
	}
	clearInstance(instance);
}

/** Whether the plan in force came from the machine's plan option, not the agent's setting. */
export function planByMachine(instance: Pick<Instance, "home" | "dataDir">): boolean {
	return existsSync(homePaths(instance).planByMachine);
}

/** Whether the last move away from the plan could not sign it out. */
export function planSignOutFailed(instance: Pick<Instance, "home" | "dataDir">): boolean {
	return existsSync(homePaths(instance).planSignOutFailed);
}

/** Whether the plan's sign-in completed and the program said so: never its token. */
export function hasPlanLogin(instance: Pick<Instance, "home" | "dataDir">): boolean {
	return existsSync(homePaths(instance).planSignedIn);
}

/** Whether the sign-in wrote a key file: never its content. */
export function hasKeyFile(instance: Pick<Instance, "home" | "dataDir">): boolean {
	const stat = lstatSync(homePaths(instance).apiKeyFile, { throwIfNoEntry: false });
	return stat?.isFile() === true && stat.size > 0;
}
