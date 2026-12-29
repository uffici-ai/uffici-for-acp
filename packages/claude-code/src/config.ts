/**
 * The settings a start is passed, read and checked, and the program's settings file
 * built from them: written whole by every start, never read back.
 *
 * 🔴 The file is the instance's confinement. Every command runs in the program's own
 * sandbox with no way out (`allowUnsandboxedCommands: false`), reads only the system's
 * folders and its working folder, writes only its working folder and reaches no network;
 * the program's own file tools are allowed inside the working folder and ask for
 * anything else, which the plugin declines. The program's own memory is off.
 */

import { join } from "node:path";
import { UFFICI_TOOL_SERVER_NAME } from "@uffici-for-acp/core/tool-server-name";
import { GUARDED_TOOLS } from "./file-guard.ts";

/** The permission mode every session runs in: the program asks for anything not allowed. */
export const FIXED_MODE = "default";

/** The values the manifest offers, and the defaults. */
export const MODEL_VALUES = ["opus", "fable", "sonnet", "haiku"] as const;
export const EFFORT_VALUES = ["low", "medium", "high", "xhigh", "max"] as const;
export const WEB_SEARCH_VALUES = ["uffici", "none"] as const;
/**
 * How the program signs in: an Anthropic API key (the supported way), or a person's
 * Claude plan through the program's own login. 🔴 Anthropic does not allow a third
 * party to offer the plan's sign-in without its approval: the portal offers the value only
 * where the cell switches it on and a manager accepted the warning, recorded.
 */
export const SIGN_IN_VALUES = ["apiKey", "claudePlan"] as const;
export type SignInMethod = (typeof SIGN_IN_VALUES)[number];

/** The machine's plugin options, as the companion passes them to every step: comma-separated words. */
export const PLUGIN_OPTIONS_ENV = "UFFICI_PLUGIN_OPTIONS";

/**
 * 🔴 The machine's plugin option for a Claude plan's sign-in, whatever the agent's `signIn`
 * setting says. Internal, not offered to customers. The sign-in still shows the warning and
 * asks the person to type yes.
 */
export const CLAUDE_PLAN_OPTION = "claude-plan";

/** Whether the machine's plugin options ask for a Claude plan's sign-in. */
export function machineAsksPlan(
	env: Readonly<Record<string, string | undefined>> | undefined,
): boolean {
	return (env?.[PLUGIN_OPTIONS_ENV] ?? "")
		.split(",")
		.some((word) => word.trim() === CLAUDE_PLAN_OPTION);
}

/** The settings in force on this machine: the agent's block, the plan option over its `signIn`. */
export function withMachineOptions(
	settings: ClaudeSettings,
	env: Readonly<Record<string, string | undefined>> | undefined,
): ClaudeSettings {
	return machineAsksPlan(env) ? { ...settings, signIn: "claudePlan" } : settings;
}

export interface ClaudeSettings {
	readonly model: string;
	readonly reasoningEffort: string;
	readonly "tools.webSearch": (typeof WEB_SEARCH_VALUES)[number];
	readonly signIn: SignInMethod;
}

