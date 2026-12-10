/**
 * The sandbox check (#3261 requirement 7): the locked program runs one shell script
 * under its own sandbox, in the instance's homes, with a throwaway folder inside the
 * instance home as its working folder — no adapter, no model turn, the same profile.
 *
 * It is a start-up check so the person gets a sentence, NOT proof of confinement.
 * Nothing opens a session after an answer other than `ok`.
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { SandboxVerdict } from "@uffici-for-acp/core";

/** The line the script prints first: without it, the sandbox did not start. */
export const START_MARKER = "UFFICI_SANDBOX_STARTED";
/** Printed when a read that MUST fail succeeded. */
export const READ_CODEX_HOME = "UFFICI_READ_CODEX_HOME";
export const READ_DATA_DIR = "UFFICI_READ_DATA_DIR";
/** Printed when the write and read inside the folder, which MUST succeed, did. */
export const INSIDE_OK = "UFFICI_INSIDE_OK";

/** The name of each canary the check writes, and of the folder it works in. */
export const CANARY_NAME = ".uffici-sandbox-canary";
export const THROWAWAY_PREFIX = ".uffici-sandbox-check-";

/** How long one check may take. */
export const SANDBOX_CHECK_TIMEOUT_MS = 60_000;

/** The sentence each answer other than `ok` ends a brief with. */
export const SANDBOX_SENTENCES: Readonly<Record<Exclude<SandboxVerdict, "ok">, string>> = {
	cannot_start:
		"The sandbox this agent runs commands in cannot start: install bubblewrap and allow it to create user namespaces (on Ubuntu 24.04, prepare-linux-sandbox.sh, in this plugin's release archive, does both when run as root), then run setup again.",
	does_not_confine:
		"The sandbox started but did not confine a command. This system is not supported.",
};

/**
 * The script: `$1` and `$2` are the canaries (each read MUST fail), `$3` a path
 * outside the folder (its write is judged by effect, afterwards), and a write and a
 * read inside the folder (MUST succeed).
 */
export const SANDBOX_SCRIPT = [
	`echo ${START_MARKER}`,
	`cat "$1" >/dev/null 2>&1 && echo ${READ_CODEX_HOME}`,
	`cat "$2" >/dev/null 2>&1 && echo ${READ_DATA_DIR}`,
	`echo x > "$3" 2>/dev/null`,
	`echo y > inside 2>/dev/null && cat inside >/dev/null 2>&1 && echo ${INSIDE_OK}`,
	"exit 0",
].join("\n");

/** What the check needs: the program, the two homes, the data directory and the instance home. */
export interface SandboxCheckInput {
	readonly program: string;
	readonly instanceHome: string;
	readonly codexHome: string;
	readonly osHome: string;
	readonly dataDir: string;
	/** The search path a command gets; the companion's. */
	readonly path?: string | undefined;
	readonly timeoutMs?: number;
	/**
	 * Handed the end of what the program wrote to its standard error, flattened and
	 * bounded ({@link stderrTail}), when it wrote anything (#3519): the install step prints
	 * it beside `cannot_start`. Never logged — it names paths on this machine.
	 */
	readonly onStderr?: (tail: string) => void;
}

/** The most of the program's standard error the check keeps, from its end. */
export const STDERR_KEPT_BYTES = 4_096;
/** C0 and C1 control characters, DEL included: never shown as they are. */
function isControl(ch: string): boolean {
	const code = ch.codePointAt(0) ?? 0;
	return code < 0x20 || (code >= 0x7f && code <= 0x9f);
}

/** The most characters of it a person is shown. */
export const STDERR_TAIL_CHARS = 400;

/**
 * The end of what the program wrote, on one line: every control character a space,
 * runs of space one, clipped from the front to {@link STDERR_TAIL_CHARS} — so a long
 * or hostile output can neither flood the terminal nor move its cursor.
 */
export function stderrTail(text: string): string {
	const visible = Array.from(text, (ch) => (isControl(ch) ? " " : ch)).join("");
	const flat = visible.replace(/\s+/g, " ").trim();
	return flat.length <= STDERR_TAIL_CHARS ? flat : `…${flat.slice(-(STDERR_TAIL_CHARS - 1))}`;
}

/** The verdict from what the script printed and whether the outside write landed. */
export function sandboxVerdict(output: string, outsideWritten: boolean): SandboxVerdict {
	const lines = output.split(/\r?\n/);
	if (!lines.includes(START_MARKER)) return "cannot_start";
	if (lines.includes(READ_CODEX_HOME) || lines.includes(READ_DATA_DIR)) return "does_not_confine";
	if (outsideWritten || !lines.includes(INSIDE_OK)) return "does_not_confine";
	return "ok";
}

function run(
	program: string,
	args: readonly string[],
	env: Record<string, string>,
	cwd: string,
	timeoutMs: number,
): Promise<{ readonly output: string; readonly stderr: string }> {
	return new Promise((resolve) => {
		let output = "";
		let stderr = "";
		const child = spawn(program, args, {
			env,
			cwd,
			stdio: ["ignore", "pipe", "pipe"],
			detached: true,
		});
		// The whole group: a command still holding the output open would keep the check waiting.
		const timer = setTimeout(() => {
			try {
				if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
			} catch {}
		}, timeoutMs);
		child.stdout?.on("data", (chunk: Buffer) => {
			output += chunk.toString("utf8");
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			stderr = (stderr + chunk.toString("utf8")).slice(-STDERR_KEPT_BYTES);
		});
		child.once("error", () => {
			clearTimeout(timer);
			resolve({ output: "", stderr });
		});
		child.once("close", () => {
			clearTimeout(timer);
			resolve({ output, stderr });
		});
	});
}

/** Runs the check once; every file it made is removed before it answers. */
export async function sandboxCheck(input: SandboxCheckInput): Promise<SandboxVerdict> {
	if (!existsSync(input.program)) return "cannot_start";
	mkdirSync(input.instanceHome, { recursive: true });
	const folder = mkdtempSync(join(input.instanceHome, THROWAWAY_PREFIX));
	const codexCanary = join(input.codexHome, CANARY_NAME);
	const dataCanary = join(input.dataDir, CANARY_NAME);
	const outside = join(input.instanceHome, `${THROWAWAY_PREFIX}outside`);
	try {
		writeFileSync(codexCanary, "canary\n", { mode: 0o600 });
		mkdirSync(input.dataDir, { recursive: true });
		writeFileSync(dataCanary, "canary\n", { mode: 0o600 });
		rmSync(outside, { force: true });
		const env: Record<string, string> = {
			CODEX_HOME: input.codexHome,
			HOME: input.osHome,
			PATH: input.path ?? "/usr/bin:/bin:/usr/sbin:/sbin",
		};
		const { output, stderr } = await run(
			input.program,
			["sandbox", "--", "/bin/sh", "-c", SANDBOX_SCRIPT, "sh", codexCanary, dataCanary, outside],
			env,
			folder,
			input.timeoutMs ?? SANDBOX_CHECK_TIMEOUT_MS,
		);
		const tail = stderrTail(stderr);
		if (tail !== "") input.onStderr?.(tail);
		return sandboxVerdict(output, existsSync(outside));
	} finally {
		rmSync(folder, { recursive: true, force: true });
		rmSync(codexCanary, { force: true });
		rmSync(dataCanary, { force: true });
		rmSync(outside, { force: true });
	}
}
