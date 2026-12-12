/**
 * The instance home and the start (#3261 requirements 5, 8, 10, 11, 12, 16, 19): the
 * two homes laid out, `config.toml` written whole from the settings a start is
 * passed, the drift found and the drift repaired, and the adapter's command.
 *
 * Only the plugin writes `config.toml`, and only while the adapter is stopped: the
 * defaults when the home is first laid out, then at every `start`. Nothing here reads
 * a settings file: the settings are `start`'s parameter.
 */

import {
	chmodSync,
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, sep } from "node:path";

import { type AgentCommand, type Instance, InstanceNotReady } from "@uffici-for-acp/core";
import { UFFICI_TOOL_SERVER_NAME } from "@uffici-for-acp/core/tool-server-name";

import {
	buildInstanceConfig,
	type CodexSettings,
	type ConfigTable,
	codexSettings,
	DEFAULT_SETTINGS,
	type InstancePlace,
	InvalidSettings,
	RefusedExtraFolder,
	UFFICI_TOOL_SERVER_URL,
} from "./config.ts";
import { CONFIG_FILE, type DriftKind, homeEntryVerdict, RUNNING_DRIFT_KINDS } from "./drift.ts";
import { adapterEnv, DEV_MODEL_VARIABLE } from "./env.ts";
import { MACHINE_POLICY_SENTENCE, machinePolicy } from "./policy.ts";
import {
	adapterEntry,
	instanceSystem,
	PROGRAM_CHANGED_SENTENCE,
	PROGRAM_DIR_FILES,
	programDir,
	programState,
} from "./program.ts";
import { RELEASE_VERSION_MAX, RELEASE_VERSION_PATTERN } from "./release-version.ts";
import { CANARY_NAME } from "./sandbox-check.ts";
import { configHash, configText, parseConfig } from "./toml.ts";

/** The manifest's `instanceHome`: where the instance home sits inside the Uffici home. */
export const INSTANCE_HOME_RELATIVE = "instances/codex";
/** `CODEX_HOME`. */
export const CODEX_HOME_DIR = "codex-home";
/** The `HOME` of the adapter, Codex and every command: kept empty. */
export const OS_HOME_DIR = "os-home";
/** The notice, copied from the plugin directory. */
export const NOTICE_FILE = "NOTICE.txt";
/** In the data directory: the hash of the `config.toml` last written. */
export const CONFIG_HASH_FILE = "config.hash";
/** In the data directory: the drift raised while running, read at the next start. */
export const DRIFT_FILE = "drift.json";
/** The development model provider's id (#3289). */
export const MOCK_PROVIDER_ID = "uffici-mock";

/** The sentence a start ends with for drift the package cannot repair. */
export const UNREPAIRABLE_DRIFT_SENTENCE =
	"This agent's instance holds something setup did not put there. Run setup again: it moves what does not belong aside.";

/** What the home's members need beyond the instance: where the plugin is, and the machine. */
export interface HomeOptions {
	readonly pluginDir: string;
	readonly system?: NodeJS.Platform | undefined;
	readonly arch?: string | undefined;
	/** The plugin's own environment, read for the development seam alone. */
	readonly env?: Readonly<Record<string, string | undefined>>;
	/** Where machine policy is looked for; `/` on a machine. */
	readonly policyRoot?: string;
	/** The Node runtime the adapter runs with; the plugin's own by default. */
	readonly node?: string;
	/** The operating-system user's home, for the deny list's `~/` entries; the OS's by default. */
	readonly userHome?: string;
}

/** The instance home's paths and the data directory's files. */
export interface HomePaths {
	readonly codexHome: string;
	readonly osHome: string;
	readonly notice: string;
	readonly configFile: string;
	readonly configHash: string;
	readonly driftFile: string;
}

