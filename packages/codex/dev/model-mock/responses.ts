/**
 * The Responses dialect: a request to the core's neutral form, and the core's
 * decision to wire bytes.
 *
 * 🔴 Every shape here is the one the vendor's PUBLISHED API reference gives, and
 * each has a hand-written fixture in `fixtures/` naming the page it was written
 * from. None was taken from a recorded real call, and no real call was made to
 * write it. No marker, log key or commands-file rule lives in this file: those are
 * the core's.
 */

import type { Answer, Decision, FailureKind, NeutralRequest, OfferedTool } from "./core.ts";

/** The one path this dialect answers. */
export const RESPONSES_PATH = "/v1/responses";

/** A fixed creation time: the mock never reads a clock. */
export const CREATED_AT = 1764892800;

/** A request the dialect cannot read: answered with the API's error envelope. */
export class UnreadableRequest extends Error {
	override name = "UnreadableRequest";
}

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The text of a message's content: a string, or the text of its text parts. */
function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter(isRecord)
		.map((part) => (typeof part.text === "string" ? part.text : ""))
		.join("\n");
}

/** The bytes of a `data:` URL or of bare base64, as latin1 text. */
function decodeData(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const comma = value.startsWith("data:") ? value.indexOf(",") : -1;
	const payload = comma >= 0 ? value.slice(comma + 1) : value;
	return Buffer.from(payload, "base64").toString("latin1");
}

/** A tool output's text: a string, or the text parts of a list. */
function outputText(output: unknown): string {
	if (typeof output === "string") return output;
	return contentText(output);
}

/** The tools one tool definition offers: a namespace's tools are qualified by its name. */
function offeredFrom(tool: unknown, namespace: string | null): OfferedTool[] {
	if (!isRecord(tool) || typeof tool.type !== "string") return [];
	const description = typeof tool.description === "string" ? tool.description : "";
	if (tool.type === "namespace" && typeof tool.name === "string" && Array.isArray(tool.tools)) {
		const name = tool.name;
		return tool.tools.flatMap((inner) => offeredFrom(inner, name));
	}
	if (tool.type === "function" && typeof tool.name === "string") {
		return [
			{ namespace, name: tool.name, kind: "function", description, parameters: tool.parameters },
		];
	}
	if (tool.type === "custom" && typeof tool.name === "string") {
		return [{ namespace, name: tool.name, kind: "freeform", description, parameters: null }];
	}
	// A hosted tool (web search, a shell, …) is offered under its type.
	return [{ namespace, name: tool.type, kind: "hosted", description, parameters: null }];
}

const TOOL_OUTPUT_TYPES = new Set(["function_call_output", "custom_tool_call_output"]);
const TOOL_CALL_TYPES = new Set(["function_call", "custom_tool_call"]);
const SYSTEM_ROLES = new Set(["system", "developer"]);

