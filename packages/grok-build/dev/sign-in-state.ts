/**
 * The package's sign-in state for an instance, printed for the root's first-conversation
 * runner: `node packages/grok-build/dev/sign-in-state.ts <instance home> <data dir>`.
 *
 * The runner asks before the first step and after the last, and the two answers must be
 * equal: a chat message never changes the instance's sign-in. It prints the one method
 * this package offers and whether its key file is there, and reads no credential:
 * `hasKeyFile` looks only at the key file's size, never its bytes.
 */

import { hasKeyFile } from "../src/home.ts";

const [home, dataDir] = process.argv.slice(2);
if (!home || !dataDir) {
	process.stderr.write("usage: sign-in-state.ts <instance home> <data dir>\n");
	process.exit(2);
}
process.stdout.write(`api_key ${hasKeyFile({ home, dataDir }) ? "key_file" : "no_key_file"}\n`);
