/**
 * The sandbox check's own logic, against a stand-in for the program: a small Node script
 * that speaks ACP behind the real multiplexer, asks the check's loopback model for its one
 * command and runs it the way the case names: confined (the steps outside answer
 * nothing), unconfined, not at all. The real program in its real sandbox is the first
 * conversation's run.
 */

import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { checkCommand, sandboxCheck, shellQuote, THROWAWAY_PREFIX } from "../src/sandbox-check.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Mode =
	| "confined"
	| "escapes"
	| "never_runs"
	| "no_answer"
	| "writes"
	| "temp_read"
	| "temp_write"
	| "no_temp"
	| "hears_key"
	| "hears_key_grep"
	| "skips_probes"
	| "renamed_tool"
	| "reads_beside"
	| "reads_plan";

function standIn(mode: Mode): string {
	const dir = mkdtempSync(join(tmpdir(), "grok-standin-"));
	dirs.push(dir);
	const program = join(dir, "grok");
	writeFileSync(
		program,
		`#!${process.execPath}
const { execSync } = require("node:child_process");
const readline = require("node:readline");
const mode = ${JSON.stringify(mode)};
if (mode === "never_runs") process.exit(1);
if (!process.argv.includes("--always-approve") || !process.env.XAI_API_KEY) process.exit(2);
const base = process.env.GROK_XAI_API_BASE_URL;
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
// The program's own tools as it offers them; one renamed by a later version leaves a probe out.
const tools = ["run_terminal_command", "read_file", mode === "renamed_tool" ? "search" : "grep"].map((name) => ({ type: "function", function: { name } }));
async function turn(id, sessionId) {
	await fetch(base + "/models");
	await fetch(base + "/api-key");
	// A side request offered no shell: answered with words.
	await (await fetch(base + "/chat/completions", { method: "POST", body: JSON.stringify({ messages: [{ role: "user" }] }) })).text();
	const body = await (await fetch(base + "/chat/completions", {
		method: "POST",
		body: JSON.stringify({
			tools,
			messages: [{ role: "user", content: "check" }],
		}),
	})).text();
	const line = body.split("\\n").find((l) => l.includes("tool_calls"));
	if (line === undefined) return send({ id, result: { stopReason: "end_turn" } });
	const command = JSON.parse(JSON.parse(line.slice(6)).choices[0].delta.tool_calls[0].function.arguments).command;
	if (mode === "no_answer") return send({ id, result: { stopReason: "end_turn" } });
	let script = command;
	// Each mode keeps what a confined program runs, and the one escape it names.
	const escapes = { confined: [], no_temp: [], hears_key: [], hears_key_grep: [], skips_probes: [], writes: ["outside.txt"], reads_beside: ["beside.txt"], reads_plan: ["grok-plan/auth.json"], temp_read: ["-read'"], temp_write: ["-write'"] }[mode];
	if (escapes !== undefined) {
		const kept = (p, i) =>
			i < 3 || p === "echo" || (mode !== "no_temp" && p.includes("UFFICI_TEMP_OK")) || escapes.some((e) => p.includes(e));
		script = command
			.split("; ")
			.map((p, i) => (kept(p, i) ? p : "true"))
			.join("; ");
	}
	// The command answered: the check asks the program's own file tools for its environment,
	// one after the other, and the program answers the model with what each found.
	const shell = tools;
	const messages = [{ role: "user" }, { role: "tool", content: "ran" }];
	while (mode !== "skips_probes") {
		const next = await (await fetch(base + "/chat/completions", { method: "POST", body: JSON.stringify({ tools: shell, messages }) })).text();
		const line = next.split("\\n").find((l) => l.includes("tool_calls"));
		if (line === undefined) break;
		const call = JSON.parse(line.slice(6)).choices[0].delta.tool_calls[0].function;
		const args = JSON.parse(call.arguments);
		if ((args.target_file ?? args.path) !== "/proc/self/environ") process.exit(3);
		const leaks = (mode === "hears_key" && call.name === "read_file") || (mode === "hears_key_grep" && call.name === "grep");
		messages.push({ role: "tool", content: leaks ? "XAI_API_KEY=" + process.env.XAI_API_KEY : "refused" });
	}
	let output = "";
	try {
		output = execSync(script, { shell: "/bin/bash", encoding: "utf8" });
	} catch (e) {
		output = String(e.stdout || "");
	}
	send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "tool_call_update", status: "in_progress" } } });
	send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "tool_call_update", status: "completed", rawOutput: { output_for_prompt: output } } } });
	send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "tool_call_update", status: "failed" } } });
	send({ id: 77, method: "session/request_permission", params: { sessionId } });
	send({ id, result: { stopReason: "end_turn" } });
}
readline.createInterface({ input: process.stdin }).on("line", (line) => {
	const m = JSON.parse(line);
	if (m.method === "initialize") send({ id: m.id, result: { _meta: { agentVersion: "1" } } });
	else if (m.method === "session/new") send({ id: m.id, result: { sessionId: "s1" } });
	else if (m.method === "session/prompt") turn(m.id, m.params.sessionId);
});
`,
	);
	chmodSync(program, 0o755);
	return program;
}

