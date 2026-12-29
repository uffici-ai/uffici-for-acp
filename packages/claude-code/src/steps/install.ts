/**
 * The `install` step: the locked install from the public
 * registry — frozen, every entry with its integrity hash, no install scripts, the
 * registry fixed, the user configuration the plugin ships empty — then the program's
 * hash and the home laid out. Any failure of the package manager is exit 20.
 *
 * Argv: `<instanceHome> <dataDir>`; the plugin directory is the folder this file is in.
 */

import { spawnSync } from "node:child_process";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { findOnPath } from "@uffici-for-acp/core/kit";
import { layoutHome } from "../home.ts";
import { hashFile, PROGRAM_HASH_FILE, programPath } from "../program.ts";

/** The step's exit codes: each has its sentence in the manifest's `install` step. */
export const INSTALL_EXIT = { registry: 20, usage: 2 } as const;

/** The one registry the install reaches. */
export const REGISTRY = "https://registry.npmjs.org/";
/** The user configuration the plugin ships: an empty file. */
export const NPMRC_FILE = "npmrc";
/** The package manager's cache, inside the data directory, removed after the install. */
export const NPM_CACHE_DIR = "npm-cache";

/** The package manager's arguments: the locked, frozen install. */
export function npmArgs(pluginDir: string, dataDir: string): string[] {
	return [
		"ci",
		"--ignore-scripts",
		"--no-audit",
		"--no-fund",
		`--registry=${REGISTRY}`,
		"--userconfig",
		join(pluginDir, NPMRC_FILE),
		"--globalconfig",
		"/dev/null",
		"--cache",
		join(dataDir, NPM_CACHE_DIR),
	];
}

export interface InstallOptions {
	readonly pluginDir: string;
	readonly instanceHome: string;
	readonly dataDir: string;
	readonly env?: Readonly<Record<string, string | undefined>>;
	readonly system?: NodeJS.Platform | undefined;
	readonly arch?: string | undefined;
	/** Runs the package manager in the plugin directory with `env`; answers its exit status. */
	readonly runNpm?: (
		npm: string,
		args: readonly string[],
		cwd: string,
		env: Readonly<Record<string, string>>,
	) => number | null;
}

/**
 * The package manager's environment, built from nothing: the caller's `PATH` and `LANG`,
 * and `HOME` in the data directory. No `npm_config_*` variable of the companion's
 * environment reaches it, so nothing turns the registry's TLS check off or adds a CA,
 * a proxy or a script shell beside the fixed flags.
 */
export function npmEnv(
	env: Readonly<Record<string, string | undefined>>,
	dataDir: string,
): Record<string, string> {
	const out: Record<string, string> = { HOME: dataDir };
	for (const name of ["PATH", "LANG"] as const) {
		const value = env[name];
		if (value !== undefined && value !== "") out[name] = value;
	}
	return out;
}

function runNpm(
	npm: string,
	args: readonly string[],
	cwd: string,
	env: Readonly<Record<string, string>>,
): number | null {
	return spawnSync(npm, args, { cwd, env, stdio: ["ignore", "ignore", "inherit"] }).status;
}

/** The step: 0, or 20 when the package manager or what it should have brought is missing. */
export async function install(options: InstallOptions): Promise<number> {
	const env = options.env ?? process.env;
	const npm = findOnPath("npm", env.PATH);
	if (npm === null) return INSTALL_EXIT.registry;
	const status = (options.runNpm ?? runNpm)(
		npm,
		npmArgs(options.pluginDir, options.dataDir),
		options.pluginDir,
		npmEnv(env, options.dataDir),
	);
	rmSync(join(options.dataDir, NPM_CACHE_DIR), { recursive: true, force: true });
	if (status !== 0) return INSTALL_EXIT.registry;
	const program = programPath(options.pluginDir, options.system, options.arch);
	if (!existsSync(program)) return INSTALL_EXIT.registry;
	writeFileSync(join(options.pluginDir, PROGRAM_HASH_FILE), `${await hashFile(program)}\n`);
	layoutHome(
		{ home: options.instanceHome, dataDir: options.dataDir },
		// The environment carries the machine's plugin options: a plan machine's home names the plan.
		{ pluginDir: options.pluginDir, system: options.system, arch: options.arch, env },
	);
	return 0;
}

/** The process's argv after the script: `<instanceHome> <dataDir>`; 2 when either is missing. */
export async function installMain(argv: readonly string[], pluginDir: string): Promise<number> {
	const [instanceHome, dataDir] = argv;
	if (instanceHome === undefined || dataDir === undefined) return INSTALL_EXIT.usage;
	return install({ pluginDir, instanceHome, dataDir });
}
