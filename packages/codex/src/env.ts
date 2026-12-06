/**
 * 🔴 The adapter's closed environment (#3261 requirement 12): EXACTLY these names, built
 * from nothing. Nothing of the plugin's own environment reaches the adapter but `PATH`,
 * `USER` and `LANG`, each only when the companion handed it over.
 */

import type { AgentEnvironment } from "@uffici-for-acp/core";

import { FIXED_MODE } from "./config.ts";

/** Every name the adapter's environment may hold. */
export const ADAPTER_ENV_NAMES = [
	"PATH",
	"USER",
	"LANG",
	"CODEX_HOME",
	"HOME",
	"INITIAL_AGENT_MODE",
	"NO_BROWSER",
	"DISABLE_MCP_CONFIG_FILTERING",
] as const;

/** The names passed through from the plugin's environment, when present. */
const PASSED = ["PATH", "USER", "LANG"] as const;

/** The development seam's variable, read by the plugin and never handed to the adapter. */
export const DEV_MODEL_VARIABLE = "ACP_DEV_MODEL_BASE_URL";

/** The adapter's complete environment for an instance whose homes are `codexHome` and `osHome`. */
export function adapterEnv(
	env: AgentEnvironment,
	homes: { readonly codexHome: string; readonly osHome: string },
): Record<string, string> {
	const out: Record<string, string> = {};
	for (const name of PASSED) {
		const value = env[name];
		if (value !== undefined && value !== "") out[name] = value;
	}
	out.CODEX_HOME = homes.codexHome;
	out.HOME = homes.osHome;
	out.INITIAL_AGENT_MODE = FIXED_MODE;
	// The adapter then offers no browser sign-in.
	out.NO_BROWSER = "1";
	// Ruling 1: the declared `uffici` server is kept and merged over the home's entry. Set
	// here, never passed through from the plugin's own environment.
	out.DISABLE_MCP_CONFIG_FILTERING = "true";
	return out;
}
