/**
 * The package's sign-in state for an instance, printed for the root's first-conversation
 * runner: `node packages/claude-code/dev/sign-in-state.ts <instance home> <data dir>`.
 *
 * The runner asks before the first step and after the last, and the two answers must be
 * equal: a chat message (`/logout`, `/login`) never changes the instance's sign-in. It
 * prints the method in force and whether its sign-in file is there, and reads no
 * credential: `hasKeyFile` looks only at the key file's size, never its bytes. What the
 * last turn answered is not part of it: a model's refusal is not a sign-in change.
 */

import { hasKeyFile, signInMethodOf } from "../src/home.ts";

const [home, dataDir] = process.argv.slice(2);
if (!home || !dataDir) {
	process.stderr.write("usage: sign-in-state.ts <instance home> <data dir>\n");
	process.exit(2);
}
const instance = { home, dataDir };
process.stdout.write(
	`${signInMethodOf(instance)} ${hasKeyFile(instance) ? "key_file" : "no_key_file"}\n`,
);
