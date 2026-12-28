/**
 * The Claude mock's tests' one way in: the mock on loopback driven by plain HTTP
 * requests in the Messages shape. No adapter, no harness, no other process.
 */

import { request as httpRequest } from "node:http";

import { configFromEnv, type MockConfig } from "../../../../codex/dev/model-mock/core.ts";
import type { RunningMock } from "../../../../codex/dev/model-mock/server.ts";
import { parseEvents, type Reply } from "../../../../codex/dev/model-mock/test/harness.ts";
import { MESSAGES_PATH } from "../messages.ts";
import { startClaudeMock, TOOL_SHAPES_PATH } from "../server.ts";

export {
	logValue,
	parseEvents,
	type Reply,
} from "../../../../codex/dev/model-mock/test/harness.ts";

export interface Harness {
	readonly mock: RunningMock;
	readonly lines: string[];
	post(body: unknown, headers?: Record<string, string>, path?: string): Promise<Reply>;
	postUntilClosed(body: unknown): Promise<Reply & { readonly ended: boolean }>;
	close(): Promise<void>;
}

/** The configuration from `env`, the committed Claude tool shapes by default. */
export function configWith(env: Record<string, string> = {}): MockConfig {
	return configFromEnv(env, TOOL_SHAPES_PATH);
}

export async function startHarness(env: Record<string, string> = {}): Promise<Harness> {
	const lines: string[] = [];
	const mock = await startClaudeMock({ config: configWith(env), log: (line) => lines.push(line) });
	const base = `http://127.0.0.1:${mock.port}`;
	return {
		mock,
		lines,
		post: async (body, headers = {}, path = `${MESSAGES_PATH}?beta=true`) => {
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
						path: MESSAGES_PATH,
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

/** A user message: the person's words. */
export function user(text: string): Record<string, unknown> {
	return { role: "user", content: [{ type: "text", text }] };
}

/** A user message carrying a tool's result. */
export function toolResult(id: string, content: unknown): Record<string, unknown> {
	return { role: "user", content: [{ type: "tool_result", tool_use_id: id, content }] };
}

/** An assistant message calling a tool. */
export function toolUse(id: string, name: string, input: unknown): Record<string, unknown> {
	return { role: "assistant", content: [{ type: "tool_use", id, name, input }] };
}

/** A tool as the pinned program offers it. */
export function tool(
	name: string,
	properties: Record<string, unknown> = {},
	required: string[] = [],
) {
	return {
		name,
		description: `${name}.`,
		input_schema: { type: "object", properties, required },
	};
}

/** The pinned program's closed tool list, as the session offers it. */
export const SESSION_TOOLS = [
	tool("Bash", { command: { type: "string" } }, ["command"]),
	tool("Read", { file_path: { type: "string" } }, ["file_path"]),
	tool("Write", { file_path: { type: "string" }, content: { type: "string" } }, [
		"file_path",
		"content",
	]),
	tool("Grep", { pattern: { type: "string" }, path: { type: "string" } }, ["pattern"]),
];

/** A streaming request of `messages`. */
export function request(
	messages: unknown[],
	more: Record<string, unknown> = {},
): Record<string, unknown> {
	return { model: "claude-opus-5-6", max_tokens: 1024, stream: true, messages, ...more };
}

/** The tool_use block a stream started, or undefined. */
export function toolUseOf(reply: Reply): Record<string, unknown> | undefined {
	const start = reply.events.find(
		(event) =>
			event.type === "content_block_start" &&
			(event.content_block as Record<string, unknown>).type === "tool_use",
	);
	if (start === undefined) return undefined;
	const block = start.content_block as Record<string, unknown>;
	const delta = reply.events.find(
		(event) => event.type === "content_block_delta" && event.index === start.index,
	);
	const json = (delta?.delta as Record<string, unknown> | undefined)?.partial_json;
	return { name: block.name, input: JSON.parse(String(json)) };
}

/** The text a stream carried. */
export function textOf(reply: Reply): string {
	return reply.events
		.filter((event) => event.type === "content_block_delta")
		.map((event) => (event.delta as Record<string, unknown>).text ?? "")
		.join("");
}
