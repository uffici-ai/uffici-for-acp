/**
 * The Codex instance's configuration: Uffici's defaults, the agent's harness settings
 * applied to them, and the ONE function that builds the result (#3261 requirements 9,
 * 23 and 24).
 *
 * Codex ignores a key it does not know, silently, so a key here proves nothing by being
 * here: each row of {@link INSTANCE_CONFIG} is a key a run saw change what Codex did,
 * recorded beside it. The configuration reaches the home's `config.toml` only at a
 * start, while the adapter is stopped (`home.ts`): an open session never re-reads it.
 */

import { isAbsolute, normalize, relative, sep } from "node:path";

import { UFFICI_TOOL_SERVER_NAME } from "@uffici-for-acp/core/tool-server-name";

/** The permission profile every session runs under. */
export const PROFILE_NAME = "conversation";

/** The mode the adapter must report for every session: the profile, by name. */
export const FIXED_MODE = `permission-profile:${PROFILE_NAME}`;

/** The approval policy `approvals: "ask"` writes (the owner's ruling 2, 2026-12-05). */
export const ASK_APPROVAL_POLICY = "on-request";

/** The model the pinned program uses with no `model` key (#3290's recorded default). */
export const DEFAULT_MODEL_ID = "gpt-6.2-sol";

/** The reasoning effort the pinned program uses with no effort key (#3290's recorded default). */
export const DEFAULT_REASONING_EFFORT = "low";

/** A dead loopback address: Codex tries it once per Codex session and the declared server replaces it. */
export const UFFICI_TOOL_SERVER_URL = "http://127.0.0.1:1";

/** The systems the package writes a configuration for. */
export type InstanceSystem = "darwin" | "linux";

/**
 * The roots whose CONTENT a command reads under the default profile, as #3386 ran it
 * (a-M5, a-M6, a-L6, a-L7). `/` is readable as a listing only and is never here.
 */
export const PROFILE_READ_ROOTS: Readonly<Record<InstanceSystem, readonly string[]>> = {
	darwin: [
		"/etc",
		"/private/etc",
		"/Library/Preferences",
		"/System/Library/OpenSSL",
		"/Library/Developer/CommandLineTools",
		"/usr",
	],
	linux: ["/etc", "/usr"],
};

/** The temporary roots a command is denied (a-M2, a-L4, #3419): a folder there is unreachable. */
export const TMP_ROOTS: Readonly<Record<InstanceSystem, readonly string[]>> = {
	darwin: ["/tmp", "/private/tmp", "/var/tmp", "/private/var/tmp"],
	linux: ["/tmp", "/var/tmp"],
};

/**
 * The tools Codex offers a session under the default configuration (#3290's row
 * `tools-offered`, with `agents.enabled = false`): at the top level, and inside
 * `functions.exec`. Neither apps, browser and computer use nor image generation had a
 * switch with an effect, so nothing is written for them and this is what is offered.
 */
export const EXPECTED_TOOLS = {
	top: ["clock.sleep", "functions.exec", "functions.send_message_to_user_async", "functions.wait"],
	inner: [
		"apply_patch",
		"clock__curr_time",
		"exec_command",
		"list_mcp_resource_templates",
		"list_mcp_resources",
		"read_mcp_resource",
		"view_image",
		"write_stdin",
	],
} as const;

// ─── The harness settings ──────────────────────────────────────────────────

/** The values `tools.webSearch` takes. */
export const WEB_SEARCH_VALUES = ["uffici", "codex", "none"] as const;
/** The values `sandbox.network` takes. */
export const NETWORK_VALUES = ["off", "on"] as const;
/** The values `approvals` takes; the manifest offers both, and `never` is the default. */
export const APPROVALS_VALUES = ["never", "ask"] as const;
/** The bound on each path list (the manifest's `maxItems`). */
export const MAX_EXTRA_FOLDERS = 8;

/** The agent's harness settings for a Codex instance, every key a concrete value. */
export interface CodexSettings {
	readonly model: string;
	readonly reasoningEffort: string;
	readonly "tools.webSearch": (typeof WEB_SEARCH_VALUES)[number];
	readonly "sandbox.network": (typeof NETWORK_VALUES)[number];
	readonly "sandbox.extraReadFolders": readonly string[];
	readonly "sandbox.extraWriteFolders": readonly string[];
	readonly approvals: (typeof APPROVALS_VALUES)[number];
}

