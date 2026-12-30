/**
 * The settings a start is passed, read and checked, and the program's three files built
 * from them: written whole into the template every start, copied into each
 * conversation's own program home before its process starts, never read back.
 *
 * 🔴 The files are the instance's confinement. Every process runs in the custom sandbox
 * profile `uffici` (the program's `strict`, its commands' network off, the key file
 * denied), pinned by the requirements file so no other layer moves it; the program reads
 * only its working folder, the system's folders and its own home, and writes only its
 * working folder, its session store and the temporary folders. Its web tools, its server
 * side search, its memory, its subagents, its workflows, its telemetry and every other
 * vendor's discovery are off, and so are the connectors a Grok account brings along
 * (`managed_mcps`): a plan's session would otherwise hand the agent the person's own.
 */

/** The values the manifest offers, and the defaults. */
export const MODEL_VALUES = ["grok-4.6", "grok-4.5"] as const;
export const EFFORT_VALUES = ["low", "medium", "high", "xhigh"] as const;
export const WEB_SEARCH_VALUES = ["uffici", "none"] as const;
/** How the instance signs in: an xAI API key (recommended), or a person's Grok plan. */
export const SIGN_IN_VALUES = ["apiKey", "grokPlan"] as const;
export type SignInMethod = (typeof SIGN_IN_VALUES)[number];

/** The efforts each model takes, as the program's own catalog lists them. */
export const MODEL_EFFORTS: Readonly<Record<(typeof MODEL_VALUES)[number], readonly string[]>> = {
	"grok-4.6": ["low", "medium", "high", "xhigh"],
	"grok-4.5": ["low", "medium", "high"],
};

export interface GrokSettings {
	readonly model: (typeof MODEL_VALUES)[number];
	readonly reasoningEffort: (typeof EFFORT_VALUES)[number];
	readonly "tools.webSearch": (typeof WEB_SEARCH_VALUES)[number];
	readonly signIn: SignInMethod;
}

export const DEFAULT_SETTINGS: GrokSettings = {
	model: "grok-4.6",
	reasoningEffort: "high",
	"tools.webSearch": "uffici",
	signIn: "apiKey",
};

/** A block a start cannot take: its message names the key, never a value. */
export class InvalidSettings extends Error {
	override name = "InvalidSettings";
}

function oneOf<T extends string>(key: string, value: unknown, values: readonly T[]): T {
	if (typeof value === "string" && (values as readonly string[]).includes(value)) return value as T;
	throw new InvalidSettings(`the setting ${key} holds a value this instance does not take`);
}

/** Reads a block: a missing key is its default; any other value is refused by key. */
export function grokSettings(block: Readonly<Record<string, unknown>>): GrokSettings {
	const read = <K extends keyof GrokSettings>(key: K): unknown =>
		key in block ? block[key] : DEFAULT_SETTINGS[key];
	return {
		model: oneOf("model", read("model"), MODEL_VALUES),
		reasoningEffort: oneOf("reasoningEffort", read("reasoningEffort"), EFFORT_VALUES),
		"tools.webSearch": oneOf("tools.webSearch", read("tools.webSearch"), WEB_SEARCH_VALUES),
		signIn: oneOf("signIn", read("signIn"), SIGN_IN_VALUES),
	};
}

/** Whether the model takes the effort: `xhigh` is Grok 4.6's alone. */
export function effortOffered(settings: GrokSettings): boolean {
	return MODEL_EFFORTS[settings.model].includes(settings.reasoningEffort);
}

/** The effort the configuration names: the setting, or the model's default where it takes no such effort. */
export function effectiveEffort(settings: GrokSettings): (typeof EFFORT_VALUES)[number] {
	return effortOffered(settings) ? settings.reasoningEffort : DEFAULT_SETTINGS.reasoningEffort;
}

/** The context window of each model, in tokens, as the program's own catalog lists it. */
export const CONTEXT_WINDOW_TOKENS: Readonly<Record<(typeof MODEL_VALUES)[number], number>> = {
	"grok-4.6": 500_000,
	"grok-4.5": 500_000,
};

/** The platform's tools a setting withholds from the sessions. */
export function withheldFor(settings: GrokSettings): readonly string[] {
	return settings["tools.webSearch"] === "none" ? ["web_search"] : [];
}

/** The custom sandbox profile every process runs in. */
export const SANDBOX_PROFILE = "uffici";

/**
 * The program's own tools a session is given, and no other: its shell and its file
 * tools. Never its web tools, its subagents, its workflows or its planning tools.
 */
export const SESSION_TOOLS = [
	"run_terminal_command",
	"read_file",
	"search_replace",
	"list_dir",
	"grep",
] as const;

