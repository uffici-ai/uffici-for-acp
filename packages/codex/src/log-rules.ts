/**
 * The Codex package's own log rules (#3421 requirement 2): the core kit's credential-store
 * rule over the codex home, and this package's judgement of its adapter's stderr.
 */

import type { LogEntry } from "@uffici-for-acp/core";
import {
	CREDENTIAL_PATH_MARK,
	credentialStoreLogRules,
	EMAIL_MARK,
} from "@uffici-for-acp/core/kit";

export { CREDENTIAL_PATH_MARK, EMAIL_MARK };

/**
 * Whether the harness's stderr ships at all (requirement 5): `true` until the real-adapter
 * judgement (#3422) finds a prompt or a command's output in it, when it becomes `false`
 * and no `harness` line ships.
 */
export const SHIP_KIND_STDERR: boolean = true;

/** The rules for one instance's codex home; a test passes the other `shipStderr`. */
export function codexLogRules(
	codexHome: string,
	shipStderr: boolean = SHIP_KIND_STDERR,
): (entry: LogEntry) => LogEntry | null {
	return credentialStoreLogRules(codexHome, shipStderr);
}
