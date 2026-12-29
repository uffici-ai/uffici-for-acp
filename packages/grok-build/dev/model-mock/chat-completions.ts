/**
 * The Chat Completions dialect: a request to the core's neutral form, and the core's
 * decision to wire bytes. The third dialect beside Codex's and Claude's, over the same core.
 *
 * 🔴 Every shape here is the OpenAI-compatible Chat Completions form xAI's API serves,
 * as the pinned Grok Build program sent and read it against a MOCK on 2026-12-29: no
 * real call was made to write it, and no key was used. No marker, log key or
 * commands-file rule lives in this file: those are the core's.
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
export const CHAT_COMPLETIONS_PATH = "/v1/chat/completions";

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function partsOf(content: unknown): Json[] {
	if (typeof content === "string") return [{ type: "text", text: content }];
	return Array.isArray(content) ? content.filter(isRecord) : [];
}

/** The text of a content value: a string, or its text parts. */
function textOf(content: unknown): string {
	return partsOf(content)
		.filter((part) => part.type === "text" && typeof part.text === "string")
		.map((part) => part.text as string)
		.join("\n");
}

/** A prompt's text without the program's `<user_query>` wrapping around it. */
export function personText(text: string): string {
	const match = /^\s*<user_query>\n?([\s\S]*?)\n?<\/user_query>\s*$/.exec(text);
	return match === null ? text : (match[1] as string);
}

/** A data URL's bytes as latin1 text, or null for anything else. */
function dataUrlBytes(url: unknown): string | null {
	if (typeof url !== "string") return null;
	const match = /^data:[^;,]*;base64,(.*)$/s.exec(url);
	return match === null ? null : Buffer.from(match[1] as string, "base64").toString("latin1");
}

/** A tool the request offers: a function tool by its schema. */
function offeredFrom(tool: unknown): OfferedTool[] {
	if (!isRecord(tool) || tool.type !== "function" || !isRecord(tool.function)) return [];
	const fn = tool.function;
	if (typeof fn.name !== "string") return [];
	return [
		{
			namespace: null,
			name: fn.name,
			kind: "function",
			description: typeof fn.description === "string" ? fn.description : "",
			parameters: fn.parameters,
		},
	];
}

/** The function a request forces with `tool_choice`, or null. */
function forcedFunction(parsed: Json): string | null {
	const choice = parsed.tool_choice;
	if (!isRecord(choice) || choice.type !== "function" || !isRecord(choice.function)) return null;
	return typeof choice.function.name === "string" ? choice.function.name : null;
}

