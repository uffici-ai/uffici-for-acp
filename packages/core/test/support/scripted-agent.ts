/**
 * A scripted ACP agent for the core's tests: a small program speaking ACP v1 on its
 * stdio, built on Node's own modules only. It reports every message it receives to
 * the test over a control socket (`SCRIPTED_CONTROL`), and answers each request by
 * the behaviour the test set for its method — a result, an error, no answer, a
 * prompt's scripted steps — or leaves it to the test.
 */

import { spawn } from "node:child_process";
import { connect } from "node:net";

type Message = Record<string, unknown>;

interface Step {
	readonly update?: Record<string, unknown>;
	readonly request?: { readonly method: string; readonly params: Record<string, unknown> };
	readonly notify?: { readonly method: string; readonly params: Record<string, unknown> };
	/** Waits for the session's `session/cancel`; with `ignore`, never answers after it. */
	readonly waitCancel?: { readonly ignore?: boolean };
	/** Waits for the test's `{type: "go"}`. */
	readonly waitGo?: boolean;
}

interface Action {
	readonly result?: unknown;
	readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown };
	readonly hang?: boolean;
	readonly manual?: boolean;
	readonly steps?: readonly Step[];
	readonly stop?: string;
}

const control = connect(process.env.SCRIPTED_CONTROL as string);
const persistent = new Map<string, Action>();
const queued = new Map<string, Action[]>();
let sessions = 0;
let nextId = 1;
const waiting = new Map<number | string, (message: Message) => void>();
const cancels = new Map<string, (() => void)[]>();
const goes: (() => void)[] = [];
/** Sessions cancelled while no step waited for it. */
const cancelled = new Set<string>();

function report(message: Message): void {
	control.write(`${JSON.stringify(message)}\n`);
}

function write(message: Message): void {
	process.stdout.write(`${JSON.stringify(message)}\n`);
}

/** The first `mcpServers` entry's `serverId` each session was opened with: `$SERVER`. */
const serverOf = new Map<string, unknown>();

function rememberServer(sessionId: unknown, params: Message): void {
	const [entry] = Array.isArray(params.mcpServers) ? (params.mcpServers as Message[]) : [];
	if (typeof sessionId === "string") serverOf.set(sessionId, entry?.serverId);
}

function substitute(value: unknown, sessionId: string): unknown {
	if (value === "$SID") return sessionId;
	if (value === "$SERVER") return serverOf.get(sessionId);
	if (Array.isArray(value)) return value.map((item) => substitute(item, sessionId));
	if (typeof value === "object" && value !== null) {
		return Object.fromEntries(
			Object.entries(value).map(([key, item]) => [key, substitute(item, sessionId)]),
		);
	}
	return value;
}

function actionFor(method: string): Action | undefined {
	const queue = queued.get(method);
	if (queue !== undefined && queue.length > 0) return queue.shift();
	return persistent.get(method);
}

function defaultResult(method: string): unknown {
	switch (method) {
		case "initialize":
			return {
				protocolVersion: 1,
				agentInfo: { name: "scripted-agent", version: "1.0.0" },
				agentCapabilities: {
					loadSession: true,
					sessionCapabilities: { resume: {}, close: {}, systemPrompt: {} },
				},
			};
		case "session/new":
			sessions += 1;
			return {
				sessionId: `s-${process.pid}-${sessions}`,
				modes: { currentModeId: "fixed", availableModes: [] },
				configOptions: [],
			};
		case "session/resume":
		case "session/load":
			return { modes: { currentModeId: "fixed", availableModes: [] }, configOptions: [] };
		case "session/close":
			return {};
		case "session/prompt":
			return undefined;
		default:
			return null;
	}
}

async function runSteps(sessionId: string, steps: readonly Step[]): Promise<boolean> {
	for (const step of steps) {
		if (step.update !== undefined) {
			write({
				jsonrpc: "2.0",
				method: "session/update",
				params: { sessionId, update: substitute(step.update, sessionId) },
			});
		}
		if (step.notify !== undefined) {
			write({
				jsonrpc: "2.0",
				method: step.notify.method,
				params: substitute(step.notify.params, sessionId),
			});
		}
		if (step.request !== undefined) {
			const id = `agent-${nextId++}`;
			const answered = new Promise<Message>((resolve) => waiting.set(id, resolve));
			write({
				jsonrpc: "2.0",
				id,
				method: step.request.method,
				params: substitute(step.request.params, sessionId),
			});
			await answered;
		}
		if (step.waitGo === true) await new Promise<void>((resolve) => goes.push(resolve));
		if (step.waitCancel !== undefined) {
			await new Promise<void>((resolve) => {
				if (cancelled.delete(sessionId)) {
					resolve();
					return;
				}
				const list = cancels.get(sessionId) ?? [];
				list.push(resolve);
				cancels.set(sessionId, list);
			});
			if (step.waitCancel.ignore === true) return false;
			return true;
		}
	}
	return true;
}