export function homePaths(instance: Pick<Instance, "home" | "dataDir">): HomePaths {
	const codexHome = join(instance.home, CODEX_HOME_DIR);
	return {
		codexHome,
		osHome: join(instance.home, OS_HOME_DIR),
		notice: join(instance.home, NOTICE_FILE),
		configFile: join(codexHome, CONFIG_FILE),
		configHash: join(instance.dataDir, CONFIG_HASH_FILE),
		driftFile: join(instance.dataDir, DRIFT_FILE),
	};
}

/**
 * The Uffici home, from the instance home: the companion hands the plugin its instance
 * home, which is the manifest's `instanceHome` under the Uffici home, and nothing else.
 */
export function ufficiHomeOf(instanceHome: string): string {
	const suffix = `${sep}${INSTANCE_HOME_RELATIVE.split("/").join(sep)}`;
	if (!instanceHome.endsWith(suffix) || instanceHome.length === suffix.length) {
		throw new InstanceNotReady("drift", `the instance home is not at ${INSTANCE_HOME_RELATIVE}`);
	}
	return instanceHome.slice(0, -suffix.length);
}

/** Where this instance stands, for the configuration builder. */
export function instancePlace(
	instance: Pick<Instance, "home" | "dataDir"> & { readonly machine?: Instance["machine"] },
	options: HomeOptions,
): InstancePlace {
	const workspace = instance.machine?.workspace;
	return {
		system: instanceSystem(options.system),
		programDir: programDir(options.pluginDir, options.system, options.arch),
		ufficiHome: ufficiHomeOf(instance.home),
		instanceHome: instance.home,
		dataDir: instance.dataDir,
		// The companion's workspace, which may sit outside the Uffici home (UFFICI_WORKSPACE).
		...(workspace === undefined || workspace === "" ? {} : { workspace }),
	};
}

/** Whether the plugin directory is a development one: its manifest is the tracked `0.0.0`. */
export function isDevelopmentPluginDir(pluginDir: string): boolean {
	const manifest = join(pluginDir, "uffici-plugin.json");
	if (!existsSync(manifest)) return false;
	try {
		return (JSON.parse(readFileSync(manifest, "utf8")) as { version?: string }).version === "0.0.0";
	} catch {
		// An unreadable manifest is not a development build's: the start reads as a release's.
		return false;
	}
}

const RELEASED_VERSION = new RegExp(`^${RELEASE_VERSION_PATTERN}$`);

/**
 * The version a release stamped into the plugin directory's manifest, or undefined
 * for a development build (the tracked `0.0.0`), an absent or unreadable manifest, or
 * a value that is not a version. The hello reports it, so the companion and the
 * platform see which release is running rather than the source's placeholder.
 */
export function releasedPluginVersion(pluginDir: string): string | undefined {
	let version: unknown;
	try {
		version = (
			JSON.parse(readFileSync(join(pluginDir, "uffici-plugin.json"), "utf8")) as {
				version?: unknown;
			}
		).version;
	} catch {
		return undefined;
	}
	if (typeof version !== "string" || version === "0.0.0" || version.length > RELEASE_VERSION_MAX)
		return undefined;
	return RELEASED_VERSION.test(version) ? version : undefined;
}

/**
 * Where a development build's adapter writes its stderr, in the plugin's data dir: the
 * file a trial is read from. A released plugin directory names none, so the adapter's
 * stderr is discarded there.
 */
export const ADAPTER_STDERR_FILE = "adapter-stderr.log";

/** The development model seam: none, honoured with its keys, or refused. */
export type DevModelSeam =
	| { readonly kind: "none" }
	| { readonly kind: "honoured"; readonly keys: ConfigTable }
	| { readonly kind: "refused" };

const LOOPBACK_ORIGIN = /^http:\/\/(127\.0\.0\.1|localhost):([1-9][0-9]{0,4})$/;

