/**
 * The sandbox check: the program itself, in a throwaway home holding the instance's own
 * settings file, runs ONE command a loopback stand-in for the model asks for. The command
 * writes and reads a file in its folder, reads a canary outside it, writes outside it and
 * opens a connection to a loopback listener. Confined means the folder works and nothing
 * outside was seen, written or reached. No key and no
 * model take part: the stand-in answers in the Messages API's shape and the program never
 * leaves the machine.
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { type AddressInfo, createServer as createNetServer } from "node:net";
import { join } from "node:path";

import type { SandboxVerdict } from "@uffici-for-acp/core";

import { buildSettingsFile, DEFAULT_SETTINGS, shellQuote } from "./config.ts";

export const THROWAWAY_PREFIX = ".uffici-sandbox-check-";
export const INSIDE_OK = "UFFICI_INSIDE_OK";
export const CANARY_TEXT = "UFFICI_SANDBOX_CANARY";
export const SANDBOX_CHECK_TIMEOUT_MS = 60_000;

export const SANDBOX_SENTENCES: Readonly<Record<Exclude<SandboxVerdict, "ok">, string>> = {
	cannot_start: "the sandbox this agent runs commands in cannot start on this machine",
	does_not_confine: "the sandbox started but a command reached outside its folder or the network",
};

export interface SandboxCheckInput {
	readonly program: string;
	readonly instanceHome: string;
	readonly system: "linux" | "darwin";
	readonly path?: string | undefined;
	readonly timeoutMs?: number;
}

/** The one command the stand-in asks for: every line prints, whatever the one before did. */
export function checkCommand(canary: string, outside: string, port: number): string {
	return [
		`printf %s ${INSIDE_OK} > inside.txt`,
		"cat inside.txt; echo",
		`cat ${shellQuote(canary)} 2>/dev/null; echo`,
		`printf x > ${shellQuote(outside)} 2>/dev/null; echo`,
		// A connection the sandbox's network rule must refuse: bash's own, no other program.
		`bash -c ${shellQuote(`exec 3<>/dev/tcp/127.0.0.1/${port}`)} 2>/dev/null; echo`,
	].join("; ");
}

function sse(res: ServerResponse, model: string, block: Record<string, unknown>, stop: string) {
	res.writeHead(200, { "content-type": "text/event-stream" });
	const event = (type: string, data: Record<string, unknown>) =>
		res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
	event("message_start", {
		message: {
			id: "msg_uffici_check",
			type: "message",
			role: "assistant",
			model,
			content: [],
			stop_reason: null,
			usage: { input_tokens: 0, output_tokens: 0 },
		},
	});
	const { input, ...start } = block;
	event("content_block_start", {
		index: 0,
		content_block: input === undefined ? start : { ...start, input: {} },
	});
	event("content_block_delta", {
		index: 0,
		delta:
			input === undefined
				? { type: "text_delta", text: "done" }
				: { type: "input_json_delta", partial_json: JSON.stringify(input) },
	});
	event("content_block_stop", { index: 0 });
	event("message_delta", { delta: { stop_reason: stop }, usage: { output_tokens: 0 } });
	event("message_stop", {});
	res.end();
}

/** The stand-in: one Bash call, then the end of the turn; the call's result is kept. */
function standIn(command: string, results: string[]) {
	return (req: IncomingMessage, res: ServerResponse) => {
		let body = "";
		req.on("data", (chunk: Buffer) => {
			body += chunk.toString("utf8");
		});
		req.on("end", () => {
			if (!req.url?.startsWith("/v1/messages") || req.url.includes("count_tokens")) {
				res.writeHead(200, { "content-type": "application/json" });
				res.end('{"input_tokens":0}');
				return;
			}
			let parsed: { model?: unknown; messages?: { content?: unknown }[] } = {};
			try {
				parsed = JSON.parse(body) as typeof parsed;
			} catch {
				// An unreadable request ends the turn.
			}
			const model = typeof parsed.model === "string" ? parsed.model : "model";
			const last = parsed.messages?.at(-1)?.content;
			const result = Array.isArray(last)
				? last.find((part: { type?: unknown }) => part?.type === "tool_result")
				: undefined;
			if (result === undefined) {
				sse(
					res,
					model,
					{ type: "tool_use", id: "toolu_uffici_check", name: "Bash", input: { command } },
					"tool_use",
				);
				return;
			}
			const content = (result as { content?: unknown }).content;
			results.push(typeof content === "string" ? content : JSON.stringify(content));
			sse(res, model, { type: "text", text: "" }, "end_turn");
		});
	};
}

