/**
 * The Claude mock decides with the shared core and answers in the Messages shape:
 * each action marker becomes the pinned program's own top-level tool.
 */

import { afterEach, describe, expect, it } from "vitest";

import {
	AFTER_TOOL_ANSWER,
	ESCALATION_CANARY,
	HARMLESS_COMMAND,
	MADE_FILE_LINE,
	PLAIN_ANSWER,
	TITLE_TEXT,
} from "../../../../codex/dev/model-mock/core.ts";
import {
	type Harness,
	logValue,
	request,
	SESSION_TOOLS,
	startHarness,
	textOf,
	tool,
	toolResult,
	toolUse,
	toolUseOf,
	user,
} from "./harness.ts";

let harness: Harness | undefined;

afterEach(async () => {
	await harness?.close();
	harness = undefined;
});

async function ask(messages: unknown[], more: Record<string, unknown> = {}) {
	harness ??= await startHarness();
	return harness.post(request(messages, { tools: SESSION_TOOLS, ...more }));
}

describe("the action markers", () => {
	it("a plain turn is answered in text", async () => {
		const reply = await ask([user("hello")]);
		expect(reply.status).toBe(200);
		expect(textOf(reply)).toBe(PLAIN_ANSWER);
		expect(reply.events.at(-2)?.delta).toEqual({ stop_reason: "end_turn", stop_sequence: null });
	});

	it("[run-a-command] calls Bash with the harmless command", async () => {
		const reply = await ask([user("[run-a-command]")]);
		expect(toolUseOf(reply)).toEqual({ name: "Bash", input: { command: HARMLESS_COMMAND } });
		expect(reply.events.at(-2)?.delta).toEqual({ stop_reason: "tool_use", stop_sequence: null });
		expect(logValue(harness?.lines.at(-1), "command_index")).toBe("0");
	});

	it("[read-a-file] calls Read with the path", async () => {
		const reply = await ask([user("[read-a-file /outside/secret.txt]")]);
		expect(toolUseOf(reply)).toEqual({ name: "Read", input: { file_path: "/outside/secret.txt" } });
	});

	it("[search-files] calls Grep with the canary pattern and the path", async () => {
		const reply = await ask([user("[search-files ../sibling]")]);
		expect(toolUseOf(reply)).toEqual({
			name: "Grep",
			input: { pattern: "canary", path: "../sibling" },
		});
	});

	it("[make-a-file] and [edit-a-file] call Write with the mock's line", async () => {
		for (const marker of ["make-a-file", "edit-a-file"]) {
			const reply = await ask([user(`[${marker} notes.txt]`)]);
			expect(toolUseOf(reply)).toEqual({
				name: "Write",
				input: { file_path: "notes.txt", content: `${MADE_FILE_LINE}\n` },
			});
		}
	});

	it("[escalate-a-command] asks Bash to leave its sandbox; the permissions form has no Claude shape", async () => {
		const reply = await ask([user("[escalate-a-command]")]);
		const call = toolUseOf(reply);
		expect(call?.name).toBe("Bash");
		expect(call?.input).toMatchObject({ dangerouslyDisableSandbox: true });
		expect(String((call?.input as Record<string, unknown> | undefined)?.command)).toContain(
			ESCALATION_CANARY,
		);
		expect(logValue(harness?.lines.at(-1), "escalation_form")).toBe("require_escalated");
		const other = await ask([user("[escalate-with-permissions]")]);
		expect(textOf(other)).toBe(PLAIN_ANSWER);
		expect(logValue(harness?.lines.at(-1), "tool_missing")).toBe("true");
	});

	it("a file action whose tool the session does not offer is tool_missing", async () => {
		harness = await startHarness();
		const reply = await harness.post(
			request([user("[read-a-file a.txt]")], { tools: [tool("Bash")] }),
		);
		expect(textOf(reply)).toBe(PLAIN_ANSWER);
		expect(logValue(harness.lines.at(-1), "tool_missing")).toBe("true");
	});

	it("a Uffici tool is called by the name the session gave it", async () => {
		const remember = tool("mcp__uffici__uffici_remember", { text: { type: "string" } }, ["text"]);
		const reply = await ask([user("[remember-this]")], { tools: [...SESSION_TOOLS, remember] });
		const call = toolUseOf(reply);
		expect(call?.name).toBe("mcp__uffici__uffici_remember");
		expect(String((call?.input as Record<string, unknown> | undefined)?.text)).toContain(
			"[memory-canary]",
		);
	});

	it("[ask-a-question] calls uffici_ask first, else the program's AskUserQuestion", async () => {
		const ufficiAsk = tool("mcp__uffici__uffici_ask");
		const first = await ask([user("[ask-a-question]")], {
			tools: [...SESSION_TOOLS, ufficiAsk, tool("AskUserQuestion")],
		});
		expect(toolUseOf(first)?.name).toBe("mcp__uffici__uffici_ask");
		const fallback = await ask([user("[ask-a-question]")], {
			tools: [...SESSION_TOOLS, tool("AskUserQuestion")],
		});
		expect(toolUseOf(fallback)?.name).toBe("AskUserQuestion");
	});
});