/** The string properties a forced function's schema requires: its structured answer's keys. */
function requiredStrings(offered: readonly OfferedTool[], name: string): string[] {
	const tool = offered.find((candidate) => candidate.name === name);
	const schema = isRecord(tool?.parameters) ? tool.parameters : {};
	const properties = isRecord(schema.properties) ? schema.properties : {};
	const required = Array.isArray(schema.required) ? schema.required : [];
	return required.filter(
		(key): key is string =>
			typeof key === "string" &&
			isRecord(properties[key]) &&
			(properties[key] as Json).type === "string",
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
	const offered = Array.isArray(parsed.tools) ? parsed.tools.flatMap(offeredFrom) : [];

	const system: string[] = [];
	const user: string[] = [];
	const toolOutputs: string[] = [];
	const fileBytes: string[] = [];
	const imageBytes: string[] = [];

	// The program's own notes ride user messages (its `<user_info>` block and every
	// `<system-reminder>`): read as the program's, never as the person's words.
	const programNote = (message: Json) =>
		message.role === "user" && /^\s*<(?:system-reminder|user_info)>/.test(textOf(message.content));
	let newestUser = -1;
	messages.forEach((message, index) => {
		if (message.role === "user" && !programNote(message) && textOf(message.content) !== "")
			newestUser = index;
	});

	let priorAssistant = 0;
	const priorToolCalls: string[] = [];
	let outputAfterNewest = false;
	messages.forEach((message, index) => {
		if (message.role === "system" || message.role === "developer" || programNote(message)) {
			system.push(textOf(message.content));
			return;
		}
		if (message.role === "assistant") {
			if (index < newestUser) priorAssistant += 1;
			const calls = Array.isArray(message.tool_calls) ? message.tool_calls.filter(isRecord) : [];
			for (const call of calls) {
				const fn = isRecord(call.function) ? call.function : {};
				if (index < newestUser) {
					priorToolCalls.push(`${String(fn.name)} ${String(fn.arguments ?? "{}")}`);
				}
			}
			return;
		}
		if (message.role === "tool") {
			toolOutputs.push(textOf(message.content));
			// A file the program read comes back as media inside the tool's answer.
			for (const part of partsOf(message.content)) {
				if (part.type === "image_url" && isRecord(part.image_url)) {
					const bytes = dataUrlBytes(part.image_url.url);
					if (bytes !== null) imageBytes.push(bytes);
				}
			}
			if (index > newestUser) outputAfterNewest = true;
			return;
		}
		if (message.role !== "user") return;
		const words = personText(textOf(message.content));
		if (words !== "") user.push(words);
		for (const part of partsOf(message.content)) {
			if (part.type === "image_url" && isRecord(part.image_url)) {
				const bytes = dataUrlBytes(part.image_url.url);
				if (bytes !== null) imageBytes.push(bytes);
			}
			if (part.type === "file" && isRecord(part.file)) {
				const bytes = dataUrlBytes(part.file.file_data);
				if (bytes !== null) fileBytes.push(bytes);
			}
		}
	});

	// The program's side requests: the title (one function forced) and the dashboard line
	// (no tools at all) are answered as titles, and no marker applies to either.
	const forced = forcedFunction(parsed);
	let structured: NeutralRequest["structured"] = null;
	if (forced !== null) structured = { requiredStrings: requiredStrings(offered, forced) };
	else if (offered.length === 0) structured = { requiredStrings: [] };

	const newest = newestUser >= 0 ? messages[newestUser] : undefined;
	return {
		model,
		structured,
		systemText: system.join("\n"),
		userText: user.join("\n"),
		newestUserText: newest === undefined ? "" : personText(textOf(newest.content)),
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

/** The status and error code of each failure, in the OpenAI-compatible error envelope. */
const FAILURES: Readonly<Record<FailureKind, { status: number; code: string; headers?: Json }>> = {
	auth: { status: 401, code: "invalid_api_key" },
	quota: { status: 429, code: "rate_limit_exceeded", headers: { "retry-after": "1" } },
	usage_limit: { status: 429, code: "insufficient_quota" },
	server: { status: 500, code: "internal_error" },
	unknown_model: { status: 404, code: "model_not_found" },
};

/** A fixed request id: the mock never reads a clock or a random source. */
export const REQUEST_ID = "req_mock";

/** The envelope of an error: `{error: {message, type, code}}`. */
export function errorEnvelope(code: string, message: string): string {
	return JSON.stringify({ error: { message, type: "invalid_request_error", code } });
}

function errorAnswer(
	status: number,
	code: string,
	message: string,
	headers: Json = {},
): WireAnswer {
	return {
		status,
		headers: {
			"content-type": "application/json",
			"x-request-id": REQUEST_ID,
			...headers,
		} as Record<string, string>,
		body: errorEnvelope(code, message),
		events: [],
		cut: false,
	};
}

/** The 404 a path the mock does not implement gets. */
export function notFound(message: string): WireAnswer {
	return errorAnswer(404, "not_found", message);
}

/** The 400 an unreadable request gets. */
export function badRequest(message: string): WireAnswer {
	return errorAnswer(400, "invalid_request", message);
}

interface Rendered {
	readonly content: string | null;
	readonly toolCalls: readonly Json[];
	readonly finish: "stop" | "tool_calls";
}

/**
 * The message an answer makes. A structured answer with keys is a call of the forced
 * function, named by its one required property (the program's title function and its
 * property share the name); one with none is the dashboard line's text.
 */
function messageOf(answer: Answer, ids: (prefix: string) => string): Rendered {
	switch (answer.kind) {
		case "text":
			return { content: answer.text, toolCalls: [], finish: "stop" };
		case "structured": {
			const keys = Object.keys(answer.value);
			if (keys.length === 0) return { content: "mock title", toolCalls: [], finish: "stop" };
			return {
				content: null,
				toolCalls: [
					{
						id: ids("call"),
						type: "function",
						function: { name: keys[0], arguments: JSON.stringify(answer.value) },
					},
				],
				finish: "tool_calls",
			};
		}
		case "call":
			return {
				content: null,
				toolCalls: [
					{
						id: ids("call"),
						type: "function",
						function: { name: answer.name, arguments: JSON.stringify(answer.args) },
					},
				],
				finish: "tool_calls",
			};
		default:
			// A free-form tool has no Chat Completions form: the core decides one only for a program harness.
			throw new Error(`the Chat Completions dialect cannot render a ${answer.kind} answer`);
	}
}

const ZERO_USAGE = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };

function chunk(
	id: string,
	model: string,
	delta: Json,
	finish: string | null,
	usage = false,
): string {
	return `data: ${JSON.stringify({
		id,
		object: "chat.completion.chunk",
		created: 0,
		model,
		choices: [{ index: 0, delta, finish_reason: finish }],
		...(usage ? { usage: ZERO_USAGE } : {}),
	})}\n\n`;
}

const DONE = "data: [DONE]\n\n";

/** Renders the core's decision for a request. */
export function render(decision: Decision, model: string, stream: boolean): WireAnswer {
	const { answer, digest } = decision;
	if (answer.kind === "failure") {
		const failure = FAILURES[answer.failure];
		return errorAnswer(failure.status, failure.code, answer.message, failure.headers);
	}
	let counter = 0;
	const ids = (prefix: string) => {
		counter += 1;
		return `${prefix}_mock_${digest}_${counter}`;
	};
	const id = ids("chatcmpl");
	const headers = { "content-type": "text/event-stream", "x-request-id": REQUEST_ID };

	if (answer.kind === "cut") {
		// The text answer's first piece, then nothing.
		return {
			status: 200,
			headers,
			body: null,
			events: [chunk(id, model, { role: "assistant", content: answer.text }, null)],
			cut: true,
		};
	}

	const message = messageOf(answer, ids);
	if (!stream) {
		return {
			status: 200,
			headers: { "content-type": "application/json", "x-request-id": REQUEST_ID },
			body: JSON.stringify({
				id,
				object: "chat.completion",
				created: 0,
				model,
				choices: [
					{
						index: 0,
						message: {
							role: "assistant",
							content: message.content,
							...(message.toolCalls.length > 0 ? { tool_calls: message.toolCalls } : {}),
						},
						finish_reason: message.finish,
					},
				],
				usage: ZERO_USAGE,
			}),
			events: [],
			cut: false,
		};
	}
	const delta: Json =
		message.toolCalls.length > 0
			? {
					role: "assistant",
					tool_calls: message.toolCalls.map((call, index) => ({ index, ...call })),
				}
			: { role: "assistant", content: message.content ?? "" };
	return {
		status: 200,
		headers,
		body: null,
		events: [chunk(id, model, delta, null), chunk(id, model, {}, message.finish, true), DONE],
		cut: false,
	};
}

/** The dialect, as the server takes it. */
export const chatCompletionsDialect: Dialect = {
	readRequest,
	wantsStream,
	render,
	notFound,
	badRequest,
};