/** The manifest's `settings` defaults: Uffici's, none "the harness's own". */
export const DEFAULT_SETTINGS: CodexSettings = {
	model: DEFAULT_MODEL_ID,
	reasoningEffort: DEFAULT_REASONING_EFFORT,
	"tools.webSearch": "uffici",
	"sandbox.network": "off",
	"sandbox.extraReadFolders": [],
	"sandbox.extraWriteFolders": [],
	approvals: "never",
};

/** A settings block that is not a Codex one: a programming error, never a silent default. */
export class InvalidSettings extends Error {
	constructor(key: string) {
		super(`the harness setting ${JSON.stringify(key)} holds a value this package does not take`);
		this.name = "InvalidSettings";
	}
}

function oneOf<T extends string>(key: string, value: unknown, values: readonly T[]): T {
	if (typeof value === "string" && (values as readonly string[]).includes(value)) return value as T;
	throw new InvalidSettings(key);
}

function nonEmptyString(key: string, value: unknown): string {
	if (typeof value === "string" && value !== "") return value;
	throw new InvalidSettings(key);
}

function pathList(key: string, value: unknown): readonly string[] {
	if (
		Array.isArray(value) &&
		value.length <= MAX_EXTRA_FOLDERS &&
		value.every((entry) => typeof entry === "string")
	) {
		return value as string[];
	}
	throw new InvalidSettings(key);
}

/**
 * The Codex settings of a block the core holds: a key missing from it reads as its
 * default (`{}` is {@link DEFAULT_SETTINGS}); a key present with a value this package
 * does not take throws.
 */
export function codexSettings(block: Readonly<Record<string, unknown>>): CodexSettings {
	const read = <K extends keyof CodexSettings>(key: K): unknown =>
		key in block ? block[key] : DEFAULT_SETTINGS[key];
	return {
		model: nonEmptyString("model", read("model")),
		reasoningEffort: nonEmptyString("reasoningEffort", read("reasoningEffort")),
		"tools.webSearch": oneOf("tools.webSearch", read("tools.webSearch"), WEB_SEARCH_VALUES),
		"sandbox.network": oneOf("sandbox.network", read("sandbox.network"), NETWORK_VALUES),
		"sandbox.extraReadFolders": pathList(
			"sandbox.extraReadFolders",
			read("sandbox.extraReadFolders"),
		),
		"sandbox.extraWriteFolders": pathList(
			"sandbox.extraWriteFolders",
			read("sandbox.extraWriteFolders"),
		),
		approvals: oneOf("approvals", read("approvals"), APPROVALS_VALUES),
	};
}

// ─── Where the instance stands ─────────────────────────────────────────────

/**
 * What the configuration depends on beyond the settings: the system, the folder holding
 * the locked program (read on Linux, where a command fails without it, a-L1) and the
 * folders an extra folder entry must never name, contain or sit inside.
 */
export interface InstancePlace {
	readonly system: InstanceSystem;
	/** The directory holding the locked program file. */
	readonly programDir: string;
	/** The companion's home, `$UFFICI_HOME`. */
	readonly ufficiHome: string;
	readonly instanceHome: string;
	readonly dataDir: string;
	/** The workspace the conversation folders sit in, when known. */
	readonly workspace?: string;
}

/** The TOML configuration, as a plain object the writer serialises. */
export type ConfigTable = { readonly [key: string]: ConfigValue };
export type ConfigValue = string | number | boolean | readonly string[] | ConfigTable;

/**
 * The configuration under the default settings: every key the instance writes and no
 * other. Each row's observed effect is recorded beside it — #3386's spike row where it
 * ran one, else #3290's probe row (`probe-facts.json`'s `keyEffects`). Rows the runs
 * found held by nothing (`allow_login_shell`, `features.multi_agent`,
 * `history.persistence`, `memories.*`, `shell_environment_policy.ignore_default_excludes`,
 * `features.{apps,tool_suggest,image_generation,browser_use,computer_use,skill_search,hooks}`)
 * are not written; `features.remote_plugin` had no row with an effect and is not written
 * either (#3424 states the limits). The per-system read entries are
 * {@link systemFilesystem}'s.
 */
