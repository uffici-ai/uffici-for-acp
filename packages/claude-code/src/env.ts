/**
 * 🔴 The adapter's closed environment: EXACTLY these names, built from nothing. Nothing
 * of the plugin's own environment reaches the adapter but `PATH`, `USER` and `LANG`,
 * each only when the companion handed it over. No model credential is ever among them:
 * the program reads its key through the settings file's helper.
 */

import type { AgentEnvironment } from "@uffici-for-acp/core";

/** Every name the adapter's environment may hold. */
export const ADAPTER_ENV_NAMES = [
	"PATH",
	"USER",
	"LANG",
	"HOME",
	"CLAUDE_CONFIG_DIR",
	"CLAUDE_CODE_EXECUTABLE",
	"CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
	"DISABLE_AUTOUPDATER",
	"CLAUDE_CODE_DISABLE_AUTO_MEMORY",
	"CLAUDE_CODE_DISABLE_CLAUDE_MDS",
	"ENABLE_CLAUDEAI_MCP_SERVERS",
	"CLAUDE_CODE_MAX_RETRIES",
	"ANTHROPIC_BASE_URL",
] as const;

/** The names passed through from the plugin's environment, when present. */
const PASSED = ["PATH", "USER", "LANG"] as const;

/** The development seam's variable, read by the plugin and never handed to the adapter. */
export const DEV_MODEL_VARIABLE = "ACP_DEV_MODEL_BASE_URL";

/** How often the program retries a failed model request before the turn fails. */
export const MAX_RETRIES = 2;

/** What the environment is built from beyond the plugin's own. */
export interface AdapterHomes {
	readonly claudeHome: string;
	readonly osHome: string;
	readonly program: string;
	/** The development model's origin, honoured only in a development plugin directory. */
	readonly devModelOrigin?: string;
}

/** The adapter's complete environment. */
export function adapterEnv(env: AgentEnvironment, homes: AdapterHomes): Record<string, string> {
	const out: Record<string, string> = {};
	for (const name of PASSED) {
		const value = env[name];
		if (value !== undefined && value !== "") out[name] = value;
	}
	out.HOME = homes.osHome;
	out.CLAUDE_CONFIG_DIR = homes.claudeHome;
	out.CLAUDE_CODE_EXECUTABLE = homes.program;
	// No update checks, telemetry or error reports: only the model's own requests.
	out.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
	out.DISABLE_AUTOUPDATER = "1";
	// The program's own memory and instruction files stay off: Uffici is the memory.
	out.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "1";
	out.CLAUDE_CODE_DISABLE_CLAUDE_MDS = "1";
	// 🔴 A plan sign-in would load the signed-in person's own claude.ai connectors (mail,
	// files, calendars) into every session, outside Uffici's tools, approvals and trail.
	out.ENABLE_CLAUDEAI_MCP_SERVERS = "false";
	out.CLAUDE_CODE_MAX_RETRIES = String(MAX_RETRIES);
	if (homes.devModelOrigin !== undefined) out.ANTHROPIC_BASE_URL = homes.devModelOrigin;
	return out;
}