/**
 * Requirement 10: `ACP_DEV_MODEL_BASE_URL` is honoured only in a development plugin
 * directory and only for a loopback origin; present anywhere else, it is refused.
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
	return {
		kind: "honoured",
		keys: {
			model_provider: MOCK_PROVIDER_ID,
			model_providers: {
				[MOCK_PROVIDER_ID]: {
					name: MOCK_PROVIDER_ID,
					base_url: `${value}/v1`,
					wire_api: "responses",
				},
			},
		},
	};
}

/** The configuration a start writes: the builder's, plus the honoured seam's keys. */
export function configFor(
	settings: CodexSettings,
	place: InstancePlace,
	seam: DevModelSeam,
): ConfigTable {
	const { config } = buildInstanceConfig(settings, place);
	return seam.kind === "honoured" ? { ...config, ...seam.keys } : config;
}

/** Writes `config.toml` whole and keeps the hash of what it wrote. */
export function writeConfig(paths: HomePaths, config: ConfigTable): string {
	const text = configText(config);
	writeFileSync(paths.configFile, text, { mode: 0o600 });
	// `mode` applies only to a file the write creates: an existing one keeps its own.
	chmodSync(paths.configFile, 0o600);
	mkdirSync(dirname(paths.configHash), { recursive: true });
	writeFileSync(paths.configHash, `${configHash(text)}\n`, { mode: 0o600 });
	chmodSync(paths.configHash, 0o600);
	return text;
}

function ensureDir(path: string): void {
	mkdirSync(path, { recursive: true, mode: 0o700 });
	chmodSync(path, 0o700);
}

/**
 * Lays the instance home out: `codex-home/` and `os-home/` at `0700`, and the notice.
 * Writes the default configuration only when there is none yet (the install); a start
 * always rewrites it.
 */
export function layoutHome(
	instance: Pick<Instance, "home" | "dataDir">,
	options: HomeOptions,
): void {
	const paths = homePaths(instance);
	ensureDir(instance.home);
	ensureDir(paths.codexHome);
	ensureDir(paths.osHome);
	copyFileSync(join(options.pluginDir, NOTICE_FILE), paths.notice);
	if (!existsSync(paths.configFile)) {
		writeConfig(
			paths,
			configFor(DEFAULT_SETTINGS, instancePlace(instance, options), { kind: "none" }),
		);
	}
}

/** The entries of a directory, or none when it does not exist. */
function entries(dir: string): string[] {
	return existsSync(dir) ? readdirSync(dir).sort() : [];
}

/** Removes `path` itself, never following a link: a link is unlinked, a folder removed whole. */
function removeEntry(path: string): void {
	const stat = lstatSync(path, { throwIfNoEntry: false });
	if (stat === undefined) return;
	if (stat.isSymbolicLink() || !stat.isDirectory()) rmSync(path, { force: true });
	else rmSync(path, { recursive: true, force: true });
}

/** In the data directory: where setup moves what it found in the Codex home in neither list (#3515). */
export const SET_ASIDE_DIR = "set-aside";

/**
 * Setup's repair of the one drift a start cannot repair (#3515): every top-level name of
 * the Codex home in neither closed list is MOVED — never deleted — into the data
 * directory's `set-aside/<time>/`, out of Codex's reach. Answers the names moved and the
 * names that could not be moved: those stay, and the start still refuses them.
 */
export function setAsideUnknown(
	instance: Pick<Instance, "home" | "dataDir">,
	now: Date = new Date(),
	move: (from: string, to: string) => void = renameSync,
): { moved: string[]; stuck: string[] } {
	const { codexHome } = homePaths(instance);
	const unknown = entries(codexHome).filter((name) => homeEntryVerdict(name).kind === "unknown");
	if (unknown.length === 0) return { moved: [], stuck: [] };
	const target = join(instance.dataDir, SET_ASIDE_DIR, now.toISOString().replace(/[:.]/g, "-"));
	mkdirSync(target, { recursive: true, mode: 0o700 });
	const moved: string[] = [];
	const stuck: string[] = [];
	for (const name of unknown) {
		try {
			move(join(codexHome, name), join(target, name));
			moved.push(name);
		} catch {
			stuck.push(name);
		}
	}
	return { moved, stuck };
}