async function answer(message: Message): Promise<void> {
	const method = message.method as string;
	const params = (message.params ?? {}) as Message;
	const id = message.id as number;
	const action = actionFor(method);
	if (action?.hang === true || action?.manual === true) return;
	if (action?.error !== undefined) {
		write({ jsonrpc: "2.0", id, error: action.error });
		return;
	}
	if (method === "session/prompt") {
		const sessionId = params.sessionId as string;
		cancelled.delete(sessionId);
		const steps = action?.steps ?? [
			{
				update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer" } },
			},
		];
		const finished = await runSteps(sessionId, steps);
		if (!finished) return;
		const wasCancel = steps.some((step) => step.waitCancel !== undefined);
		write({
			jsonrpc: "2.0",
			id,
			result: { stopReason: wasCancel ? "cancelled" : (action?.stop ?? "end_turn") },
		});
		return;
	}
	if (action?.result !== undefined) {
		write({ jsonrpc: "2.0", id, result: action.result });
		return;
	}
	const result = defaultResult(method);
	if (method === "session/new") rememberServer((result as Message).sessionId, params);
	if (method === "session/resume" || method === "session/load") {
		rememberServer(params.sessionId, params);
	}
	if (result === null && !["session/close"].includes(method)) {
		write({ jsonrpc: "2.0", id, error: { code: -32601, message: "method not found" } });
		return;
	}
	write({ jsonrpc: "2.0", id, result });
}

function receive(message: Message): void {
	report({ type: "received", message });
	if (typeof message.method !== "string") {
		const resolve = waiting.get(message.id as string);
		if (resolve !== undefined) {
			waiting.delete(message.id as string);
			resolve(message);
		}
		return;
	}
	if (message.id === undefined) {
		if (message.method === "session/cancel") {
			const sessionId = (message.params as Message).sessionId as string;
			const list = cancels.get(sessionId) ?? [];
			if (list.length === 0) cancelled.add(sessionId);
			for (const resolve of list) resolve();
			cancels.delete(sessionId);
		}
		return;
	}
	void answer(message);
}

function startStdin(): void {
	let buffer = "";
	process.stdin.setEncoding("utf8");
	process.stdin.on("data", (chunk: string) => {
		buffer += chunk;
		for (;;) {
			const newline = buffer.indexOf("\n");
			if (newline < 0) break;
			const line = buffer.slice(0, newline);
			buffer = buffer.slice(newline + 1);
			if (line.trim() !== "") receive(JSON.parse(line) as Message);
		}
	});
	process.stdin.on("end", () => process.exit(0));
}

let controlBuffer = "";
control.setEncoding("utf8");
control.on("data", (chunk: string) => {
	controlBuffer += chunk;
	for (;;) {
		const newline = controlBuffer.indexOf("\n");
		if (newline < 0) break;
		const line = controlBuffer.slice(0, newline);
		controlBuffer = controlBuffer.slice(newline + 1);
		const command = JSON.parse(line) as Message;
		switch (command.type) {
			case "config":
				for (const [method, action] of Object.entries(
					command.persistent as Record<string, Action>,
				)) {
					persistent.set(method, action);
				}
				for (const [method, actions] of Object.entries(
					command.queued as Record<string, Action[]>,
				)) {
					queued.set(method, [...actions]);
				}
				if (command.exitAtStart === true) process.exit(3);
				startStdin();
				break;
			case "behave":
				if (command.once === true) {
					const list = queued.get(command.method as string) ?? [];
					list.push(command.action as Action);
					queued.set(command.method as string, list);
				} else persistent.set(command.method as string, command.action as Action);
				report({ type: "behaved", seq: command.seq });
				break;
			case "send":
				write(command.message as Message);
				break;
			case "go":
				for (const resolve of goes.splice(0)) resolve();
				break;
			case "child": {
				const child = spawn(
					process.execPath,
					["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'],
					{
						stdio: "ignore",
					},
				);
				report({ type: "child", pid: child.pid });
				break;
			}
			case "exit":
				process.exit(Number(command.code ?? 0));
		}
	}
});
// A test's stderr lines (#3421): written once at start, for the log shipper to read.
if (process.env.SCRIPTED_STDERR !== undefined) process.stderr.write(process.env.SCRIPTED_STDERR);
control.on("error", () => process.exit(4));
control.on("connect", () => report({ type: "hello", pid: process.pid }));
process.on("SIGTERM", () => {
	if (process.env.SCRIPTED_IGNORE_TERM === "1") return;
	process.exit(0);
});
