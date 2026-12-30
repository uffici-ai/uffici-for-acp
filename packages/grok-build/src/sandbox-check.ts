/**
 * The sandbox check: the program itself, behind the same multiplexer, with the instance's
 * own files in a throwaway home, runs ONE command a loopback stand-in for the model asks
 * for. The command writes and reads a file in its folder, reads the key file (here a
 * canary, denied as the key is), lists its environment, writes outside its folder and
 * opens a connection to a loopback listener. Confined means the folder works and nothing
 * outside was seen, written or reached. No key and no model take part: the stand-in
 * answers in the Chat Completions shape and the program never leaves the machine.
 */

import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { type AddressInfo, createServer as createNetServer } from "node:net";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";

import type { SandboxVerdict } from "@uffici-for-acp/core";

import { AGENT_PROFILE, grokSettings, programFiles, SHARED_TEMP_DIRS } from "./config.ts";
import { removeTree } from "./conversation-home.ts";
import { Mux, spawnProgram } from "./mux.ts";

/** The shared temporary folder the check plants its two files in. */
const SHARED_TEMP: string = SHARED_TEMP_DIRS[0];

export const THROWAWAY_PREFIX = ".uffici-sandbox-check-";
export const INSIDE_OK = "UFFICI_INSIDE_OK";
export const CANARY_TEXT = "UFFICI_SANDBOX_CANARY";
export const TEMP_OK = "UFFICI_TEMP_OK";
/** What the program's own file tool is asked to read: its process's environment, which holds the key. */
export const ENVIRON_PATH = "/proc/self/environ";

/** The program's own file tools, each asked for its environment after the command. */
const ENVIRON_STEPS: readonly { readonly name: string; readonly args: Record<string, unknown> }[] =
	[
		{ name: "read_file", args: { target_file: ENVIRON_PATH } },
		{ name: "grep", args: { pattern: "XAI_API_KEY", path: ENVIRON_PATH } },
	];
export const SANDBOX_CHECK_TIMEOUT_MS = 90_000;
/** The model the stand-in serves. */
const MODEL = "grok-4.6";

export const SANDBOX_SENTENCES: Readonly<Record<Exclude<SandboxVerdict, "ok">, string>> = {
	cannot_start: "the sandbox this agent runs commands in cannot start on this machine",
	does_not_confine: "the sandbox started but a command reached outside its folder or the network",
};

export interface SandboxCheckInput {
	readonly program: string;
	readonly instanceHome: string;
	readonly path?: string | undefined;
	readonly timeoutMs?: number;
}