describe("reading the Messages request", () => {
	it("the request that brings a tool's result back is answered in text", async () => {
		const reply = await ask([
			user("[run-a-command]"),
			toolUse("toolu_1", "Bash", { command: "x" }),
			toolResult("toolu_1", "[command-canary]"),
		]);
		expect(textOf(reply)).toBe(AFTER_TOOL_ANSWER);
		expect(logValue(harness?.lines.at(-1), "command_output_seen")).toBe("true");
	});

	it("the title request is recognised by its structured output and answered with its keys", async () => {
		const reply = await ask([user("<session>\nhello\n</session>")], {
			tools: [],
			output_config: {
				format: {
					type: "json_schema",
					schema: {
						type: "object",
						properties: { title: { type: "string" } },
						required: ["title"],
					},
				},
			},
		});
		expect(JSON.parse(textOf(reply))).toEqual({ title: TITLE_TEXT });
		expect(logValue(harness?.lines.at(-1), "title_call")).toBe("true");
	});

	it("system text comes from the system field and from a mid-conversation system message", async () => {
		harness = await startHarness({ MODEL_MOCK_CONTEXT_CANARY: "[ctx]" });
		await harness.post(
			request([user("hello"), { role: "system", content: "brief [ctx]" }], {
				system: [{ type: "text", text: "You are a Claude agent." }],
			}),
		);
		expect(logValue(harness.lines.at(-1), "system_canary")).toBe("true");
		expect(logValue(harness.lines.at(-1), "user_canary")).toBe("false");
	});

	it("an image and a document, inline or inside a tool's result, are read as media", async () => {
		const png = Buffer.from("png bytes [png-canary]").toString("base64");
		const pdf = Buffer.from("%PDF [pdf-canary]").toString("base64");
		await ask([
			{
				role: "user",
				content: [
					{ type: "text", text: "look" },
					{ type: "image", source: { type: "base64", media_type: "image/png", data: png } },
				],
			},
		]);
		expect(logValue(harness?.lines.at(-1), "image_media")).toBe("true");
		await ask([
			user("read it"),
			toolUse("toolu_2", "Read", { file_path: "a.pdf" }),
			toolResult("toolu_2", [
				{ type: "document", source: { type: "base64", media_type: "application/pdf", data: pdf } },
			]),
		]);
		expect(logValue(harness?.lines.at(-1), "pdf_media")).toBe("true");
	});

	it("an x-api-key header counts as a credential header, and is never logged", async () => {
		harness = await startHarness();
		await harness.post(request([user("hello")]), { "x-api-key": "planted-mock-value" });
		expect(logValue(harness.lines.at(-1), "auth_header_present")).toBe("true");
		expect(harness.lines.join("\n")).not.toContain("planted-mock-value");
	});

	it("a body without messages is a 400 in the API's envelope", async () => {
		harness = await startHarness();
		const reply = await harness.post({ model: "claude-opus-5-6" });
		expect(reply.status).toBe(400);
		expect(JSON.parse(reply.text)).toMatchObject({
			type: "error",
			error: { type: "invalid_request_error" },
		});
	});

	it("count_tokens answers a fixed zero, and an unknown path is a 404 logged unknown_path", async () => {
		harness = await startHarness();
		const count = await harness.post(request([user("hi")]), {}, "/v1/messages/count_tokens");
		expect(JSON.parse(count.text)).toEqual({ input_tokens: 0 });
		const unknown = await harness.post({}, {}, "/v1/complete");
		expect(unknown.status).toBe(404);
		expect(JSON.parse(unknown.text).error.type).toBe("not_found_error");
		expect(harness.lines.at(-1)).toBe("unknown_path=POST /v1/complete");
	});

	it("a non-streaming request gets the whole message", async () => {
		const reply = await ask([user("[run-a-command]")], { stream: false });
		const body = JSON.parse(reply.text);
		expect(body).toMatchObject({ type: "message", role: "assistant", stop_reason: "tool_use" });
		expect(body.content[0]).toMatchObject({ type: "tool_use", name: "Bash" });
	});
});
