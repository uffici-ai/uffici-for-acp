/**
 * The instance cleared when its agent moves to another organization (#3427
 * requirement 14): every harness session Codex keeps and the instance's sign-in, so
 * nothing of the previous organization can be resumed, read or used to reach the model.
 *
 * The sign-in goes through Codex's own `codex logout`, run on the instance's Codex home
 * alone, and the sign-in files are then removed BY NAME as the backstop: Uffici never
 * opens, reads, copies or passes a credential. `config.toml` stays — the plugin rewrites
 * it only from the settings in force.
 *
 * Afterwards `signInState` answers `not_signed_in` until a sign-in file appears again:
 * the package claims "not signed in" only for an instance it signed out itself, and
 * never claims a sign-in it has not seen.
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { Instance, SignInState } from "@uffici-for-acp/core";

import { homePaths } from "./home.ts";
import { removeSessionStore } from "./session-store.ts";

/** The sign-in file Codex writes in its home (`cli_auth_credentials_store = "file"`). */
export const SIGN_IN_FILE = "auth.json";

/** The sign-in file and its locks, removed by name and never read. */
export const SIGN_IN_NAMES: readonly string[] = [
	SIGN_IN_FILE,
	"auth.json.lock",
	"auth.lock",
	".login.lock",
];

/** The data directory's mark that this instance was signed out and not signed in since. */
export const SIGNED_OUT_FILE = "signed-out.json";

/** How long Codex's own sign-out may take. */
export const SIGN_OUT_BOUND_MS = 30_000;

/** What signing out through the harness did: Codex's own sign-out ran, or it could not. */
export type SignOutOutcome = "signed_out" | "not_run";

/**
 * Runs Codex's own sign-out on one Codex home: the locked program, its environment
 * holding the instance's homes alone. Never rejects; a program missing, failing or
 * outlasting the bound is `not_run`, and the files are removed by name either way.
 */
export type SignOutRunner = (
	program: string,
	codexHome: string,
	osHome: string,
) => Promise<SignOutOutcome>;

/** The default runner: `codex logout`, no shell, no input, its output discarded. */
export const runCodexLogout: SignOutRunner = (program, codexHome, osHome) =>
	new Promise((resolve) => {
		if (!existsSync(program)) {
			resolve("not_run");
			return;
		}
		const child = spawn(program, ["logout"], {
			env: { CODEX_HOME: codexHome, HOME: osHome, PATH: "/usr/bin:/bin" },
			cwd: osHome,
			stdio: "ignore",
		});
		const timer = setTimeout(() => child.kill("SIGKILL"), SIGN_OUT_BOUND_MS);
		child.on("error", () => {
			clearTimeout(timer);
			resolve("not_run");
		});
		child.on("exit", (code) => {
			clearTimeout(timer);
			resolve(code === 0 ? "signed_out" : "not_run");
		});
	});

/**
 * Clears the instance: Codex's own sign-out first, then the session store, the sign-in
 * files and the locks by name, then the signed-out mark. Run only while the adapter is
 * stopped. Answers what the harness's own sign-out did.
 */
export async function clearInstance(
	instance: Pick<Instance, "home" | "dataDir">,
	program: string,
	runner: SignOutRunner = runCodexLogout,
): Promise<SignOutOutcome> {
	const paths = homePaths(instance);
	const outcome = existsSync(paths.codexHome)
		? await runner(program, paths.codexHome, paths.osHome)
		: "not_run";
	removeSessionStore(paths.codexHome);
	for (const name of SIGN_IN_NAMES) rmSync(join(paths.codexHome, name), { force: true });
	mkdirSync(instance.dataDir, { recursive: true });
	writeFileSync(
		join(instance.dataDir, SIGNED_OUT_FILE),
		`${JSON.stringify({ signedOut: true })}\n`,
		{
			mode: 0o600,
		},
	);
	return outcome;
}

/**
 * The instance's sign-in as far as the package can tell without reading a credential:
 * `not_signed_in` after the package signed it out and before a sign-in file appears;
 * otherwise `unknown`. A sign-in file present removes the mark.
 */
export function signInState(instance: Pick<Instance, "home" | "dataDir">): SignInState {
	const mark = join(instance.dataDir, SIGNED_OUT_FILE);
	if (!existsSync(mark)) return "unknown";
	if (existsSync(join(homePaths(instance).codexHome, SIGN_IN_FILE))) {
		rmSync(mark, { force: true });
		return "unknown";
	}
	return "not_signed_in";
}
