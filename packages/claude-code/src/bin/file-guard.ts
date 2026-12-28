/**
 * The program's `PreToolUse` hook: reads the call on stdin and answers allow or deny on
 * stdout. Anything it cannot read is denied: a guard that fails open is no guard.
 */

import { hookOutput, judge, NO_FOLDER_REASON } from "../file-guard.ts";

const chunks: Buffer[] = [];
process.stdin.on("data", (chunk: Buffer) => chunks.push(chunk));
process.stdin.on("end", () => {
	let input: unknown;
	try {
		input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
	} catch {
		process.stdout.write(`${hookOutput({ decision: "deny", reason: NO_FOLDER_REASON })}\n`);
		return;
	}
	process.stdout.write(`${hookOutput(judge(input, process.env.CLAUDE_PROJECT_DIR))}\n`);
});
