/**
 * The install's `sandbox-check.js` step (#3261 requirement 3): the sandbox check with
 * the installed program. Exit 21 when the sandbox cannot start, 22 when it started
 * and did not confine.
 *
 * 🔴 The check runs against a configuration written for the version BEING INSTALLED, in a
 * throwaway Codex home inside the instance home (#3519) — never the live one. The live
 * `config.toml` was written by the version that is running: on Linux it grants read to
 * THAT version's program folder only, so the new program could not run under it, and an
 * upgrade or a second setup failed every time. The live home is not touched by the check;
 * the new version's first start rewrites its configuration, as every start does.
 *
 * Only after a passing check it sets aside, in the data directory, whatever the Codex home
 * holds in neither closed list (#3515) — the one drift a start cannot repair — and prints
 * each name it moved. A failed install leaves the running instance's home as it was.
 *
 * Argv: `<instanceHome> <dataDir>`; the plugin directory is the folder this file is in.
 */

import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SandboxVerdict } from "@uffici-for-acp/core";

import { DEFAULT_SETTINGS } from "../config.ts";
import { CONFIG_FILE } from "../drift.ts";
import { configFor, homePaths, instancePlace, SET_ASIDE_DIR, setAsideUnknown } from "../home.ts";
import { programPath } from "../program.ts";
import { sandboxCheck, THROWAWAY_PREFIX } from "../sandbox-check.ts";
import { configText } from "../toml.ts";

/** The throwaway Codex home's name prefix, inside the instance home (#3519). */
export const CHECK_CODEX_HOME_PREFIX = `${THROWAWAY_PREFIX}codex-home-`;

/** The step's exit codes: each has its sentence in the manifest's `install` step. */
export const SANDBOX_CHECK_EXIT: Readonly<Record<SandboxVerdict, number>> = {
	ok: 0,
	cannot_start: 21,
	does_not_confine: 22,
};

export interface SandboxStepOptions {
	readonly pluginDir: string;
	readonly instanceHome: string;
	readonly dataDir: string;
	readonly env?: Readonly<Record<string, string | undefined>>;
	readonly check?: typeof sandboxCheck;
	/** Where the step says what it set aside; standard output. */
	readonly print?: (line: string) => void;
	/** Moves one entry; `renameSync`, replaced in a test. */
	readonly move?: (from: string, to: string) => void;
	/** The system and architecture the program is for; this machine's, replaced in a test. */
	readonly system?: NodeJS.Platform;
	readonly arch?: string;
}

/** The step: the check's verdict as an exit code. */
export async function sandboxCheckStep(options: SandboxStepOptions): Promise<number> {
	const instance = { home: options.instanceHome, dataDir: options.dataDir };
	const paths = homePaths(instance);
	const print = options.print ?? ((line: string) => process.stdout.write(`${line}\n`));
	const place = instancePlace(instance, {
		pluginDir: options.pluginDir,
		system: options.system,
		arch: options.arch,
	});
	mkdirSync(options.instanceHome, { recursive: true, mode: 0o700 });
	const checkHome = mkdtempSync(join(options.instanceHome, CHECK_CODEX_HOME_PREFIX));
	let stderr: string | undefined;
	let verdict: Awaited<ReturnType<typeof sandboxCheck>>;
	try {
		chmodSync(checkHome, 0o700);
		writeFileSync(
			join(checkHome, CONFIG_FILE),
			configText(configFor(DEFAULT_SETTINGS, place, { kind: "none" })),
			{ mode: 0o600 },
		);
		verdict = await (options.check ?? sandboxCheck)({
			program: programPath(options.pluginDir, options.system, options.arch),
			instanceHome: options.instanceHome,
			codexHome: checkHome,
			osHome: paths.osHome,
			dataDir: options.dataDir,
			path: (options.env ?? process.env).PATH,
			onStderr: (tail) => {
				stderr = tail;
			},
		});
	} finally {
		rmSync(checkHome, { recursive: true, force: true });
	}
	if (verdict !== "ok") {
		// What the program said, so the next failure explains itself (#3519); this machine's
		// terminal only, never a log line.
		if (verdict === "cannot_start" && stderr !== undefined)
			print(`The sandbox program said: ${stderr}`);
		return SANDBOX_CHECK_EXIT[verdict];
	}
	const { moved, stuck } = setAsideUnknown(instance, new Date(), options.move);
	for (const name of moved) {
		print(
			`Moved "${name}" out of this agent's Codex home into ${SET_ASIDE_DIR}/ in its data folder: setup did not put it there.`,
		);
	}
	for (const name of stuck) {
		print(
			`Could not move "${name}" out of this agent's Codex home (${paths.codexHome}): move it out by hand, then run setup again. The agent cannot start while it is there.`,
		);
	}
	return SANDBOX_CHECK_EXIT.ok;
}

/** The process's argv after the script: `<instanceHome> <dataDir>`; 2 when either is missing. */
export async function sandboxCheckMain(
	argv: readonly string[],
	pluginDir: string,
): Promise<number> {
	const [instanceHome, dataDir] = argv;
	if (instanceHome === undefined || dataDir === undefined) return 2;
	return sandboxCheckStep({ pluginDir, instanceHome, dataDir });
}