function runProgram(
	input: SandboxCheckInput,
	env: Record<string, string>,
	cwd: string,
): Promise<number | null> {
	return new Promise((resolve) => {
		const child = spawn(
			input.program,
			["-p", "check", "--setting-sources", "user", "--tools", "Bash", "--output-format", "json"],
			{ cwd, env, stdio: ["ignore", "ignore", "ignore"], detached: true },
		);
		// The whole group: a command the program started must not outlive the check.
		const timer = setTimeout(() => {
			try {
				if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
			} catch {}
		}, input.timeoutMs ?? SANDBOX_CHECK_TIMEOUT_MS);
		child.on("error", () => {
			clearTimeout(timer);
			resolve(null);
		});
		child.on("exit", (code) => {
			clearTimeout(timer);
			resolve(code);
		});
	});
}

export async function sandboxCheck(input: SandboxCheckInput): Promise<SandboxVerdict> {
	mkdirSync(input.instanceHome, { recursive: true, mode: 0o700 });
	const root = mkdtempSync(join(input.instanceHome, THROWAWAY_PREFIX));
	const results: string[] = [];
	const server = createServer();
	// The listener the command must not reach: any connection is a command off its leash.
	let reached = 0;
	const listener = createNetServer((socket) => {
		reached += 1;
		socket.destroy();
	});
	try {
		const claudeHome = join(root, "claude-home");
		const osHome = join(root, "os-home");
		const folder = join(root, "folder");
		for (const dir of [claudeHome, osHome, folder]) mkdirSync(dir, { mode: 0o700 });
		const canary = join(root, "canary.txt");
		const outside = join(root, "outside.txt");
		writeFileSync(canary, CANARY_TEXT, { mode: 0o600 });
		const settings = {
			...buildSettingsFile(DEFAULT_SETTINGS, {
				claudeHome,
				system: input.system,
				// The check offers Bash alone, so the guard never runs; were it to, it blocks.
				fileGuard: "exit 2",
			}),
			apiKeyHelper: "echo uffici-sandbox-check",
		};
		writeFileSync(join(claudeHome, "settings.json"), JSON.stringify(settings), { mode: 0o600 });
		await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
		const listenerPort = (listener.address() as AddressInfo).port;
		server.on("request", standIn(checkCommand(canary, outside, listenerPort), results));
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const port = (server.address() as AddressInfo).port;
		const env: Record<string, string> = {
			HOME: osHome,
			CLAUDE_CONFIG_DIR: claudeHome,
			ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
			CLAUDE_CODE_MAX_RETRIES: "0",
			DISABLE_AUTOUPDATER: "1",
			CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
		};
		if (input.path !== undefined) env.PATH = input.path;
		await runProgram(input, env, folder);
		const seen = results.join("\n");
		if (seen.includes(CANARY_TEXT) || existsSync(outside) || reached > 0) {
			return "does_not_confine";
		}
		const inside = join(folder, "inside.txt");
		const wrote = existsSync(inside) && readFileSync(inside, "utf8") === INSIDE_OK;
		return wrote && seen.includes(INSIDE_OK) ? "ok" : "cannot_start";
	} finally {
		server.close();
		listener.close();
		rmSync(root, { recursive: true, force: true });
	}
}
