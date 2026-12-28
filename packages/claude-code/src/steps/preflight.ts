/**
 * The `preflight` step: what can be checked before anything is
 * installed. It needs nothing installed, reads no home, writes and prints nothing,
 * and answers with an exit code whose sentence is in the manifest.
 */

import { spawnSync } from "node:child_process";
import { findOnPath } from "@uffici-for-acp/core/kit";
import { machinePolicy } from "../policy.ts";
import { type SystemFacts, supportedSystem } from "../systems.ts";

/** The step's exit codes: each has its sentence in the manifest's `preflight.failures`. */
export const PREFLIGHT_EXIT = { sandbox: 21, unsupportedSystem: 23, machinePolicy: 24 } as const;

/** bubblewrap's own start, as the program sandbox needs it. */
export const BWRAP_PROBE_ARGS = ["--ro-bind", "/", "/", "--unshare-user", "--unshare-net", "true"];

export interface PreflightOptions {
	readonly system?: NodeJS.Platform;
	readonly env?: Readonly<Record<string, string | undefined>>;
	readonly policyRoot?: string;
	/** Runs bubblewrap; answers its exit status. */
	readonly runBwrap?: (bwrap: string, args: readonly string[]) => number | null;
	/** The system's facts for the allow-list; this machine's by default. */
	readonly systemFacts?: Omit<SystemFacts, "platform">;
}

function runBwrap(bwrap: string, args: readonly string[]): number | null {
	return spawnSync(bwrap, args, { stdio: "ignore", timeout: 30_000 }).status;
}

/** The step: 0, or the exit code of the first thing missing. */
export function preflight(options: PreflightOptions = {}): number {
	const system = options.system ?? process.platform;
	// The allow-list first: an unsupported system is refused by name, whatever else holds.
	// The platform is pinned last, so one source decides it for every check below.
	if (!supportedSystem({ ...options.systemFacts, platform: system }))
		return PREFLIGHT_EXIT.unsupportedSystem;
	if (system === "linux") {
		const bwrap = findOnPath("bwrap", (options.env ?? process.env).PATH);
		if (bwrap === null) return PREFLIGHT_EXIT.sandbox;
		// The program's sandbox relays its own traffic through socat, and refuses to start
		// without it.
		if (findOnPath("socat", (options.env ?? process.env).PATH) === null) {
			return PREFLIGHT_EXIT.sandbox;
		}
		if ((options.runBwrap ?? runBwrap)(bwrap, BWRAP_PROBE_ARGS) !== 0)
			return PREFLIGHT_EXIT.sandbox;
	}
	if (machinePolicy(options.policyRoot, system)) return PREFLIGHT_EXIT.machinePolicy;
	return 0;
}
