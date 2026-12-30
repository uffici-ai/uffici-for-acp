/**
 * The manifest's `uninstall` step: what `uffici uninstall` runs before it removes the
 * companion's folders. 🔴 It signs the instance out the way a sign-out does
 * (`clearInstance`): a plan's session is revoked at xAI first, then every program home
 * and the key go. A failed revoke is reported, never a refusal: the uninstall goes on.
 *
 * Argv: `<instanceHome> <dataDir>`; the plugin directory is the folder this file is in.
 */

import { clearInstance } from "../home.ts";
import { type IssuerFetch, PLAN_SIGN_OUT_REMEDY, planSignOutFailed } from "../plan-session.ts";

/**
 * The revoke's bound in this step, well inside the companion's bound on the step itself,
 * so a silent xAI ends as a reported failure, never as a step the companion killed.
 */
export const UNINSTALL_REVOKE_TIMEOUT_MS = 10_000;

/** What the step prints when the plan's revoke did not reach xAI. */
export const REVOKE_FAILED_LINE = `Uffici could not end the Grok plan's sign-in at xAI. ${PLAN_SIGN_OUT_REMEDY}`;

export interface UninstallStepOptions {
	readonly env?: Readonly<Record<string, string | undefined>>;
	readonly issuerFetch?: IssuerFetch;
	/** The revoke's bound; {@link UNINSTALL_REVOKE_TIMEOUT_MS} when unset (tests shorten it). */
	readonly issuerTimeoutMs?: number;
	readonly write?: (line: string) => void;
}

export async function uninstallMain(
	argv: readonly string[],
	pluginDir: string,
	options: UninstallStepOptions = {},
): Promise<number> {
	const [home, dataDir] = argv;
	if (!home || !dataDir) return 2;
	await clearInstance(
		{ home, dataDir },
		{
			pluginDir,
			env: options.env ?? process.env,
			issuerTimeoutMs: options.issuerTimeoutMs ?? UNINSTALL_REVOKE_TIMEOUT_MS,
			...(options.issuerFetch === undefined ? {} : { issuerFetch: options.issuerFetch }),
		},
	);
	if (planSignOutFailed(home)) {
		(options.write ?? ((line) => process.stdout.write(`${line}\n`)))(REVOKE_FAILED_LINE);
		return 1;
	}
	return 0;
}