/** One running drift kind as `drift.json` keeps it. */
export interface RecordedDrift {
	readonly kind: DriftKind;
	readonly firstSeen: string;
	readonly count: number;
}

/** The running drift `drift.json` holds; an unreadable file reads as none. */
export function readRecordedDrift(dataDir: string): RecordedDrift[] {
	const file = join(dataDir, DRIFT_FILE);
	if (!existsSync(file)) return [];
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
		if (!Array.isArray(parsed)) return [];
		return parsed.filter(
			(entry): entry is RecordedDrift =>
				typeof entry === "object" &&
				entry !== null &&
				RUNNING_DRIFT_KINDS.includes((entry as RecordedDrift).kind),
		);
	} catch {
		return [];
	}
}

/** Appends one running drift kind to `drift.json`: its kind, when first seen, a count; no text. */
export function recordRunningDrift(dataDir: string, kind: DriftKind, now = new Date()): void {
	if (!RUNNING_DRIFT_KINDS.includes(kind)) throw new Error(`${kind} is not raised while running`);
	const recorded = readRecordedDrift(dataDir);
	const existing = recorded.find((entry) => entry.kind === kind);
	const next = existing
		? recorded.map((entry) => (entry.kind === kind ? { ...entry, count: entry.count + 1 } : entry))
		: [...recorded, { kind, firstSeen: now.toISOString(), count: 1 }];
	mkdirSync(dataDir, { recursive: true });
	writeFileSync(join(dataDir, DRIFT_FILE), `${JSON.stringify(next)}\n`, { mode: 0o600 });
}

/** Whether the home's tool-server entry is exactly the plugin's own. */
function toolServerIntact(config: Record<string, unknown>): boolean {
	const servers = config.mcp_servers;
	if (servers === undefined) return false;
	if (typeof servers !== "object" || servers === null) return false;
	const names = Object.keys(servers);
	if (names.length !== 1 || names[0] !== UFFICI_TOOL_SERVER_NAME) return false;
	const entry = (servers as Record<string, unknown>)[UFFICI_TOOL_SERVER_NAME] as Record<
		string,
		unknown
	>;
	const keys = Object.keys(entry).sort();
	return (
		keys.length === 2 &&
		keys[0] === "default_tools_approval_mode" &&
		keys[1] === "url" &&
		entry.url === UFFICI_TOOL_SERVER_URL &&
		entry.default_tools_approval_mode === "approve"
	);
}

/** The refusals a start and the drift check share: what no start can repair. */
async function unrepairable(instance: Instance, options: HomeOptions): Promise<void> {
	// A sandbox check killed between its write and its cleanup leaves its canary behind:
	// it is the plugin's own name, removed here before the home's names are judged.
	rmSync(join(homePaths(instance).codexHome, CANARY_NAME), { force: true });
	if (machinePolicy(options.policyRoot, options.system)) {
		throw new InstanceNotReady("machine_policy", MACHINE_POLICY_SENTENCE);
	}
	if ((await programState(options.pluginDir, options.system, options.arch)) !== "ok") {
		throw new InstanceNotReady("drift", PROGRAM_CHANGED_SENTENCE, "program_changed");
	}
	if (!existsSync(adapterEntry(options.pluginDir))) {
		throw new InstanceNotReady("drift", PROGRAM_CHANGED_SENTENCE, "program_changed");
	}
	if (instanceSystem(options.system) === "linux") {
		const dir = programDir(options.pluginDir, options.system, options.arch);
		if (entries(dir).some((name) => !PROGRAM_DIR_FILES.includes(name))) {
			throw new InstanceNotReady("drift", UNREPAIRABLE_DRIFT_SENTENCE, "program_changed");
		}
	}
	if (devModelSeam(options.env ?? {}, options.pluginDir).kind === "refused") {
		throw new InstanceNotReady("drift", UNREPAIRABLE_DRIFT_SENTENCE, "dev_model_seam");
	}
	for (const name of entries(homePaths(instance).codexHome)) {
		if (homeEntryVerdict(name).kind === "unknown") {
			// The kind, never the name: a name in the home may be anything (#3515).
			throw new InstanceNotReady("drift", UNREPAIRABLE_DRIFT_SENTENCE, "unknown_file");
		}
	}
}

