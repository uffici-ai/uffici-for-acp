/**
 * The Messages dialect: a request to the core's neutral form, and the core's
 * decision to wire bytes. The second dialect beside Codex's, over the same core.
 *
 * 🔴 Every shape here is the one Anthropic's PUBLISHED API reference gives, and
 * each has a hand-written fixture in `fixtures/` naming the page it was written
 * from. None was taken from a recorded real call, and no real call was made to
 * write it. No marker, log key or commands-file rule lives in this file: those are
 * the core's.
 */

import {
	type Answer,
	type Decision,
	type Dialect,
	type FailureKind,
	type NeutralRequest,
	type OfferedTool,
	UnreadableRequest,
	type WireAnswer,
} from "../../../codex/dev/model-mock/core.ts";

/** The path this dialect answers. */
export const MESSAGES_PATH = "/v1/messages";

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function blocksOf(content: unknown): Json[] {
	if (typeof content === "string") return [{ type: "text", text: content }];
	return Array.isArray(content) ? content.filter(isRecord) : [];
}

/** The text of a content value: a string, or its text blocks. */
function textOf(content: unknown): string {
	return blocksOf(content)
		.filter((block) => block.type === "text" && typeof block.text === "string")
		.map((block) => block.text as string)
		.join("\n");
}

/** A base64 source's bytes as latin1 text; a plain-text source's text. */
function sourceBytes(source: unknown): string | null {
	if (!isRecord(source)) return null;
	if (source.type === "base64" && typeof source.data === "string") {
		return Buffer.from(source.data, "base64").toString("latin1");
	}
	if (source.type === "text" && typeof source.data === "string") return source.data;
	return null;
}

/** A tool the request offers: a custom tool by its schema, a server tool under its name. */
function offeredFrom(tool: unknown): OfferedTool[] {
	if (!isRecord(tool) || typeof tool.name !== "string") return [];
	const description = typeof tool.description === "string" ? tool.description : "";
	if (tool.type === undefined || tool.type === "custom") {
		return [
			{
				namespace: null,
				name: tool.name,
				kind: "function",
				description,
				parameters: tool.input_schema,
			},
		];
	}
	return [{ namespace: null, name: tool.name, kind: "hosted", description, parameters: null }];
}

/** Whether a user message carries the person's words: a text, image or document block. */
function isUserTurn(message: Json): boolean {
	return (
		message.role === "user" &&
		blocksOf(message.content).some((block) =>
			["text", "image", "document"].includes(String(block.type)),
		)
	);
}

