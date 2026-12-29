/**
 * The instance home and the start: the homes laid out, the program's three files written
 * whole into the template from the settings a start is passed, and the multiplexer's
 * command.
 *
 * 🔴 Every start empties the OS home, the lobby and every conversation's program home but
 * its session store: nothing else the program kept (a cache, an instruction or memory
 * file, a hook) outlives a start, and each home takes the template's files again before
 * its process starts. A conversation's home goes whole with `removeSession`.
 *
 * 🔴 The key file sits in the instance home, outside every program home, so no session's
 * sandbox reads it; the sandbox profile denies it besides. No Uffici process opens it:
 * each program process's launch shell reads it into that process's environment.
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

import { type GrokSettings, grokSettings, InvalidSettings, programFiles } from "./config.ts";
import { HOMES_DIR, LOBBY_DIR, removeTree, TEMPLATE_DIR } from "./conversation-home.ts";

export { LOBBY_DIR };

import { DEV_MODEL_VARIABLE, programEnv } from "./env.ts";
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
}

export interface HomePaths {
	readonly osHome: string;
	readonly lobby: string;
	readonly homes: string;
	readonly template: string;
	readonly notice: string;
	readonly apiKeyFile: string;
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
	const files = programFiles(settings, { keyFile: paths.apiKeyFile });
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
 * Removes the program home holding `sessionId`'s store, and with it that conversation's
 * whole history; answers whether one was found. A session id never names a path.
 */
export function removeConversationHome(
	instance: Pick<Instance, "home" | "dataDir">,
	sessionId: string,
): boolean {
	if (!/^[A-Za-z0-9-]{1,128}$/.test(sessionId)) return false;
	const paths = homePaths(instance);
	let found = false;
	for (const home of entries(paths.homes)) {
		const store = join(paths.homes, home, SESSION_STORE_DIR);
		const held = entries(store).some((folder) => {
			const stat = lstatSync(join(store, folder, sessionId), { throwIfNoEntry: false });
			return stat?.isDirectory() === true;
		});
		if (held) {
			removeEntry(join(paths.homes, home));
			found = true;
		}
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
	clearProgramState(instance, true);
	writeTemplate(paths, grok);
	const seam = devModelSeam(options.env ?? {}, options.pluginDir);
	return {
		command: options.node ?? process.execPath,
		args: [
			join(options.pluginDir, MUX_BUNDLE),
			programPath(options.pluginDir),
			paths.apiKeyFile,
			instance.home,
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

/** Removes every program home, the lobby, the OS home and the key: the instance is signed out. */
export function clearInstance(instance: Pick<Instance, "home" | "dataDir">): void {
	clearProgramState(instance, false);
	const keyFile = homePaths(instance).apiKeyFile;
	rmSync(keyFile, { force: true });
	// What an interrupted sign-in can leave beside it (`SIGN_IN_SCRIPT` writes `<key>.new` first).
	rmSync(`${keyFile}.new`, { force: true });
}

/** Whether the sign-in wrote a key file: never its content. */
export function hasKeyFile(instance: Pick<Instance, "home" | "dataDir">): boolean {
	const stat = lstatSync(homePaths(instance).apiKeyFile, { throwIfNoEntry: false });
	return stat?.isFile() === true && stat.size > 0;
}