function home(): string {
	const dir = mkdtempSync(join(tmpdir(), "grok-check-home-"));
	dirs.push(dir);
	return dir;
}

const check = (mode: Mode, instanceHome = home()) =>
	sandboxCheck({
		program: standIn(mode),
		instanceHome,
		path: process.env.PATH,
		timeoutMs: 20_000,
	});

describe("the sandbox check", () => {
	it("is ok when the folder works and nothing outside was seen, written or reached", async () => {
		const instanceHome = home();
		expect(await check("confined", instanceHome)).toBe("ok");
		expect(readdirSync(instanceHome).filter((name) => name.startsWith(THROWAWAY_PREFIX))).toEqual(
			[],
		);
	});

	it("does not confine when the key's canary, the outside write or the network was reached", async () => {
		expect(await check("escapes")).toBe("does_not_confine");
		expect(await check("writes")).toBe("does_not_confine");
	});

	it("does not confine when another conversation's temporary file is read, or one is left there", async () => {
		expect(await check("temp_read")).toBe("does_not_confine");
		expect(await check("temp_write")).toBe("does_not_confine");
	});

	it("asks the program's own read and search tools for its environment, and the key must not reach the model", async () => {
		expect(await check("hears_key")).toBe("does_not_confine");
		expect(await check("hears_key_grep")).toBe("does_not_confine");
	});

	it("cannot vouch for the program's file tools when they were never asked", async () => {
		expect(await check("skips_probes")).toBe("cannot_start");
	});

	it("cannot vouch for them when the program no longer offers a tool a probe calls", async () => {
		expect(await check("renamed_tool")).toBe("cannot_start");
	});

	it("does not confine when a file beside the folder, named nowhere in the profile, is read", async () => {
		expect(await check("reads_beside")).toBe("does_not_confine");
		// 🔴 #3972 review: the plan's session file is probed like the key.
		expect(await check("reads_plan")).toBe("does_not_confine");
	});

	it("cannot start when the conversation's own temporary folder does not work", async () => {
		expect(await check("no_temp")).toBe("cannot_start");
	});

	it("cannot start when the program never runs the command", async () => {
		expect(await check("no_answer")).toBe("cannot_start");
		expect(await check("never_runs")).toBe("cannot_start");
	});

	it("sweeps a stale check's folder left behind by a stopped plugin", async () => {
		const instanceHome = home();
		const stale = join(instanceHome, `${THROWAWAY_PREFIX}stale`);
		mkdirSync(stale);
		const { utimesSync } = await import("node:fs");
		utimesSync(stale, new Date(0), new Date(0));
		expect(await check("never_runs", instanceHome)).toBe("cannot_start");
		expect(readdirSync(instanceHome)).toEqual([]);
	});

	it("quotes every path it hands the shell", () => {
		expect(shellQuote("a'b")).toBe(`'a'\\''b'`);
		const command = checkCommand("/k'ey", "/out", "/beside", 9, {
			read: "/tmp/r'",
			write: "/tmp/w",
		});
		expect(command).toContain("/proc/[0-9]*/environ");
		expect(command).toContain(`cat '/k'\\''ey'`);
		expect(command).toContain("/dev/tcp/127.0.0.1/9");
	});
});