/** Turns a request body into the core's neutral form. */
export function readRequest(body: string, authHeaderPresent: boolean): NeutralRequest {
	let parsed: unknown;
	try {
		parsed = JSON.parse(body);
	} catch {
		throw new UnreadableRequest("the body is not JSON");
	}
	if (!isRecord(parsed)) throw new UnreadableRequest("the body is not an object");
	const model = typeof parsed.model === "string" ? parsed.model : "";
	const rawInput = parsed.input;
	const input: Json[] =
		typeof rawInput === "string"
			? [{ type: "message", role: "user", content: rawInput }]
			: Array.isArray(rawInput)
				? rawInput.filter(isRecord)
				: [];

	const system: string[] = typeof parsed.instructions === "string" ? [parsed.instructions] : [];
	const user: string[] = [];
	const toolOutputs: string[] = [];
	const fileBytes: string[] = [];
	const imageBytes: string[] = [];
	const offered: OfferedTool[] = Array.isArray(parsed.tools)
		? parsed.tools.flatMap((tool) => offeredFrom(tool, null))
		: [];

	let newestUser = -1;
	input.forEach((item, index) => {
		if ((item.type === "message" || item.type === undefined) && item.role === "user") {
			newestUser = index;
		}
	});

	let priorAssistant = 0;
	const priorToolCalls: string[] = [];
	let outputAfterNewest = false;
	input.forEach((item, index) => {
		const type = item.type ?? "message";
		if (type === "additional_tools" && Array.isArray(item.tools)) {
			offered.push(...item.tools.flatMap((tool) => offeredFrom(tool, null)));
			return;
		}
		if (type === "message") {
			const role = item.role;
			const text = contentText(item.content);
			if (typeof role === "string" && SYSTEM_ROLES.has(role)) system.push(text);
			if (role === "user") user.push(text);
			if (role === "assistant" && index < newestUser) priorAssistant += 1;
			if (Array.isArray(item.content)) {
				for (const part of item.content.filter(isRecord)) {
					if (part.type === "input_image") {
						const bytes = decodeData(part.image_url);
						if (bytes !== null) imageBytes.push(bytes);
					}
					if (part.type === "input_file") {
						const bytes = decodeData(part.file_data);
						if (bytes !== null) fileBytes.push(bytes);
					}
				}
			}
			return;
		}
		if (typeof type === "string" && TOOL_CALL_TYPES.has(type) && index < newestUser) {
			priorToolCalls.push(`${item.name} ${item.arguments ?? item.input ?? ""}`);
			return;
		}
		if (typeof type === "string" && TOOL_OUTPUT_TYPES.has(type)) {
			toolOutputs.push(outputText(item.output));
			if (index > newestUser) outputAfterNewest = true;
		}
	});

	const text = isRecord(parsed.text) ? parsed.text : null;
	const format = text !== null && isRecord(text.format) ? text.format : null;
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

	const newestItem = newestUser >= 0 ? input[newestUser] : undefined;
	return {
		model,
		structured,
		systemText: system.join("\n"),
		userText: user.join("\n"),
		newestUserText: newestItem === undefined ? "" : contentText(newestItem.content),
		toolOutputAfterNewestUser: outputAfterNewest,
		toolOutputs,
		fileBytes,
		imageBytes,
		priorAssistantTurns: priorAssistant,
		priorToolCalls,
		offered,
		everything: body,
		inputKey: JSON.stringify(rawInput ?? null),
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

/** What the server writes: a status, headers, and either a body or a list of events. */
export interface WireAnswer {
	readonly status: number;
	readonly headers: Readonly<Record<string, string>>;
	/** A whole body (JSON), or null for a stream. */
	readonly body: string | null;
	/** The server-sent events, in order, each a complete `event:`/`data:` block. */
	readonly events: readonly string[];
	/** A stream that ends with the connection closed and no completing event. */
	readonly cut: boolean;
}

/** The API's error envelope, by failure (the reference's status and code for each). */
const FAILURES: Readonly<
	Record<FailureKind, { status: number; type: string; code: string; headers?: Json }>
> = {
	auth: { status: 401, type: "invalid_request_error", code: "invalid_api_key" },
	quota: {
		status: 429,
		type: "rate_limit_error",
		code: "rate_limit_exceeded",
		headers: { "retry-after": "1" },
	},
	usage_limit: { status: 429, type: "insufficient_quota", code: "insufficient_quota" },
	server: { status: 500, type: "server_error", code: "server_error" },
	unknown_model: { status: 404, type: "invalid_request_error", code: "model_not_found" },
};

/** The envelope of an error: `{error: {message, type, param, code}}`. */
export function errorEnvelope(message: string, type: string, code: string | null): string {
	return JSON.stringify({ error: { message, type, param: null, code } });
}

/** The 404 a path the mock does not implement gets. */
export function notFound(message: string): WireAnswer {
	return {
		status: 404,
		headers: { "content-type": "application/json" },
		body: errorEnvelope(message, "invalid_request_error", null),
		events: [],
		cut: false,
	};
}

/** The 400 an unreadable request gets. */
export function badRequest(message: string): WireAnswer {
	return {
		status: 400,
		headers: { "content-type": "application/json" },
		body: errorEnvelope(message, "invalid_request_error", null),
		events: [],
		cut: false,
	};
}

const ZERO_USAGE = {
	input_tokens: 0,
	output_tokens: 0,
	output_tokens_details: { reasoning_tokens: 0 },
	total_tokens: 0,
	input_tokens_details: { cached_tokens: 0 },
};

function responseObject(
	id: string,
	model: string,
	status: "in_progress" | "completed",
	output: readonly Json[],
	format: Json,
): Json {
	return {
		id,
		object: "response",
		created_at: CREATED_AT,
		status,
		completed_at: status === "completed" ? CREATED_AT : null,
		error: null,
		incomplete_details: null,
		instructions: null,
		max_output_tokens: null,
		model,
		output,
		parallel_tool_calls: true,
		previous_response_id: null,
		reasoning: { effort: null, summary: null },
		store: false,
		temperature: 1,
		text: { format },
		tool_choice: "auto",
		tools: [],
		top_p: 1,
		truncation: "disabled",
		usage: status === "completed" ? ZERO_USAGE : null,
		user: null,
		metadata: {},
	};
}

/** The finished output item an answer makes, or null for an answer with nothing in it. */
function finishedItem(answer: Answer, ids: (prefix: string) => string): Json | null {
	switch (answer.kind) {
		case "text":
		case "structured": {
			const text = answer.kind === "text" ? answer.text : JSON.stringify(answer.value);
			if (text === "") return null;
			return {
				id: ids("msg"),
				type: "message",
				status: "completed",
				role: "assistant",
				content: [{ type: "output_text", text, annotations: [], logprobs: [] }],
			};
		}
		case "call":
			return {
				id: ids("fc"),
				type: "function_call",
				status: "completed",
				call_id: ids("call"),
				name: answer.name,
				...(answer.namespace === null ? {} : { namespace: answer.namespace }),
				arguments: JSON.stringify(answer.args),
			};
		case "freeform":
			return {
				id: ids("ctc"),
				type: "custom_tool_call",
				status: "completed",
				call_id: ids("call"),
				name: answer.name,
				...(answer.namespace === null ? {} : { namespace: answer.namespace }),
				input: answer.input,
			};
		default:
			return null;
	}
}

/** One server-sent event: the event name, then the data line. */
function sse(event: Json): string {
	return `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`;
}

/** The events of one item, between `response.in_progress` and `response.completed`. */
function itemEvents(item: Json, next: () => number): Json[] {
	if (item.type === "message") {
		const part = (item.content as Json[])[0] as Json;
		const text = part.text as string;
		return [
			{
				type: "response.output_item.added",
				output_index: 0,
				item: { ...item, status: "in_progress", content: [] },
				sequence_number: next(),
			},
			{
				type: "response.content_part.added",
				item_id: item.id,
				output_index: 0,
				content_index: 0,
				part: { type: "output_text", text: "", annotations: [], logprobs: [] },
				sequence_number: next(),
			},
			{
				type: "response.output_text.delta",
				item_id: item.id,
				output_index: 0,
				content_index: 0,
				delta: text,
				sequence_number: next(),
				logprobs: [],
			},
			{
				type: "response.output_text.done",
				item_id: item.id,
				output_index: 0,
				content_index: 0,
				text,
				sequence_number: next(),
				logprobs: [],
			},
			{
				type: "response.content_part.done",
				item_id: item.id,
				output_index: 0,
				content_index: 0,
				part,
				sequence_number: next(),
			},
			{ type: "response.output_item.done", output_index: 0, item, sequence_number: next() },
		];
	}
	const freeform = item.type === "custom_tool_call";
	const payload = (freeform ? item.input : item.arguments) as string;
	const empty = freeform ? { input: "" } : { arguments: "" };
	return [
		{
			type: "response.output_item.added",
			output_index: 0,
			item: { ...item, status: "in_progress", ...empty },
			sequence_number: next(),
		},
		{
			type: freeform
				? "response.custom_tool_call_input.delta"
				: "response.function_call_arguments.delta",
			item_id: item.id,
			output_index: 0,
			delta: payload,
			sequence_number: next(),
		},
		{
			type: freeform
				? "response.custom_tool_call_input.done"
				: "response.function_call_arguments.done",
			item_id: item.id,
			output_index: 0,
			...(freeform ? { input: payload } : { arguments: payload }),
			sequence_number: next(),
		},
		{ type: "response.output_item.done", output_index: 0, item, sequence_number: next() },
	];
}

/** Renders the core's decision for a request. */
export function render(decision: Decision, model: string, stream: boolean): WireAnswer {
	const { answer, digest } = decision;
	if (answer.kind === "failure") {
		const failure = FAILURES[answer.failure];
		return {
			status: failure.status,
			headers: { "content-type": "application/json", ...(failure.headers ?? {}) },
			body: errorEnvelope(answer.message, failure.type, failure.code),
			events: [],
			cut: false,
		};
	}
	let counter = 0;
	const ids = (prefix: string) => {
		counter += 1;
		return `${prefix}_mock_${digest}_${counter}`;
	};
	const responseId = ids("resp");
	const format: Json =
		answer.kind === "structured"
			? { type: "json_schema", name: "mock_title", schema: { type: "object" }, strict: true }
			: { type: "text" };
	let sequence = 0;
	const next = () => sequence++;

	if (answer.kind === "cut") {
		// The text answer's events up to and including its first delta, then nothing.
		const partial = finishedItem({ kind: "text", text: answer.text }, ids);
		const start = responseObject(responseId, model, "in_progress", [], format);
		const head: Json[] = [
			{ type: "response.created", response: start, sequence_number: next() },
			{ type: "response.in_progress", response: start, sequence_number: next() },
		];
		const body = partial === null ? [] : itemEvents(partial, next);
		const firstDelta = body.findIndex((event) => event.type === "response.output_text.delta");
		return {
			status: 200,
			headers: { "content-type": "text/event-stream" },
			body: null,
			events: [...head, ...body.slice(0, firstDelta + 1)].map(sse),
			cut: true,
		};
	}

	const item = finishedItem(answer, ids);
	const output = item === null ? [] : [item];
	const done = responseObject(responseId, model, "completed", output, format);
	if (!stream) {
		return {
			status: 200,
			headers: { "content-type": "application/json" },
			body: JSON.stringify(done),
			events: [],
			cut: false,
		};
	}
	const start = responseObject(responseId, model, "in_progress", [], format);
	const events: Json[] = [
		{ type: "response.created", response: start, sequence_number: next() },
		{ type: "response.in_progress", response: start, sequence_number: next() },
		...(item === null ? [] : itemEvents(item, next)),
		{ type: "response.completed", response: done, sequence_number: next() },
	];
	return {
		status: 200,
		headers: { "content-type": "text/event-stream" },
		body: null,
		events: events.map(sse),
		cut: false,
	};
}
