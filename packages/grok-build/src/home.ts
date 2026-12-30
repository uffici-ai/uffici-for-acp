/**
 * The instance home and the start: the homes laid out, the program's three files written
 * whole into the template from the settings a start is passed, and the multiplexer's
 * command.
 *
 * 🔴 Every start empties the OS home, the lobby and every conversation's program home but
 * its session store: nothing else the program kept (a cache, an instruction or memory
 * file, a hook) outlives a start, and each home takes the template's files again before
 * its process starts. A conversation's home goes whole with `removeSession`, unless the
 * conversation still holds a newer session there (a reset, #3980): then only the old
 * session's directory goes.
 *
 * 🔴 The key file sits in the instance home, outside every program home, so no session's
 * sandbox reads it; the sandbox profile denies it besides. No Uffici process opens it:
 * each program process's launch shell reads it into that process's environment. A Grok
 * plan's session sits in the instance home the same way (`plan-session.ts`): only the
 * multiplexer reads it, and a program home only ever holds a token-only copy for as long
 * as its process takes to open.
 */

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
	type GrokSettings,
	grokSettings,
	InvalidSettings,
	programFiles,
	SIGN_IN_VALUES,
	type SignInMethod,
} from "./config.ts";
import { HOMES_DIR, LOBBY_DIR, removeTree, TEMPLATE_DIR } from "./conversation-home.ts";

export { LOBBY_DIR };

import { DEV_MODEL_VARIABLE, programEnv } from "./env.ts";
import {
	endPlanSession,
	hasPlanSession,
	PLAN_DIR,
	type PlanSessionOptions,
} from "./plan-session.ts";
import { MACHINE_POLICY_SENTENCE, machinePolicy } from "./policy.ts";
import { PROGRAM_CHANGED_SENTENCE, programPath, programState } from "./program.ts";

/** The plugin directory's build, read by the core kit's one copy. */
export { isDevelopmentPluginDir, releasedPluginVersion };

/** The manifest's `instanceHome`. */
export const INSTANCE_HOME_RELATIVE = "instances/grok-build";
/** The `HOME` of the program and every command. */
export const OS_HOME_DIR = "os-home";
/** The key file the sign-in writes, in the instance home. */
export const API_KEY_FILE = "api-key";
/** The instance's sign-in method in force, written by every start: `apiKey` or `grokPlan`. */
export const SIGN_IN_METHOD_FILE = "sign-in-method";
/** The notice, copied from the plugin directory. */
export const NOTICE_FILE = "NOTICE.txt";
/** The multiplexer's bundle, beside the plugin's own. */
export const MUX_BUNDLE = "mux.js";
/** In the data directory: the hash of the template last written. */
export const TEMPLATE_HASH_FILE = "template.hash";
/** Where a development build's program writes its stderr, in the data directory. */
export const PROGRAM_STDERR_FILE = "program-stderr.log";
/** The one entry a program home keeps across a start: its session store. */
export const SESSION_STORE_DIR = "sessions";

/** The closed kinds a start or a re-check finds. */
export const DRIFT_KINDS = [
	"template_hash",
	"dev_model_seam",
	"mode",
	"permission_request",
] as const;
export type DriftKind = (typeof DRIFT_KINDS)[number];

/** The kinds seen while the program runs, kept in the core kit's record until the next start. */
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
	/** The plugin's own environment, read for the development seam. */
	readonly env?: Readonly<Record<string, string | undefined>>;
	/** Where machine policy is looked for; `/` on a machine. */
	readonly policyRoot?: string;
	/** The Node runtime the multiplexer runs with; the plugin's own by default. */
	readonly node?: string;
	/** The issuer's calls when a plan's session is ended; the platform's `fetch` by default. */
	readonly issuerFetch?: PlanSessionOptions["fetch"];
	/** How long one call to the plan's issuer may take (the uninstall step's shorter bound). */
	readonly issuerTimeoutMs?: number;
}

export interface HomePaths {
	readonly osHome: string;
	readonly lobby: string;
	readonly homes: string;
	readonly template: string;
	readonly notice: string;
	readonly apiKeyFile: string;
	readonly planDir: string;
	readonly signInMethod: string;
	readonly templateHash: string;
}

