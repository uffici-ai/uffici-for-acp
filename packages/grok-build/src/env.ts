/**
 * 🔴 The program's closed environment: EXACTLY these names, built from nothing. Nothing
 * of the plugin's own environment reaches the multiplexer or a program process but
 * `PATH`, `USER` and `LANG`, each only when the companion handed it over. No model
 * credential is ever among them: each process's launch shell reads the key file into
 * that process's own environment, never this one.
 */

import type { AgentEnvironment } from "@uffici-for-acp/core";

/** Every name the multiplexer's environment may hold; it adds `GROK_HOME` and `TMPDIR` per process. */
export const PROGRAM_ENV_NAMES = [
	"PATH",
	"USER",
	"LANG",
	"HOME",
	"GROK_XAI_API_BASE_URL",
	"GROK_MODELS_BASE_URL",
	"NO_PROXY",
] as const;

/** The names passed through from the plugin's environment, when present. */
const PASSED = ["PATH", "USER", "LANG"] as const;

/** The development seam's variable, read by the plugin and never handed to the program. */
export const DEV_MODEL_VARIABLE = "ACP_DEV_MODEL_BASE_URL";

/** What the environment is built from beyond the plugin's own. */
export interface ProgramHomes {
	readonly osHome: string;
	/** The development model's origin, honoured only in a development plugin directory. */
	readonly devModelOrigin?: string;
}

/** The multiplexer's complete environment, which every program process inherits. */
export function programEnv(env: AgentEnvironment, homes: ProgramHomes): Record<string, string> {
	const out: Record<string, string> = {};
	for (const name of PASSED) {
		const value = env[name];
		if (value !== undefined && value !== "") out[name] = value;
	}
	out.HOME = homes.osHome;
	if (homes.devModelOrigin !== undefined) {
		// The program asks the mock for its models and its completions; both on loopback.
		out.GROK_XAI_API_BASE_URL = `${homes.devModelOrigin}/v1`;
		out.GROK_MODELS_BASE_URL = `${homes.devModelOrigin}/v1`;
		out.NO_PROXY = "127.0.0.1,localhost";
	}
	return out;
}