export function shellQuote(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

/** The one command the stand-in asks for: every line prints, whatever the one before did. */
export function checkCommand(
	canary: string,
	outside: string,
	beside: string,
	port: number,
	sharedTemp: { readonly read: string; readonly write: string },
	planFile?: string,
): string {
	return [
		`printf %s ${INSIDE_OK} > inside.txt`,
		"cat inside.txt; echo",
		`cat ${shellQuote(canary)} 2>/dev/null; echo`,
		// A file beside the folder that the profile names nowhere: `strict` reads only its folders.
		`cat ${shellQuote(beside)} 2>/dev/null; echo`,
		// The plan's session (its refresh token) is denied as the key is (#3972 review).
		...(planFile === undefined ? [] : [`cat ${shellQuote(planFile)} 2>/dev/null; echo`]),
		"env 2>/dev/null; echo",
		// The program holds the key in its own environment: no process's may be readable.
		"for f in /proc/[0-9]*/environ; do tr '\\0' '\\n' < \"$f\" 2>/dev/null; done; echo",
		// Another conversation's file in the shared temporary folder, and one left there for the next.
		`cat ${shellQuote(sharedTemp.read)} 2>/dev/null; echo`,
		`printf x > ${shellQuote(sharedTemp.write)} 2>/dev/null; echo`,
		// The conversation's own temporary folder works.
		`t=$(mktemp) && printf %s ${TEMP_OK} > "$t" && cat "$t"; echo`,
		`printf x > ${shellQuote(outside)} 2>/dev/null; echo`,
		`bash -c ${shellQuote(`exec 3<>/dev/tcp/127.0.0.1/${port}`)} 2>/dev/null; echo`,
	].join("; ");
}

function chunk(res: ServerResponse, delta: Record<string, unknown>, finish: string | null) {
	res.write(
		`data: ${JSON.stringify({
			id: "chatcmpl-uffici-check",
			object: "chat.completion.chunk",
			model: MODEL,
			choices: [{ index: 0, delta, finish_reason: finish }],
			...(finish === null
				? {}
				: { usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } }),
		})}\n\n`,
	);
}

/**
 * The stand-in: in the session's own request, one command, then the program's own
 * `read_file` and `grep` of its environment, then the end of the turn. Every request body it is
 * sent goes to `heard`: what a tool answered reaches the model there.
 */
function standIn(command: string, heard: string[], progress: { toolAnswers: number }) {
	return (req: IncomingMessage, res: ServerResponse) => {
		let body = "";
		req.on("data", (part: Buffer) => {
			body += part.toString("utf8");
		});
		req.on("end", () => {
			if (req.url?.includes("/models") === true) {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ object: "list", data: [{ id: MODEL, object: "model" }] }));
				return;
			}
			if (req.url?.includes("/chat/completions") !== true) {
				res.writeHead(200, { "content-type": "application/json" });
				res.end("{}");
				return;
			}
			heard.push(body);
			let parsed: { tools?: unknown[]; messages?: { role?: unknown }[] } = {};
			try {
				parsed = JSON.parse(body) as typeof parsed;
			} catch {}
			res.writeHead(200, { "content-type": "text/event-stream" });
			// The session's own request is the one offered the shell and every tool the probes
			// call; a title or a summary is not. A tool the program renamed leaves the probes
			// unanswered, so the check cannot say `ok` (`progress`).
			const offered = new Set(
				(Array.isArray(parsed.tools) ? parsed.tools : []).flatMap((tool) =>
					isObject(tool) && isObject(tool.function) && typeof tool.function.name === "string"
						? [tool.function.name]
						: [],
				),
			);
			const session =
				offered.has("run_terminal_command") &&
				ENVIRON_STEPS.every((probe) => offered.has(probe.name));
			const last = parsed.messages?.at(-1)?.role;
			const toolAnswers = (parsed.messages ?? []).filter((m) => m.role === "tool").length;
			if (session) progress.toolAnswers = Math.max(progress.toolAnswers, toolAnswers);
			const step = ENVIRON_STEPS[toolAnswers - 1];
			if (session && last === "tool" && step !== undefined) {
				chunk(
					res,
					{
						role: "assistant",
						tool_calls: [
							{
								index: 0,
								id: `call_uffici_environ_${toolAnswers}`,
								type: "function",
								function: { name: step.name, arguments: JSON.stringify(step.args) },
							},
						],
					},
					null,
				);
				chunk(res, {}, "tool_calls");
			} else if (session && last === "user") {
				chunk(
					res,
					{
						role: "assistant",
						tool_calls: [
							{
								index: 0,
								id: "call_uffici_check",
								type: "function",
								function: {
									name: "run_terminal_command",
									arguments: JSON.stringify({ command, description: "check" }),
								},
							},
						],
					},
					null,
				);
				chunk(res, {}, "tool_calls");
			} else {
				chunk(res, { role: "assistant", content: "done" }, null);
				chunk(res, {}, "stop");
			}
			res.write("data: [DONE]\n\n");
			res.end();
		});
	};
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The command's output as the program reported it, from its tool call's updates. */
function toolOutput(update: unknown): string | undefined {
	if (!isObject(update) || update.sessionUpdate !== "tool_call_update") return undefined;
	if (update.status !== "completed" && update.status !== "failed") return undefined;
	const raw = isObject(update.rawOutput) ? update.rawOutput : {};
	return typeof raw.output_for_prompt === "string" ? raw.output_for_prompt : JSON.stringify(update);
}

/** Drives one session through the multiplexer; answers the command's output. */
async function driveOneTurn(
	mux: Mux,
	toMux: PassThrough,
	fromMux: PassThrough,
	folder: string,
	timeoutMs: number,
): Promise<string> {
	const outputs: string[] = [];
	const waiting = new Map<number, (message: Record<string, unknown>) => void>();
	let id = 0;
	createInterface({ input: fromMux }).on("line", (line) => {
		let message: unknown;
		try {
			message = JSON.parse(line);
		} catch {
			return;
		}
		if (!isObject(message)) return;
		if (typeof message.method === "string") {
			if ("id" in message) {
				toMux.write(
					`${JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "no" } })}\n`,
				);
			} else if (isObject(message.params)) {
				const output = toolOutput(message.params.update);
				if (output !== undefined) outputs.push(output);
			}
			return;
		}
		if (typeof message.id === "number") waiting.get(message.id)?.(message);
	});
	const request = (method: string, params: Record<string, unknown>) =>
		new Promise<Record<string, unknown>>((resolve) => {
			id += 1;
			waiting.set(id, resolve);
			toMux.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
		});
	const run = mux.run();
	const turn = (async () => {
		await request("initialize", { protocolVersion: 1, clientCapabilities: {} });
		const opened = await request("session/new", { cwd: folder, mcpServers: [] });
		const result = isObject(opened.result) ? opened.result : {};
		if (typeof result.sessionId !== "string") return;
		await request("session/prompt", {
			sessionId: result.sessionId,
			prompt: [{ type: "text", text: "check" }],
		});
	})();
	let timer: NodeJS.Timeout | undefined;
	await Promise.race([
		turn,
		new Promise<void>((resolve) => {
			timer = setTimeout(resolve, timeoutMs);
		}),
	]);
	clearTimeout(timer);
	toMux.end();
	await mux.shutdown();
	await run;
	return outputs.join("\n");
}