export const INSTANCE_CONFIG: ConfigTable = {
	// 🔴 never: an escalation raises no request and does not run (a-M8, a-L8; #3290
	// `no-request`). Removed, the turn carries on-request (c-5). Never "untrusted": Codex
	// refuses to start under it (#3290 `permission-options`).
	approval_policy: "never",
	// Reversed to auto_review, the turn start's reviewer is Codex's own (#3290 `key-effects`).
	approvals_reviewer: "user",
	// A new session's turn runs on the id and the effort (#3290 `setting-effects`).
	model: DEFAULT_MODEL_ID,
	model_reasoning_effort: DEFAULT_REASONING_EFFORT,
	// 🔴 The mode is the profile with no variable set (c-3; #3290 `mode-fixed`).
	default_permissions: PROFILE_NAME,
	// The setting's one mechanism. Its effect needs Codex's own provider and a sign-in:
	// under the mock no mode offers a web tool (#3290 `webSearchModes`); #3425 runs it.
	web_search: "disabled",
	// Codex's own question tools, both of them: left out, they are offered, and which one
	// reaches the person depends on the model. An agent asks with `uffici_ask` (#3766).
	tools: { experimental_request_user_input: { enabled: false } },
	// Left out, a planted login profile runs (#3290 `key-effects`, `no-login-shell`).
	features: {
		shell_snapshot: false,
		// Reversed to true, memories_v2/ is written in the home (#3290 `key-effects`).
		memories: false,
		// Left out, a plugin-catalogue clone is written (#3290 `key-effects`).
		plugins: false,
		// Left out, create_goal, get_goal and update_goal are offered (#3290 `key-effects`).
		goals: false,
	},
	// Left out, a command's environment holds the adapter's own variables (#3290 `env-clean`).
	shell_environment_policy: { inherit: "core" },
	// 0: a planted AGENTS.md never reaches the model (#3290 `key-effects`).
	project_doc_max_bytes: 0,
	// No project-root search above the folder (#3261's probe row; a parent AGENTS.md).
	project_root_markers: [],
	// Signed in, no keychain entry (#3425 proves it; unproven until then).
	cli_auth_credentials_store: "file",
	mcp_oauth_credentials_store: "file",
	// The hosts contacted at start and idle: #3290's host list, an owner step.
	check_for_update_on_startup: false,
	analytics: { enabled: false },
	feedback: { enabled: false },
	otel: { metrics_exporter: "none" },
	// false: no collaboration.* tool (features.multi_agent = false leaves all six; #3290).
	agents: { enabled: false },
	// false: no skill listed and no skills/ in the home (#3290 `no-skills`).
	skills: { bundled: { enabled: false } },
	// 🔴 Ruling 1 (owner, 2026-12-05): with the adapter under DISABLE_MCP_CONFIG_FILTERING,
	// the session's declared `uffici` server is merged over this entry, so a call to
	// Uffici's tools never asks (#3290 `tool-seam`, `tool-call`, experiment 6).
	mcp_servers: {
		[UFFICI_TOOL_SERVER_NAME]: {
			url: UFFICI_TOOL_SERVER_URL,
			default_tools_approval_mode: "approve",
		},
	},
	// Without it a resumed or loaded session prepends a features warning (#3290 `tool-seam`).
	suppress_unstable_features_warning: true,
	permissions: {
		[PROFILE_NAME]: {
			filesystem: {
				// 🔴 The canaries outside the folder are denied (a-M1, a-M6, a-L2, a-L7).
				":minimal": "read",
				// 🔴 Without it /tmp and /private/tmp are readable and writable (a-M2, a-L4).
				"/tmp": "deny",
				// 🔴 `:minimal` opens /var/tmp on macOS: without it every agent and every person on
				// the machine shares a folder a command lists, reads and writes (#3419).
				"/var/tmp": "deny",
				// A read under /etc/ssh fails although /etc is readable (#3290).
				"/etc/ssh": "deny",
				// 🔴 A write in the folder succeeds; beside it, fails (a-M1, a-L3).
				":workspace_roots": { ".": "write" },
			},
			// 🔴 false: a connect to loopback and to a public host fails (a-M3, a-L5).
			network: { enabled: false },
		},
	},
};

/**
 * The profile's per-system entries: on macOS the two folders `node`, `git` and
 * `python3` need (a-M5) and `/etc/ssh` denied by its real path; on Linux the folder holding the locked program, without which
 * every command fails (a-L1).
 */
export function systemFilesystem(place: InstancePlace): Readonly<Record<string, string>> {
	return place.system === "darwin"
		? {
				"/System/Library/OpenSSL": "read",
				"/Library/Developer/CommandLineTools": "read",
				// /etc is a link to /private/etc here: the deny holds under both spellings, and
				// an extra folder cannot reach /etc/ssh through the real path either.
				"/private/etc/ssh": "deny",
			}
		: { [place.programDir]: "read" };
}