export function homePaths(instance: Pick<Instance, "home" | "dataDir">): HomePaths {
	return {
		osHome: join(instance.home, OS_HOME_DIR),
		lobby: join(instance.home, LOBBY_DIR),
		homes: join(instance.home, HOMES_DIR),
		template: join(instance.home, TEMPLATE_DIR),
		notice: join(instance.home, NOTICE_FILE),
		apiKeyFile: join(instance.home, API_KEY_FILE),
		planDir: join(instance.home, PLAN_DIR),
		signInMethod: join(instance.home, SIGN_IN_METHOD_FILE),
		templateHash: join(instance.dataDir, TEMPLATE_HASH_FILE),
	};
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

function ensureDir(path: string): void {
	mkdirSync(path, { recursive: true, mode: 0o700 });
	chmodSync(path, 0o700);
}

function entries(dir: string): string[] {
	return existsSync(dir) ? readdirSync(dir).sort() : [];
}

/** Removes `path` itself, never following a link. */
function removeEntry(path: string): void {
	removeTree(path);
}

/** The hash of the template's three files, in name order. */
export function templateDigest(files: Readonly<Record<string, string>>): string {
	const hash = createHash("sha256");
	for (const name of Object.keys(files).sort()) {
		hash
			.update(name)
			.update("\0")
			.update(files[name] as string)
			.update("\0");
	}
	return hash.digest("hex");
}

function readTemplate(paths: HomePaths, names: readonly string[]): Record<string, string> | null {
	const files: Record<string, string> = {};
	for (const name of names) {
		const path = join(paths.template, name);
		if (!existsSync(path)) return null;
		files[name] = readFileSync(path, "utf8");
	}
	return files;
}

/** Writes the template whole and keeps the hash of what it wrote. */
export function writeTemplate(paths: HomePaths, settings: GrokSettings): void {
	const files = programFiles(settings, { keyFile: paths.apiKeyFile, planDir: paths.planDir });
	ensureDir(paths.template);
	for (const name of entries(paths.template)) {
		if (!(name in files)) removeEntry(join(paths.template, name));
	}
	for (const [name, text] of Object.entries(files)) {
		const path = join(paths.template, name);
		removeEntry(path);
		writeFileSync(path, text, { mode: 0o600 });
	}
	mkdirSync(join(paths.templateHash, ".."), { recursive: true });
	writeFileSync(paths.templateHash, `${templateDigest(files)}\n`, { mode: 0o600 });
}

/** Lays the home out: its folders at `0700`, the notice, and the default template. */
export function layoutHome(
	instance: Pick<Instance, "home" | "dataDir">,
	options: Pick<HomeOptions, "pluginDir">,
): void {
	const paths = homePaths(instance);
	ensureDir(instance.home);
	for (const dir of [paths.osHome, paths.lobby, paths.homes]) ensureDir(dir);
	copyFileSync(join(options.pluginDir, NOTICE_FILE), paths.notice);
	if (!existsSync(paths.templateHash)) writeTemplate(paths, grokSettings({}));
}

/**
 * Empties the OS home and the lobby whole, and every conversation's program home but its
 * session store (`keepSessions`) or whole. Answers how many entries it removed.
 */
export function clearProgramState(
	instance: Pick<Instance, "home" | "dataDir">,
	keepSessions = true,
): number {
	const paths = homePaths(instance);
	let removed = 0;
	for (const dir of [paths.osHome, paths.lobby]) {
		for (const name of entries(dir)) {
			removeEntry(join(dir, name));
			removed += 1;
		}
	}
	for (const home of entries(paths.homes)) {
		const path = join(paths.homes, home);
		if (!keepSessions || !lstatSync(path).isDirectory()) {
			removeEntry(path);
			removed += 1;
			continue;
		}
		for (const name of entries(path)) {
			if (name === SESSION_STORE_DIR && lstatSync(join(path, name)).isDirectory()) continue;
			removeEntry(join(path, name));
			removed += 1;
		}
	}
	return removed;
}

/**
 * Removes `sessionId` from the program home holding its store; answers whether one was
 * found. A session id never names a path. The home goes whole, and with it that
 * conversation's whole history (its `prompt_history.jsonl` included), unless it also
 * holds a session the core still keeps (`kept`): a reset opens the conversation's new
 * session in the same home before the old one's removal runs, and the old one then loses
 * only its own directory (#3980). The decision is the core's map, never what is on disk:
 * a session nobody holds (one never prompted, or a directory a command made) never keeps a
 * purge from removing the home. Stated exception to the contract: after a reset the home's
 * `prompt_history.jsonl` keeps the old session's prompts, readable by the same
 * conversation's new session, until the home goes.
 */
export function removeConversationHome(
	instance: Pick<Instance, "home" | "dataDir">,
	sessionId: string,
	kept: ReadonlySet<string>,
): boolean {
	if (!/^[A-Za-z0-9-]{1,128}$/.test(sessionId)) return false;
	const paths = homePaths(instance);
	let found = false;
	for (const home of entries(paths.homes)) {
		const root = join(paths.homes, home);
		const store = join(root, SESSION_STORE_DIR);
		// Never through a link: a home or a store that is one is read as holding nothing.
		if (lstatSync(root, { throwIfNoEntry: false })?.isDirectory() !== true) continue;
		if (lstatSync(store, { throwIfNoEntry: false })?.isDirectory() !== true) continue;
		const held: string[] = [];
		let keeps = false;
		for (const folder of entries(store)) {
			const at = lstatSync(join(store, folder), { throwIfNoEntry: false });
			if (at?.isDirectory() !== true) continue;
			for (const name of entries(join(store, folder))) {
				const stat = lstatSync(join(store, folder, name), { throwIfNoEntry: false });
				if (stat?.isDirectory() !== true) continue;
				if (name === sessionId) held.push(join(store, folder, name));
				else if (kept.has(name)) keeps = true;
			}
		}
		if (held.length === 0) continue;
		found = true;
		if (keeps) for (const path of held) removeEntry(path);
		else removeEntry(root);
	}
	return found;
}

/** What no start can repair: a machine policy, a changed program, a refused seam. */
async function unrepairable(options: HomeOptions): Promise<void> {
	if (machinePolicy(options.policyRoot)) {
		throw new InstanceNotReady("machine_policy", MACHINE_POLICY_SENTENCE);
	}
	if ((await programState(options.pluginDir, options.system, options.arch)) !== "ok") {
		throw new InstanceNotReady("drift", PROGRAM_CHANGED_SENTENCE, "program_changed");
	}
	if (!existsSync(join(options.pluginDir, MUX_BUNDLE))) {
		throw new InstanceNotReady("drift", PROGRAM_CHANGED_SENTENCE, "program_changed");
	}
	if (devModelSeam(options.env ?? {}, options.pluginDir).kind === "refused") {
		throw new InstanceNotReady("drift", UNREPAIRABLE_DRIFT_SENTENCE, "dev_model_seam");
	}
}

/** The drift a start repairs, sorted; throws for what no start repairs. */
export async function detectDrift(instance: Instance, options: HomeOptions): Promise<DriftKind[]> {
	await unrepairable(options);
	const paths = homePaths(instance);
	const found = new Set<DriftKind>();
	const recorded = existsSync(paths.templateHash)
		? readFileSync(paths.templateHash, "utf8").trim()
		: null;
	const files = readTemplate(paths, ["config.toml", "requirements.toml", "sandbox.toml"]);
	if (files === null || recorded !== templateDigest(files)) found.add("template_hash");
	if (devModelSeam(options.env ?? {}, options.pluginDir).kind === "honoured") {
		found.add("dev_model_seam");
	}
	for (const { kind } of readRecordedDrift(instance.dataDir)) found.add(kind);
	return [...found].sort();
}

/** Repairs what a start repairs, writes the template whole, and answers the multiplexer's command. */
export async function start(
	instance: Instance,
	env: Readonly<Record<string, string>>,
	settings: Readonly<Record<string, unknown>>,
	options: HomeOptions,
): Promise<AgentCommand> {
	await unrepairable(options);
	let grok: GrokSettings;
	try {
		grok = grokSettings(settings);
	} catch (thrown) {
		if (thrown instanceof InvalidSettings) throw new InstanceNotReady("drift", thrown.message);
		throw thrown;
	}
	const paths = homePaths(instance);
	for (const dir of [paths.osHome, paths.lobby, paths.homes]) ensureDir(dir);
	rmSync(join(instance.dataDir, DRIFT_FILE), { force: true });
	const seam = devModelSeam(options.env ?? {}, options.pluginDir);
	// 🔴 A move away from the plan ends its session at the issuer before anything else runs.
	if (grok.signIn !== "grokPlan") await endPlanIfAny(instance, options, seam);
	clearProgramState(instance, true);
	writeTemplate(paths, grok);
	writeFileSync(paths.signInMethod, `${grok.signIn}\n`, { mode: 0o600 });
	return {
		command: options.node ?? process.execPath,
		args: [
			join(options.pluginDir, MUX_BUNDLE),
			programPath(options.pluginDir),
			paths.apiKeyFile,
			instance.home,
			grok.signIn,
		],
		env: programEnv(env, {
			osHome: paths.osHome,
			...(seam.kind === "honoured" ? { devModelOrigin: seam.origin } : {}),
		}),
		cwd: paths.osHome,
		...(isDevelopmentPluginDir(options.pluginDir)
			? { stderrFile: join(instance.dataDir, PROGRAM_STDERR_FILE) }
			: {}),
	};
}

function planOptions(
	instance: Pick<Instance, "home">,
	options: Pick<HomeOptions, "issuerFetch" | "issuerTimeoutMs">,
	seam: DevModelSeam,
): PlanSessionOptions {
	return {
		instanceHome: instance.home,
		...(seam.kind === "honoured" ? { devIssuer: seam.origin } : {}),
		...(options.issuerFetch === undefined ? {} : { fetch: options.issuerFetch }),
		...(options.issuerTimeoutMs === undefined ? {} : { timeoutMs: options.issuerTimeoutMs }),
	};
}

/**
 * 🔴 Settles the sign-in method the settings name before the start checks judge it: a
 * plan left behind is ended at the issuer, and the method is written. Settings that do
 * not parse change nothing (the start refuses them as drift).
 */
export async function settleSignIn(
	instance: Pick<Instance, "home">,
	settings: Readonly<Record<string, unknown>>,
	options: Pick<HomeOptions, "issuerFetch" | "env" | "pluginDir">,
): Promise<void> {
	let grok: GrokSettings;
	try {
		grok = grokSettings(settings);
	} catch (thrown) {
		if (thrown instanceof InvalidSettings) return;
		throw thrown;
	}
	if (grok.signIn !== "grokPlan") {
		await endPlanIfAny(instance, options, devModelSeam(options.env ?? {}, options.pluginDir));
	}
	writeFileSync(join(instance.home, SIGN_IN_METHOD_FILE), `${grok.signIn}\n`, { mode: 0o600 });
}

/** The plan session's options for this instance: the issuer seam and fetch of `options`. */
export function planSessionOptions(
	instance: Pick<Instance, "home">,
	options: Pick<HomeOptions, "issuerFetch" | "env" | "pluginDir">,
): PlanSessionOptions {
	return planOptions(instance, options, devModelSeam(options.env ?? {}, options.pluginDir));
}

/** Ends a plan's session the instance still holds: revoked at the issuer, the file gone. */
async function endPlanIfAny(
	instance: Pick<Instance, "home">,
	options: Pick<HomeOptions, "issuerFetch" | "issuerTimeoutMs">,
	seam: DevModelSeam,
): Promise<void> {
	await endPlanSession(planOptions(instance, options, seam));
}

/**
 * 🔴 Signs the instance out: a plan's session revoked at the issuer first (a failure
 * recorded for the doctor), then every program home, the lobby, the OS home and the key.
 */
export async function clearInstance(
	instance: Pick<Instance, "home" | "dataDir">,
	options: Pick<HomeOptions, "issuerFetch" | "issuerTimeoutMs" | "env" | "pluginDir"> = {
		pluginDir: "",
	},
): Promise<void> {
	await endPlanIfAny(instance, options, devModelSeam(options.env ?? {}, options.pluginDir));
	rmSync(homePaths(instance).signInMethod, { force: true });
	clearProgramState(instance, false);
	const keyFile = homePaths(instance).apiKeyFile;
	rmSync(keyFile, { force: true });
	// What an interrupted sign-in can leave beside it (`SIGN_IN_SCRIPT` writes `<key>.new` first).
	rmSync(`${keyFile}.new`, { force: true });
}

/** The sign-in method the last start wrote; `apiKey` when none was written. */
export function signInMethodOf(instance: Pick<Instance, "home">): SignInMethod {
	let text = "";
	try {
		text = readFileSync(join(instance.home, SIGN_IN_METHOD_FILE), "utf8").trim();
	} catch {
		return "apiKey";
	}
	return (SIGN_IN_VALUES as readonly string[]).includes(text) ? (text as SignInMethod) : "apiKey";
}

/** Whether the sign-in in force holds what it needs: a key file, or a plan's session. */
export function hasSignIn(instance: Pick<Instance, "home" | "dataDir">): boolean {
	return signInMethodOf(instance) === "grokPlan"
		? hasPlanSession(instance.home)
		: hasKeyFile(instance);
}

/** Whether the sign-in wrote a key file: never its content. */
export function hasKeyFile(instance: Pick<Instance, "home" | "dataDir">): boolean {
	const stat = lstatSync(homePaths(instance).apiKeyFile, { throwIfNoEntry: false });
	return stat?.isFile() === true && stat.size > 0;
}