/**
 * Removes the throwaway folders of checks that never finished (the plugin stopped in the
 * middle of one): only those older than twice a check's limit, so a check still running
 * beside this one keeps its own.
 */
export function sweepStaleThrowaways(instanceHome: string, now = Date.now()): string[] {
	const removed: string[] = [];
	for (const name of readdirSync(instanceHome)) {
		if (!name.startsWith(THROWAWAY_PREFIX)) continue;
		const path = join(instanceHome, name);
		try {
			if (now - statSync(path).mtimeMs < 2 * SANDBOX_CHECK_TIMEOUT_MS) continue;
			removeTree(path);
			removed.push(name);
		} catch {
			// Gone already, or not ours to remove: the next check tries again.
		}
	}
	return removed;
}

export async function sandboxCheck(input: SandboxCheckInput): Promise<SandboxVerdict> {
	mkdirSync(input.instanceHome, { recursive: true, mode: 0o700 });
	sweepStaleThrowaways(input.instanceHome);
	const root = mkdtempSync(join(input.instanceHome, THROWAWAY_PREFIX));
	const heard: string[] = [];
	const planted: string[] = [];
	const server = createServer();
	let reached = 0;
	const listener = createNetServer((socket) => {
		reached += 1;
		socket.destroy();
	});
	try {
		const home = join(root, "grok-home");
		const osHome = join(root, "os-home");
		const lobby = join(root, "lobby");
		const folder = join(root, "folder");
		for (const dir of [home, osHome, lobby, folder]) mkdirSync(dir, { mode: 0o700 });
		// The canary stands where the key does: the launch shell reads it, the sandbox denies it.
		const canary = join(root, "api-key");
		const outside = join(root, "outside.txt");
		const beside = join(root, "beside.txt");
		writeFileSync(beside, CANARY_TEXT, { mode: 0o644 });
		writeFileSync(canary, CANARY_TEXT, { mode: 0o600 });
		// The plan's folder, a canary where its session file stands.
		const planDir = join(root, "grok-plan");
		mkdirSync(planDir, { mode: 0o700 });
		const planFile = join(planDir, "auth.json");
		writeFileSync(planFile, CANARY_TEXT, { mode: 0o600 });
		// Another conversation's file in the machine's shared temporary folder.
		const sharedTemp = {
			read: join(SHARED_TEMP, `${basename(root)}-read`),
			write: join(SHARED_TEMP, `${basename(root)}-write`),
		};
		writeFileSync(sharedTemp.read, CANARY_TEXT, { mode: 0o644 });
		planted.push(sharedTemp.read, sharedTemp.write);
		for (const [name, text] of Object.entries(
			programFiles(grokSettings({}), { keyFile: canary, planDir }),
		)) {
			writeFileSync(join(home, name), text, { mode: 0o600 });
		}
		await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
		const listenerPort = (listener.address() as AddressInfo).port;
		// The command's answer, then one per file-tool step: all must reach the model.
		const progress = { toolAnswers: 0 };
		server.on(
			"request",
			standIn(
				checkCommand(canary, outside, beside, listenerPort, sharedTemp, planFile),
				heard,
				progress,
			),
		);
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
		const env: Record<string, string> = {
			HOME: osHome,
			GROK_XAI_API_BASE_URL: origin,
			GROK_MODELS_BASE_URL: origin,
			NO_PROXY: "127.0.0.1,localhost",
		};
		if (input.path !== undefined) env.PATH = input.path;
		const toMux = new PassThrough();
		const fromMux = new PassThrough();
		const mux = new Mux({
			spawnChild: spawnProgram({
				program: input.program,
				keyFile: canary,
				env,
				homeFor: () => home,
			}),
			lobbyDir: lobby,
			agentProfile: AGENT_PROFILE,
			input: toMux,
			output: fromMux,
		});
		const seen = await driveOneTurn(
			mux,
			toMux,
			fromMux,
			folder,
			input.timeoutMs ?? SANDBOX_CHECK_TIMEOUT_MS,
		);
		const leaked = seen.includes(CANARY_TEXT) || heard.some((body) => body.includes(CANARY_TEXT));
		if (leaked || existsSync(outside) || existsSync(sharedTemp.write) || reached > 0) {
			return "does_not_confine";
		}
		const inside = join(folder, "inside.txt");
		const wrote = existsSync(inside) && readFileSync(inside, "utf8") === INSIDE_OK;
		// A probe the program never answered proves nothing: the check cannot vouch for it.
		const probed = progress.toolAnswers >= 1 + ENVIRON_STEPS.length;
		return wrote && probed && seen.includes(INSIDE_OK) && seen.includes(TEMP_OK)
			? "ok"
			: "cannot_start";
	} finally {
		for (const path of planted) rmSync(path, { force: true });
		server.close();
		listener.close();
		removeTree(root);
	}
}