/**
 * The drift found at a start or a re-check, sorted: what the next `start` repairs and
 * what was raised while running. Throws `InstanceNotReady` for what no start repairs.
 * It repairs nothing itself.
 */
export async function detectDrift(instance: Instance, options: HomeOptions): Promise<DriftKind[]> {
	await unrepairable(instance, options);
	const paths = homePaths(instance);
	const found = new Set<DriftKind>();
	for (const name of entries(paths.codexHome)) {
		const verdict = homeEntryVerdict(name);
		if (verdict.kind === "configuration") found.add(verdict.drift);
	}
	if (!existsSync(paths.configFile)) {
		found.add("config_hash");
	} else {
		const text = readFileSync(paths.configFile, "utf8");
		const recorded = existsSync(paths.configHash)
			? readFileSync(paths.configHash, "utf8").trim()
			: null;
		if (recorded !== configHash(text)) found.add("config_hash");
		try {
			if (!toolServerIntact(parseConfig(text))) found.add("tool_server");
		} catch {
			found.add("config_hash");
		}
	}
	if (entries(paths.osHome).length > 0) found.add("os_home_entry");
	for (const { kind } of readRecordedDrift(instance.dataDir)) found.add(kind);
	if (devModelSeam(options.env ?? {}, options.pluginDir).kind === "honoured") {
		found.add("dev_model_seam");
	}
	return [...found].sort();
}

/**
 * Requirement 11: removes every configuration, instruction, memory and history entry
 * from `codex-home`, never one Codex keeps itself; answers how many it removed.
 */
export function disableOwnMemory(instance: Pick<Instance, "home" | "dataDir">): number {
	const { codexHome } = homePaths(instance);
	let removed = 0;
	for (const name of entries(codexHome)) {
		if (homeEntryVerdict(name).kind === "configuration") {
			removeEntry(join(codexHome, name));
			removed += 1;
		}
	}
	return removed;
}

/**
 * Requirement 12: repairs what a start repairs, writes `config.toml` whole from the
 * settings it is passed, and answers the adapter's command. Refuses what no start
 * repairs.
 */
export async function start(
	instance: Instance,
	env: Readonly<Record<string, string>>,
	settings: Readonly<Record<string, unknown>>,
	options: HomeOptions,
): Promise<AgentCommand> {
	await unrepairable(instance, options);
	const paths = homePaths(instance);
	let codex: CodexSettings;
	try {
		codex = codexSettings(settings);
	} catch (thrown) {
		if (thrown instanceof InvalidSettings) throw new InstanceNotReady("drift", thrown.message);
		throw thrown;
	}
	let config: ConfigTable;
	try {
		config = configFor(
			codex,
			instancePlace(instance, options),
			devModelSeam(options.env ?? {}, options.pluginDir),
		);
	} catch (thrown) {
		if (thrown instanceof RefusedExtraFolder) {
			throw new InstanceNotReady("drift", thrown.message, "extra_folder");
		}
		throw thrown;
	}
	disableOwnMemory(instance);
	for (const name of entries(paths.osHome)) removeEntry(join(paths.osHome, name));
	writeConfig(paths, config);
	rmSync(paths.driftFile, { force: true });
	return {
		command: options.node ?? process.execPath,
		args: [adapterEntry(options.pluginDir)],
		env: adapterEnv(env, { codexHome: paths.codexHome, osHome: paths.osHome }),
		cwd: paths.osHome,
		...(isDevelopmentPluginDir(options.pluginDir)
			? { stderrFile: join(instance.dataDir, ADAPTER_STDERR_FILE) }
			: {}),
	};
}