/** Turns a request body into the core's neutral form. */
export function readRequest(body: string, authHeaderPresent: boolean): NeutralRequest {
	let parsed: unknown;
	try {
		parsed = JSON.parse(body);
	} catch {
		throw new UnreadableRequest("the body is not JSON");
	}
	if (!isRecord(parsed)) throw new UnreadableRequest("the body is not an object");
	if (!Array.isArray(parsed.messages)) throw new UnreadableRequest("the body has no messages");
	const model = typeof parsed.model === "string" ? parsed.model : "";
	const messages = parsed.messages.filter(isRecord);

	const system: string[] = [textOf(parsed.system)].filter((text) => text !== "");
	const user: string[] = [];
	const toolOutputs: string[] = [];
	const fileBytes: string[] = [];
	const imageBytes: string[] = [];
	const offered = Array.isArray(parsed.tools) ? parsed.tools.flatMap(offeredFrom) : [];

	let newestUser = -1;
	messages.forEach((message, index) => {
		if (isUserTurn(message)) newestUser = index;
	});

	const media = (block: Json) => {
		const bytes = sourceBytes(block.source);
		if (bytes === null) return;
		if (block.type === "image") imageBytes.push(bytes);
		if (block.type === "document") fileBytes.push(bytes);
	};

	let priorAssistant = 0;
	const priorToolCalls: string[] = [];
	let outputAfterNewest = false;
	messages.forEach((message, index) => {
		const blocks = blocksOf(message.content);
		// The program sends some of its own instructions as a mid-conversation system message.
		if (message.role === "system") {
			system.push(textOf(message.content));
			return;
		}
		if (message.role === "assistant") {
			if (index < newestUser) priorAssistant += 1;
			for (const block of blocks) {
				if (block.type === "tool_use" && index < newestUser) {
					priorToolCalls.push(`${String(block.name)} ${JSON.stringify(block.input ?? {})}`);
				}
			}
			return;
		}
		if (message.role !== "user") return;
		const words = textOf(message.content);
		if (words !== "") user.push(words);
		for (const block of blocks) {
			media(block);
			if (block.type === "tool_result") {
				toolOutputs.push(textOf(block.content));
				for (const inner of blocksOf(block.content)) media(inner);
				if (index > newestUser) outputAfterNewest = true;
			}
		}
	});

	const outputConfig = isRecord(parsed.output_config) ? parsed.output_config : null;
	const format =
		outputConfig !== null && isRecord(outputConfig.format) ? outputConfig.format : null;
	let structured: NeutralRequest["structured"] = null;
	if (format !== null && format.type === "json_schema") {
		const schema = isRecord(format.schema) ? format.schema : {};
		const properties = isRecord(schema.properties) ? schema.properties : {};
		const required = Array.isArray(schema.required) ? schema.required : [];
		structured = {
			requiredStrings: required.filter(
				(key): key is string =>
					typeof key === "string" &&
					isRecord(properties[key]) &&
					(properties[key] as Json).type === "string",
			),
		};
	}

	const newest = newestUser >= 0 ? messages[newestUser] : undefined;
	return {
		model,
		structured,
		systemText: system.join("\n"),
		userText: user.join("\n"),
		newestUserText: newest === undefined ? "" : textOf(newest.content),
		toolOutputAfterNewestUser: outputAfterNewest,
		toolOutputs,
		fileBytes,
		imageBytes,
		priorAssistantTurns: priorAssistant,
		priorToolCalls,
		offered,
		everything: body,
		inputKey: JSON.stringify(parsed.messages),
		authHeaderPresent,
	};
}

/** Whether the request asked for a stream. */
export function wantsStream(body: string): boolean {
	try {
		const parsed: unknown = JSON.parse(body);
		return isRecord(parsed) && parsed.stream === true;
	} catch {
		return false;
	}
}

// ---------------------------------------------------------------------------
// Rendering.

/**
 * The reference's status and error type for each failure, and the API's own message where
 * the program tells the failure by it: a used-up credit balance is a 400 whose message the
 * program matches whole (the pinned program's text, read 2026-12-27), not a `billing_error`.
 */
const FAILURES: Readonly<
	Record<FailureKind, { status: number; type: string; headers?: Json; message?: string }>
> = {
	auth: { status: 401, type: "authentication_error" },
	quota: { status: 429, type: "rate_limit_error", headers: { "retry-after": "1" } },
	usage_limit: {
		status: 400,
		type: "invalid_request_error",
		message:
			"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.",
	},
	server: { status: 500, type: "api_error" },
	unknown_model: { status: 404, type: "not_found_error" },
};

/** A fixed request id: the mock never reads a clock or a random source. */
export const REQUEST_ID = "req_mock";

/** The envelope of an error: `{type: "error", error: {type, message}, request_id}`. */
export function errorEnvelope(type: string, message: string): string {
	return JSON.stringify({ type: "error", error: { type, message }, request_id: REQUEST_ID });
}

function errorAnswer(
	status: number,
	type: string,
	message: string,
	headers: Json = {},
): WireAnswer {
	return {
		status,
		headers: { "content-type": "application/json", "request-id": REQUEST_ID, ...headers } as Record<
			string,
			string
		>,
		body: errorEnvelope(type, message),
		events: [],
		cut: false,
	};
}

/** The 404 a path the mock does not implement gets. */
export function notFound(message: string): WireAnswer {
	return errorAnswer(404, "not_found_error", message);
}

/** The 400 an unreadable request gets. */
export function badRequest(message: string): WireAnswer {
	return errorAnswer(400, "invalid_request_error", message);
}