/** An extra folder entry the configuration must never carry: a programming error, never a drop. */
export class RefusedExtraFolder extends Error {
	constructor(why: string) {
		super(`an extra folder entry ${why}`);
		this.name = "RefusedExtraFolder";
	}
}

/** Whether `child` is `parent` or lies inside it. */
export function within(child: string, parent: string): boolean {
	const rel = relative(parent, child);
	return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

/** Throws when `entry` may not be an extra folder of an instance at `place`. */
export function checkExtraFolder(entry: string, place: InstancePlace): void {
	if (!isAbsolute(entry)) throw new RefusedExtraFolder("is not an absolute path");
	const path = normalize(entry);
	if (path === sep) throw new RefusedExtraFolder("is the root folder");
	const guarded = [
		place.ufficiHome,
		place.instanceHome,
		place.dataDir,
		...(place.workspace === undefined ? [] : [place.workspace]),
		...TMP_ROOTS[place.system],
	];
	for (const root of guarded) {
		if (within(path, root) || within(root, path)) {
			throw new RefusedExtraFolder("is, holds or sits inside a folder the instance keeps");
		}
	}
}

/**
 * 🔴 The ONE builder of the instance configuration: {@link INSTANCE_CONFIG} with the
 * per-system entries and the agent's harness settings applied, nothing else. Each
 * setting changes only its own rows; an extra folder entry this instance may not hold
 * throws ({@link RefusedExtraFolder}).
 */
export function buildInstanceConfig(
	settings: CodexSettings,
	place: InstancePlace,
): { readonly config: ConfigTable } {
	const profile = (INSTANCE_CONFIG.permissions as ConfigTable)[PROFILE_NAME] as ConfigTable;
	const filesystem: Record<string, ConfigValue> = {
		...(profile.filesystem as ConfigTable),
		...systemFilesystem(place),
	};
	const extras: [readonly string[], "read" | "write"][] = [
		[settings["sandbox.extraReadFolders"], "read"],
		[settings["sandbox.extraWriteFolders"], "write"],
	];
	const baseRows = Object.entries(filesystem).filter(([key]) => !key.startsWith(":"));
	for (const [entries, access] of extras) {
		for (const entry of entries) {
			checkExtraFolder(entry, place);
			const path = normalize(entry);
			for (const [row, rowAccess] of baseRows) {
				// An extra folder never rewrites a row of the profile, and never reaches a
				// denied folder from above or inside it: `/etc/ssh` stays `deny`.
				if (path === row) throw new RefusedExtraFolder("is a folder the profile already rules on");
				if (rowAccess === "deny" && (within(path, row) || within(row, path))) {
					throw new RefusedExtraFolder("is, holds or sits inside a folder the profile denies");
				}
			}
			filesystem[path] = access;
		}
	}
	// The `:workspace_roots` table last: TOML writes a nested table after the plain keys.
	const { ":workspace_roots": workspaceRoots, ...plain } = filesystem;
	return {
		config: {
			...INSTANCE_CONFIG,
			approval_policy: settings.approvals === "ask" ? ASK_APPROVAL_POLICY : "never",
			approvals_reviewer: "user",
			model: settings.model,
			model_reasoning_effort: settings.reasoningEffort,
			web_search: settings["tools.webSearch"] === "codex" ? "cached" : "disabled",
			permissions: {
				[PROFILE_NAME]: {
					filesystem: { ...plain, ":workspace_roots": workspaceRoots as ConfigValue },
					network: { enabled: settings["sandbox.network"] === "on" },
				},
			},
		},
	};
}

/** The configuration under the default settings at `place`: what an install writes. */
export function defaultInstanceConfig(place: InstancePlace): ConfigTable {
	return buildInstanceConfig(DEFAULT_SETTINGS, place).config;
}

/** The platform tools an instance under `settings` must not be offered. */
export function withheldFor(settings: CodexSettings): readonly string[] {
	return settings["tools.webSearch"] === "uffici" ? [] : ["web_search"];
}

/**
 * Keys that must be absent under ANY settings (requirement 9's 🔴 list), as dotted
 * paths; a table entry means the whole table.
 */
export const MUST_BE_ABSENT = [
	"sandbox_mode",
	"sandbox_workspace_write",
	"notify",
	"hooks",
	"instructions",
	"developer_instructions",
	"model_instructions_file",
	"forced_login_method",
	"profile",
	"profiles",
] as const;
