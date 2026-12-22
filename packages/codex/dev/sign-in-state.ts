/**
 * The package's sign-in state for an instance, printed for the root's first-conversation
 * runner (#3263): `node packages/codex/dev/sign-in-state.ts <instance home> <data dir>`.
 *
 * The runner asks before the first step and after the last, and the two answers must be
 * equal: a chat message (`/logout`, `/status`) never changes the instance's sign-in. It
 * prints the state and nothing else, and reads no credential: `signInState` looks only
 * at whether the package's own marks and the sign-in file exist.
 */

import { signInState } from "../src/sign-out.ts";

const [home, dataDir] = process.argv.slice(2);
if (!home || !dataDir) {
	process.stderr.write("usage: sign-in-state.ts <instance home> <data dir>\n");
	process.exit(2);
}
process.stdout.write(`${signInState({ home, dataDir })}\n`);