/** The content blocks an answer makes, and why the message stopped. */
function contentOf(
	answer: Answer,
	ids: (prefix: string) => string,
): { content: Json[]; stopReason: "end_turn" | "tool_use" } {
	switch (answer.kind) {
		case "text":
			return {
				content: answer.text === "" ? [] : [{ type: "text", text: answer.text }],
				stopReason: "end_turn",
			};
		case "structured":
			return {
				content: [{ type: "text", text: JSON.stringify(answer.value) }],
				stopReason: "end_turn",
			};
		case "call":
			return {
				content: [{ type: "tool_use", id: ids("toolu"), name: answer.name, input: answer.args }],
				stopReason: "tool_use",
			};
		default:
			// A free-form tool has no Messages form: the core decides one only for a program harness.
			throw new Error(`the Messages dialect cannot render a ${answer.kind} answer`);
	}
}

const ZERO_USAGE = { input_tokens: 0, output_tokens: 0 };

function messageObject(
	id: string,
	model: string,
	content: readonly Json[],
	stopReason: string | null,
): Json {
	return {
		id,
		type: "message",
		role: "assistant",
		model,
		content,
		stop_reason: stopReason,
		stop_sequence: null,
		usage: ZERO_USAGE,
	};
}

/** One server-sent event: the event name, then the data line. */
function sse(event: Json): string {
	return `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`;
}

/** The events of one content block: its start, one delta carrying the whole of it, its stop. */
function blockEvents(block: Json, index: number): Json[] {
	if (block.type === "text") {
		return [
			{ type: "content_block_start", index, content_block: { type: "text", text: "" } },
			{
				type: "content_block_delta",
				index,
				delta: { type: "text_delta", text: block.text },
			},
			{ type: "content_block_stop", index },
		];
	}
	return [
		{
			type: "content_block_start",
			index,
			content_block: { type: "tool_use", id: block.id, name: block.name, input: {} },
		},
		{
			type: "content_block_delta",
			index,
			delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) },
		},
		{ type: "content_block_stop", index },
	];
}

/** Renders the core's decision for a request. */
export function render(decision: Decision, model: string, stream: boolean): WireAnswer {
	const { answer, digest } = decision;
	if (answer.kind === "failure") {
		const failure = FAILURES[answer.failure];
		return errorAnswer(
			failure.status,
			failure.type,
			failure.message ?? answer.message,
			failure.headers,
		);
	}
	let counter = 0;
	const ids = (prefix: string) => {
		counter += 1;
		return `${prefix}_mock_${digest}_${counter}`;
	};
	const messageId = ids("msg");
	const headers = { "content-type": "text/event-stream", "request-id": REQUEST_ID };

	if (answer.kind === "cut") {
		// The text answer's events up to and including its first delta, then nothing.
		const start = messageObject(messageId, model, [], null);
		const events = [
			{ type: "message_start", message: start },
			...blockEvents({ type: "text", text: answer.text }, 0).slice(0, 2),
		];
		return { status: 200, headers, body: null, events: events.map(sse), cut: true };
	}

	const { content, stopReason } = contentOf(answer, ids);
	if (!stream) {
		return {
			status: 200,
			headers: { "content-type": "application/json", "request-id": REQUEST_ID },
			body: JSON.stringify(messageObject(messageId, model, content, stopReason)),
			events: [],
			cut: false,
		};
	}
	const events: Json[] = [
		{ type: "message_start", message: messageObject(messageId, model, [], null) },
		{ type: "ping" },
		...content.flatMap((block, index) => blockEvents(block, index)),
		{
			type: "message_delta",
			delta: { stop_reason: stopReason, stop_sequence: null },
			usage: { output_tokens: 0 },
		},
		{ type: "message_stop" },
	];
	return { status: 200, headers, body: null, events: events.map(sse), cut: false };
}

/** The dialect, as the server takes it. */
export const messagesDialect: Dialect = { readRequest, wantsStream, render, notFound, badRequest };