export const DEFAULT_SETTINGS: ClaudeSettings = {
	model: "opus",
	reasoningEffort: "medium",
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
export function claudeSettings(block: Readonly<Record<string, unknown>>): ClaudeSettings {
	const read = <K extends keyof ClaudeSettings>(key: K): unknown =>
		key in block ? block[key] : DEFAULT_SETTINGS[key];
	return {
		model: oneOf("model", read("model"), MODEL_VALUES),
		reasoningEffort: oneOf("reasoningEffort", read("reasoningEffort"), EFFORT_VALUES),
		"tools.webSearch": oneOf("tools.webSearch", read("tools.webSearch"), WEB_SEARCH_VALUES),
		signIn: oneOf("signIn", read("signIn"), SIGN_IN_VALUES),
	};
}

/** The platform's tools a setting withholds from the sessions. */
export function withheldFor(settings: ClaudeSettings): readonly string[] {
	return settings["tools.webSearch"] === "none" ? ["web_search"] : [];
}

/**
 * The program's own tools a session is given, and no other: its shell and its file
 * tools. Never its web tools, its agents, its task or plan tools.
 */
export const SESSION_TOOLS = ["Bash", "Read", "Write", "Edit", "Glob", "Grep"] as const;

/** The folders a command may read beside its working folder, per system. */
export const SYSTEM_READ_ROOTS: Readonly<Record<"linux" | "darwin", readonly string[]>> = {
	linux: ["/usr", "/etc", "/bin", "/lib", "/lib64", "/proc", "/dev"],
	darwin: ["/usr", "/bin", "/System", "/Library", "/private/etc", "/dev", "/opt/homebrew"],
};

/** The file the key a person pastes at sign-in is kept in, inside the program's home. */
export const API_KEY_FILE = "api-key";

/** Where the instance stands: what the settings file names beyond the settings. */
export interface InstancePlace {
	readonly system: "linux" | "darwin";
	/** The program's home, its `CLAUDE_CONFIG_DIR`. */
	readonly claudeHome: string;
	/** The file guard's command: the plugin's Node and its hook script, quoted. */
	readonly fileGuard: string;
}

/** Quotes a path for the one shell command the file names. */
export function shellQuote(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * The settings file, as an object the start writes. The key is read by the program
 * itself, through the helper command, from the file the sign-in wrote: the plugin never
 * opens it. A plan's sign-in names no helper: the program reads its own login.
 */
export function buildSettingsFile(
	settings: ClaudeSettings,
	place: InstancePlace,
): Readonly<Record<string, unknown>> {
	return {
		permissions: {
			defaultMode: FIXED_MODE,
			disableAutoMode: "disable",
			disableBypassPermissionsMode: "disable",
			// Uffici's own tools run without asking: the platform gates each call.
			allow: [
				"Edit(./**)",
				"Write(./**)",
				"Read(./**)",
				"Glob",
				"Grep",
				// 🔴 Every command runs: the sandbox alone allows only commands the program can
				// read as simple, and asks for a loop, a `$(…)` or arithmetic. The sandbox below
				// still confines every one (no way out, refused when it is unavailable).
				"Bash",
				`mcp__${UFFICI_TOOL_SERVER_NAME}`,
			],
		},
		sandbox: {
			enabled: true,
			failIfUnavailable: true,
			autoAllowBashIfSandboxed: true,
			allowUnsandboxedCommands: false,
			filesystem: {
				denyRead: ["/"],
				allowRead: [...SYSTEM_READ_ROOTS[place.system]],
			},
			// 🔴 No network for a command, stated rather than left to the default: no domain,
			// refused without asking (user settings honour it), no local port, no socket.
			network: {
				allowedDomains: [],
				strictAllowlist: true,
				allowLocalBinding: false,
				allowAllUnixSockets: false,
				allowUnixSockets: [],
			},
		},
		// The program's file tools never ask: a path outside the folder is denied here.
		hooks: {
			PreToolUse: [
				{
					matcher: GUARDED_TOOLS.join("|"),
					hooks: [{ type: "command", command: place.fileGuard }],
				},
			],
		},
		autoMemoryEnabled: false,
		// 🔴 The signed-in account's own claude.ai connectors (mail, files, calendars) stay
		// out of every conversation, beside the environment's switch: a plan sign-in would
		// load them outside Uffici's tools, approvals and trail. Read by the pinned program
		// 2.1.355 (its settings schema); re-check the name on every program bump.
		disableClaudeAiConnectors: true,
		...(settings.signIn === "apiKey"
			? { apiKeyHelper: `cat ${shellQuote(join(place.claudeHome, API_KEY_FILE))}` }
			: {}),
	};
}

/** The file guard's bundle in the plugin folder. */
export const FILE_GUARD_FILE = "file-guard.js";

/** The file guard's hook command for a plugin folder and a Node runtime. */
export function fileGuardCommand(pluginDir: string, node: string): string {
	return `${shellQuote(node)} ${shellQuote(join(pluginDir, FILE_GUARD_FILE))}`;
}
