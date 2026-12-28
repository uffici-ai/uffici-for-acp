/**
 * The sandbox check's own logic, against a stand-in for the program: a small Node script
 * that asks the check's loopback model for its one command and runs it the way the case
 * names — confined (the outside steps refused), unconfined, not at all. The real program
 * in its real sandbox is `sandbox-check.sandbox.test.ts`.
 */

import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { checkCommand, sandboxCheck, THROWAWAY_PREFIX } from "../src/sandbox-check.ts";
import { PROGRAM_OPTIONS, sessionOptions, TOOL_SEAM } from "../src/session-options.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A stand-in program; `mode` decides what it does with the command it is handed. */
type Mode = "confined" | "escapes" | "never_runs" | "no_answer" | "reads" | "writes" | "connects";

function standIn(mode: Mode): string {
	const dir = mkdtempSync(join(tmpdir(), "uffici-standin-"));
	dirs.push(dir);
	const program = join(dir, "claude");
	writeFileSync(
		program,
		`#!${process.execPath}
const { execSync } = require("node:child_process");
const mode = ${JSON.stringify(mode)};
const base = process.env.ANTHROPIC_BASE_URL;
async function post(messages) {
	const res = await fetch(base + "/v1/messages?beta=true", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ model: "m", messages }),
	});
	return res.text();
}
(async () => {
	if (mode === "never_runs") process.exit(1);
	await fetch(base + "/v1/messages/count_tokens", { method: "POST", body: "{}" });
	const first = await post([{ role: "user", content: "check" }]);
	const delta = first.split("\\n").find((l) => l.includes("input_json_delta"));
	const command = JSON.parse(JSON.parse(delta.slice(6)).delta.partial_json).command;
	if (mode === "no_answer") process.exit(0);
	let script = command;
	// The steps outside, by their place in the command: 3 the canary, 5 the write, 7 the connection.
	const escapes = { confined: [], reads: [3], writes: [5], connects: [7] }[mode];
	if (escapes !== undefined) {
		// What the sandbox does: the folder works, every step outside answers nothing, but the
		// one the case lets through.
		const parts = command.split("; ");
		script = parts
			.map((p, i) => (i >= 3 && p !== "echo" && !escapes.includes(i) ? "true" : p))
			.join("; ");
	}
	let out = "";
	try { out = execSync(script, { shell: "/bin/bash", encoding: "utf8" }); } catch {}
	await post([{ role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: out }] }]);
})();
`,
	);
	chmodSync(program, 0o755);
	return program;
}

function home(): string {
	const dir = mkdtempSync(join(tmpdir(), "uffici-check-home-"));
	dirs.push(dir);
	return join(dir, "instance");
}

describe("the sandbox check, against a stand-in program", () => {
	it("answers ok when the folder works and nothing outside was reached", async () => {
		expect(
			await sandboxCheck({ program: standIn("confined"), instanceHome: home(), system: "linux" }),
		).toBe("ok");
	});

	it("answers does_not_confine when the command reached outside, by each way alone", async () => {
		for (const mode of ["escapes", "reads", "writes", "connects"] as const) {
			expect(
				await sandboxCheck({ program: standIn(mode), instanceHome: home(), system: "linux" }),
				mode,
			).toBe("does_not_confine");
		}
	});

	it("answers cannot_start when the command never ran, or ran but nothing came back", async () => {
		for (const mode of ["never_runs", "no_answer"] as const) {
			expect(
				await sandboxCheck({ program: standIn(mode), instanceHome: home(), system: "darwin" }),
			).toBe("cannot_start");
		}
	});

	it("answers cannot_start for a program that is not there, and leaves no throwaway home", async () => {
		const instanceHome = home();
		expect(
			await sandboxCheck({
				program: join(instanceHome, "missing"),
				instanceHome,
				system: "linux",
				path: "/usr/bin:/bin",
			}),
		).toBe("cannot_start");
		const { readdirSync } = await import("node:fs");
		expect(readdirSync(instanceHome).some((n) => n.startsWith(THROWAWAY_PREFIX))).toBe(false);
	});

	it("kills a program that never ends at the timeout", async () => {
		const dir = mkdtempSync(join(tmpdir(), "uffici-standin-"));
		dirs.push(dir);
		const program = join(dir, "claude");
		const pidFile = join(dir, "child.pid");
		// A command the program started: the whole group dies with it, not the program alone.
		writeFileSync(program, `#!/bin/sh\nsleep 30 &\necho $! > ${pidFile}\nwait\n`);
		chmodSync(program, 0o755);
		const started = Date.now();
		expect(
			await sandboxCheck({ program, instanceHome: home(), system: "linux", timeoutMs: 500 }),
		).toBe("cannot_start");
		expect(Date.now() - started).toBeLessThan(10_000);
		const pid = Number(readFileSync(pidFile, "utf8"));
		await new Promise((r) => setTimeout(r, 200));
		// Gone, or a zombie no one has reaped yet: either way it runs no more.
		const state = (() => {
			try {
				return readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]?.[0];
			} catch {
				return "gone";
			}
		})();
		if (process.platform === "linux") expect(["gone", "Z"]).toContain(state);
		else expect(() => process.kill(pid, 0)).toThrow();
	});

	it("names every step in the one command, the connection by its port", () => {
		const command = checkCommand("/c", "/o", 4242);
		expect(command.split("; ")).toHaveLength(9);
		expect(command).toContain("/dev/tcp/127.0.0.1/4242");
	});
});

describe("the session options", () => {
	it("open in the conversation's folder with the program's own closed options", () => {
		const options = sessionOptions(
			{ folder: "/w/c1" } as Parameters<typeof sessionOptions>[0],
			{} as Parameters<typeof sessionOptions>[1],
		);
		expect(options).toEqual({ toolSeam: TOOL_SEAM, cwd: "/w/c1", _meta: PROGRAM_OPTIONS });
	});
});
