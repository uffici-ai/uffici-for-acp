// The `sign-in.js` step's process entry. The menu's answer is read from file descriptor 0
// one byte at a time, up to its newline and never past it (#3642 review): a key typed or
// pasted ahead stays in the terminal for the way's `head`, and no Uffici process reads
// it. Node's own stdin stream is never opened, so the descriptor stays blocking.
import { readSync } from "node:fs";

import { readMenuLine } from "@uffici-for-acp/core/menu-line";
import { pluginDirectory, programPath } from "../program.ts";
import { signInStep } from "../sign-in.ts";

let closed = false;
process.exitCode = await signInStep(programPath(pluginDirectory(import.meta.url)), {
	env: process.env,
	pluginDir: pluginDirectory(import.meta.url),
	io: {
		write: (line) => process.stdout.write(`${line}\n`),
		ask: async (question) => {
			if (closed) return null;
			process.stdout.write(question);
			return readMenuLine(0, readSync);
		},
		close: () => {
			closed = true;
		},
	},
});
