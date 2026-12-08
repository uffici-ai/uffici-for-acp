/**
 * The mock's tests' one way in: a mock on loopback driven by plain HTTP requests.
 * No adapter, no harness, no other process.
 */

import { mkdtempSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { configFromEnv, type MockConfig } from "../core.ts";
import { type RunningMock, startMock, TOOL_SHAPES_PATH } from "../server.ts";

export interface Harness {
	readonly mock: RunningMock;
	readonly lines: string[];
	post(body: unknown, headers?: Record<string, string>, path?: string): Promise<Reply>;
	/** Posts and reads until the connection closes, as a stream the mock cuts short is read. */
	postUntilClosed(body: unknown): Promise<Reply & { readonly ended: boolean }>;
	close(): Promise<void>;
}

export interface Reply {
	readonly status: number;
	readonly headers: Headers;
	readonly text: string;
	/** The server-sent events, parsed: each `data:` object; the event name checked against its type. */
	readonly events: Record<string, unknown>[];
}

/** Parses a server-sent event stream into its data objects. */
export function parseEvents(text: string): Record<string, unknown>[] {
	const events: Record<string, unknown>[] = [];
	for (const block of text.split("\n\n")) {
		if (block.trim() === "") continue;
		const lines = block.split("\n");
		const name = lines.find((line) => line.startsWith("event: "))?.slice(7);
		const data = lines.find((line) => line.startsWith("data: "))?.slice(6);
		if (data === undefined) throw new Error(`an event without data: ${block}`);
		const parsed = JSON.parse(data) as Record<string, unknown>;
		if (parsed.type !== name) throw new Error(`event ${name} carries type ${String(parsed.type)}`);
		events.push(parsed);
	}
	return events;
}

/** A file in a scratch folder of the test's own. */
export function scratchFile(name: string, content: string): string {
	const dir = mkdtempSync(join(tmpdir(), "model-mock-test-"));
	const path = join(dir, name);
	writeFileSync(path, content);
	return path;
}

/** The configuration from `env`, the committed tool shapes by default. */
export function configWith(env: Record<string, string> = {}): MockConfig {
	return configFromEnv(env, TOOL_SHAPES_PATH);
}

export async function startHarness(env: Record<string, string> = {}): Promise<Harness> {
	const lines: string[] = [];
	const mock = await startMock({ config: configWith(env), log: (line) => lines.push(line) });
	const base = `http://127.0.0.1:${mock.port}`;
	return {
		mock,
		lines,
		post: async (body, headers = {}, path = "/v1/responses") => {
			const response = await fetch(`${base}${path}`, {
				method: "POST",
				headers: { "content-type": "application/json", ...headers },
				body: typeof body === "string" ? body : JSON.stringify(body),
			});
			const text = await response.text();
			const stream = response.headers.get("content-type") === "text/event-stream";
			return {
				status: response.status,
				headers: response.headers,
				text,
				events: stream ? parseEvents(text) : [],
			};
		},
		postUntilClosed: (body) =>
			new Promise((resolve, reject) => {
				const outgoing = httpRequest(
					{
						host: "127.0.0.1",
						port: mock.port,
						path: "/v1/responses",
						method: "POST",
						headers: { "content-type": "application/json" },
					},
					(response) => {
						let text = "";
						let ended = false;
						response.setEncoding("utf8");
						response.on("data", (chunk: string) => {
							text += chunk;
						});
						response.on("end", () => {
							ended = true;
						});
						response.on("error", () => {});
						response.on("close", () => {
							const headers = new Headers();
							for (const [key, value] of Object.entries(response.headers)) {
								if (typeof value === "string") headers.set(key, value);
							}
							resolve({
								status: response.statusCode ?? 0,
								headers,
								text,
								events: parseEvents(text),
								ended: ended && response.complete,
							});
						});
					},
				);
				outgoing.on("error", reject);
				outgoing.end(JSON.stringify(body));
			}),
		close: () => mock.close(),
	};
}

/** One log line's value of `key`. */
export function logValue(line: string | undefined, key: string): string | undefined {
	if (line === undefined) return undefined;
	const match = new RegExp(`(?:^| )${key}=([^ ]*)`).exec(line);
	return match?.[1];
}

/** A user message item. */
export function user(text: string): Record<string, unknown> {
	return { type: "message", role: "user", content: [{ type: "input_text", text }] };
}

/** An assistant message item. */
export function assistant(text: string): Record<string, unknown> {
	return { type: "message", role: "assistant", content: [{ type: "output_text", text }] };
}

/** The program tool as the pinned Codex offers it: `functions.exec`, listing its inner tools. */
export function codeModeTools(extra: Record<string, unknown>[] = []): Record<string, unknown> {
	return {
		type: "additional_tools",
		role: "developer",
		tools: [
			{
				type: "namespace",
				name: "functions",
				description: "",
				tools: [
					{
						type: "custom",
						name: "exec",
						description:
							"Run JavaScript.\n\n### `apply_patch`\nEdits files.\n\n### `exec_command`\nRuns a command.\n",
						format: { type: "grammar", syntax: "lark", definition: "start: SOURCE" },
					},
					{
						type: "function",
						name: "request_user_input",
						description: "Ask.",
						parameters: { type: "object", properties: {}, required: [] },
					},
					...extra,
				],
			},
		],
	};
}

/** A streaming request of `input`. */
export function request(
	input: unknown[],
	more: Record<string, unknown> = {},
): Record<string, unknown> {
	return { model: "gpt-6.2-sol", stream: true, input, ...more };
}

/** The program source of the `exec` call in a stream, or undefined. */
export function execInput(reply: Reply): string | undefined {
	const done = reply.events.find((event) => event.type === "response.output_item.done");
	const item = done?.item as Record<string, unknown> | undefined;
	if (item?.type !== "custom_tool_call") return undefined;
	return item.input as string;
}

/** The finished item of a stream. */
export function finishedItem(reply: Reply): Record<string, unknown> | undefined {
	const done = reply.events.find((event) => event.type === "response.output_item.done");
	return done?.item as Record<string, unknown> | undefined;
}