/** Tools the session's agent never has, even where a later release adds them to a default. */
export const DISALLOWED_TOOLS = ["monitor", "workflow", "todo_write", "update_goal"] as const;

/**
 * The agent every session runs as: the multiplexer adds Uffici's instructions as its
 * prompt body. It discovers no skill and reads no `AGENTS.md`.
 */
export const AGENT_PROFILE = {
	name: "uffici",
	description: "Uffici agent",
	tools: [...SESSION_TOOLS],
	disallowedTools: [...DISALLOWED_TOOLS],
	discoverSkills: false,
	agentsMd: false,
	injectDefaultTools: false,
} as const;

/** Where the instance stands: what the files name beyond the settings. */
export interface InstancePlace {
	/** The key file, outside every program home: the profile denies it besides. */
	readonly keyFile: string;
	/** The plan's session folder, outside every program home: denied the same way. */
	readonly planDir: string;
}

/**
 * How often the program sends a failed model request again before the turn fails. Its
 * own default (15 for a run with no terminal) waits minutes, past a request's deadline,
 * so a model error would reach the person as a timeout.
 */
export const MAX_MODEL_RETRIES = 2;

/** A TOML string: JSON's quoting is TOML's for the characters a path or a name holds. */
function tomlString(value: string): string {
	return JSON.stringify(value);
}

/**
 * How the program authenticates. Under a plan, ONLY the session Uffici planted: never an
 * API key from any environment, so a plan's instance never spends a key by mistake.
 */
function authBody(settings: GrokSettings): string {
	return settings.signIn === "grokPlan"
		? `[auth]
preferred_method = "oidc"
disable_api_key_auth = true
`
		: `[auth]
preferred_method = "api_key"
`;
}

/**
 * The switches pinned both in the configuration and in the requirements file, so no
 * environment variable, flag or project file of the program moves them.
 */
function pinnedBody(settings: GrokSettings): string {
	return `disable_web_search = true

[models]
default = ${tomlString(settings.model)}
default_reasoning_effort = ${tomlString(effectiveEffort(settings))}
max_retries = ${MAX_MODEL_RETRIES}

${authBody(settings)}
[cli]
auto_update = false
use_leader = false
show_tips = false
session_registry = false

[features]
backend_tools = false
web_fetch = false
image_gen = false
video_gen = false
voice_mode = false
lsp_tools = false
codebase_indexing = false
telemetry = "off"
feedback = false
managed_config = false
campaigns = false
ask_user_question = false
session_search = false
mcp_recursive_config_watch = false
remember_mode = false

[managed_mcps]
enabled = false
gateway_tools_enabled = false

[memory]
enabled = false

[memory_v2]
enabled = false

[subagents]
enabled = false

[telemetry]
otel_enabled = false
trace_upload = false

[workflows]
enabled = false

[compat.claude]
agents = false
hooks = false
mcps = false
rules = false
skills = false

[compat.codex]
hooks = false
skills = false

[compat.cursor]
agents = false
hooks = false
mcps = false
rules = false
skills = false

[shell_environment_policy]
inherit = "core"

[toolset.bash]
login_shell_capture = false

[session]
load_envrc = false

[sandbox]
profile = ${tomlString(SANDBOX_PROFILE)}
`;
}

/** The program's configuration file. */
export function buildConfigToml(settings: GrokSettings): string {
	return pinnedBody(settings);
}

/** The requirements file: the same switches, which no other layer overrides. */
export function buildRequirementsToml(settings: GrokSettings): string {
	return pinnedBody(settings);
}

/**
 * The machine's shared temporary folders: `strict` reads and writes them, so one
 * conversation could read what another left there. Denied; each conversation's process
 * gets its own (`TMPDIR`, inside its home, see `spawnProgram`).
 */
export const SHARED_TEMP_DIRS = ["/tmp", "/var/tmp"] as const;

/**
 * The sandbox profile: the program's `strict` (reads its folder, the system's folders
 * and its own home; writes its folder, its session store and its temporary folder), its
 * commands' network off, and the key file, the plan's session folder and the shared
 * temporary folders denied. A
 * denied path makes the program refuse to start rather than run unconfined where the
 * sandbox cannot apply.
 */
export function buildSandboxToml(place: InstancePlace): string {
	const deny = [place.keyFile, place.planDir, ...SHARED_TEMP_DIRS].map(tomlString).join(", ");
	return `[profiles.${SANDBOX_PROFILE}]
extends = "strict"
restrict_network = true
deny = [${deny}]
`;
}

/** The three files, by name in a program home. */
export function programFiles(
	settings: GrokSettings,
	place: InstancePlace,
): Readonly<Record<string, string>> {
	return {
		"config.toml": buildConfigToml(settings),
		"requirements.toml": buildRequirementsToml(settings),
		"sandbox.toml": buildSandboxToml(place),
	};
}
