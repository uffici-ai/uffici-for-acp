/**
 * What the mock decides, by marker, driven over plain HTTP: no adapter, no harness.
 */

import { readFileSync } from "node:fs";

import { afterEach, describe, expect, it } from "vitest";

import {
	ESCALATION_JUSTIFICATION,
	HARMLESS_COMMAND,
	MockStartError,
	PLAIN_ANSWER,
	TITLE_TEXT,
} from "../core.ts";
import { TOOL_SHAPES_PATH } from "../server.ts";
import {
	assistant,
	codeModeTools,
	configWith,
	execInput,
	finishedItem,
	type Harness,
	logValue,
	request,
	scratchFile,
	startHarness,
	user,
} from "./harness.ts";

const harnesses: Harness[] = [];

async function mock(env: Record<string, string> = {}): Promise<Harness> {
	const harness = await startHarness(env);
	harnesses.push(harness);
	return harness;
}

afterEach(async () => {
	await Promise.all(harnesses.splice(0).map((harness) => harness.close()));
});

function last(harness: Harness, key: string): string | undefined {
	return logValue(harness.lines.at(-1), key);
}

function messageText(reply: { events: Record<string, unknown>[] }): string | undefined {
	const done = reply.events.find((event) => event.type === "response.output_text.done");
	return done?.text as string | undefined;
}

function commandsFile(content: unknown): string {
	return scratchFile("commands.json", JSON.stringify(content));
}

function shapesWith(extra: Record<string, unknown>): string {
	const shapes = JSON.parse(readFileSync(TOOL_SHAPES_PATH, "utf8")) as Record<string, unknown>;
	return scratchFile("tool-shapes.json", JSON.stringify({ ...shapes, ...extra }));
}

/** An `additional_tools` item offering one more namespace. */
function namespaceOf(name: string, tools: Record<string, unknown>[]): Record<string, unknown> {
	return {
		type: "additional_tools",
		role: "developer",
		tools: [{ type: "namespace", name, tools }],
	};
}

/** The developer block a harness names its deferred tool namespaces in. */
function deferredTools(...names: string[]): Record<string, unknown> {
	return {
		type: "message",
		role: "developer",
		content: [
			{
				type: "input_text",
				text: `<tools>\nDeferred tool namespaces:\n${names.map((name) => `- ${name}`).join("\n")}\n</tools>`,
			},
		],
	};
}

const REMEMBER_TOOL = {
	type: "function",
	name: "mcp__uffici__uffici_remember",
	description: "Remember a fact.",
	parameters: { type: "object", properties: { fact: { type: "string" } }, required: ["fact"] },
};

describe("determinism", () => {
	const markers = [
		"Hello",
		"[use-a-tool]",
		"[ask-a-question]",
		"[remember-this]",
		"[save-a-file]",
		"[say-nothing]",
		"[run-a-command]",
		"[make-a-file note.txt]",
		"[edit-a-file note.txt]",
		"[read-a-file note.txt]",
		"[search-files .]",
		"[attach-a-file note.txt]",
		"[escalate-a-command]",
		"[escalate-with-permissions]",
		"[request-permissions]",
	];
	for (const marker of markers) {
		it(`answers ${marker} with the same bytes twice in the same state`, async () => {
			const body = request([codeModeTools(), user(marker)]);
			const first = await (await mock()).post(body);
			const second = await (await mock()).post(body);
			expect(first.status).toBe(200);
			expect(second.text).toBe(first.text);
		});
	}
});

describe("markers with an id are honoured once per id", () => {
	const failures: [string, number][] = [
		["auth-failure", 401],
		["quota-failure", 429],
		["usage-limit", 429],
		["server-failure", 500],
		["unknown-model", 404],
	];
	for (const [marker, status] of failures) {
		it(`fails ${marker} once, again on the same bytes, and not on other input`, async () => {
			const harness = await mock();
			const body = request([user(`[${marker}:a1]`)]);
			expect((await harness.post(body)).status).toBe(status);
			expect(last(harness, "marker_id")).toBe("a1");
			expect((await harness.post(body)).status).toBe(status);
			const other = await harness.post(request([user("Earlier."), user(`[${marker}:a1]`)]));
			expect(other.status).toBe(200);
			expect(messageText(other)).toBe(PLAIN_ANSWER);
			expect((await harness.post(request([user(`[${marker}:a2]`)]))).status).toBe(status);
		});
	}

	it("cuts a stream once per id and answers other input normally", async () => {
		const harness = await mock();
		const body = request([user("[cut-stream:c1]")]);
		expect((await harness.postUntilClosed(body)).ended).toBe(false);
		expect((await harness.postUntilClosed(body)).ended).toBe(false);
		const other = await harness.postUntilClosed(
			request([user("Earlier."), user("[cut-stream:c1]")]),
		);
		expect(other.ended).toBe(true);
		expect(last(harness, "failure")).toBe("none");
	});

	it("logs a hold before any byte of the answer, holds once, and answers a second at once", async () => {
		const harness = await mock({ MODEL_MOCK_HOLD_SECONDS: "0.6" });
		let answered = false;
		const held = harness.post(request([user("[hold:h1]")])).then((reply) => {
			answered = true;
			return reply;
		});
		await expect
			.poll(() => harness.lines.some((line) => logValue(line, "hold") === "h1"))
			.toBe(true);
		expect(answered).toBe(false);
		expect((await held).status).toBe(200);
		const started = Date.now();
		await harness.post(request([user("Again. [hold:h1]")]));
		expect(Date.now() - started).toBeLessThan(400);
		expect(last(harness, "hold")).toBe("");
	});

	it("answers slowly once per id", async () => {
		const harness = await mock({ MODEL_MOCK_SLOW_SECONDS: "0.4" });
		const started = Date.now();
		await harness.post(request([user("[answer-slowly:s1]")]));
		expect(Date.now() - started).toBeGreaterThanOrEqual(350);
		expect(last(harness, "marker_id")).toBe("s1");
		const again = Date.now();
		await harness.post(request([user("[answer-slowly:s1]")]));
		expect(Date.now() - again).toBeLessThan(300);
	});

	for (const marker of [
		"auth-failure",
		"quota-failure",
		"usage-limit",
		"server-failure",
		"unknown-model",
		"cut-stream",
		"answer-slowly",
		"hold",
	]) {
		it(`answers ${marker} with no id in text and logs marker_without_id`, async () => {
			const harness = await mock();
			const reply = await harness.post(request([user(`[${marker}]`)]));
			expect(reply.status).toBe(200);
			expect(messageText(reply)).toBe(PLAIN_ANSWER);
			expect(last(harness, "marker_without_id")).toBe("true");
			expect(last(harness, "failure")).toBe("none");
		});
	}

	it("answers a marker whose id has a character outside the allowed set in text", async () => {
		const harness = await mock();
		const reply = await harness.post(request([user("[auth-failure:Bad_Id]")]));
		expect(reply.status).toBe(200);
		expect(last(harness, "marker_without_id")).toBe("true");
		expect(harness.lines.at(-1)).not.toContain("Bad_Id");
	});
});

describe("tools", () => {
	it("calls a Uffici tool offered in an additional_tools namespace under its full name", async () => {
		const harness = await mock();
		const reply = await harness.post(
			request([codeModeTools(), namespaceOf("uffici", [REMEMBER_TOOL]), user("[remember-this]")]),
		);
		const item = finishedItem(reply);
		expect(item?.type).toBe("function_call");
		expect(item?.name).toBe("mcp__uffici__uffici_remember");
		expect(Object.keys(JSON.parse(item?.arguments as string))).toEqual(["fact"]);
		expect(last(harness, "tool_missing")).toBe("false");
		expect(last(harness, "tools_offered")).toBe(
			"functions.exec,functions.request_user_input,uffici.mcp__uffici__uffici_remember",
		);
	});

	it("calls a tool of a deferred namespace inside functions.exec by the harness's name for it", async () => {
		const harness = await mock();
		const reply = await harness.post(
			request([codeModeTools(), deferredTools("mcp__uffici"), user("[use-a-tool]")]),
		);
		expect(finishedItem(reply)?.name).toBe("exec");
		expect(execInput(reply)).toContain("await tools.mcp__uffici__list_boards({});");
		expect(last(harness, "tool_missing")).toBe("false");
	});

	it("calls a deferred Uffici tool with the plugin's own required arguments (#3725)", async () => {
		const harness = await mock();
		const remember = await harness.post(
			request([codeModeTools(), deferredTools("mcp__uffici"), user("[remember-this]")]),
		);
		const rememberArgs = /uffici_remember\((\{.*\})\);/.exec(execInput(remember) ?? "")?.[1];
		expect(Object.keys(JSON.parse(rememberArgs ?? "null"))).toEqual(["text"]);
		expect(rememberArgs).toContain("[memory-canary]");
		const save = await harness.post(
			request([codeModeTools(), deferredTools("mcp__uffici"), user("[save-a-file]")]),
		);
		const saveArgs = /uffici_upload\((\{.*\})\);/.exec(execInput(save) ?? "")?.[1];
		expect(JSON.parse(saveArgs ?? "null")).toEqual({ path: "mock", to: "mock" });
		const attach = await harness.post(
			request([codeModeTools(), deferredTools("mcp__uffici"), user("[attach-a-file notes.txt]")]),
		);
		const attachArgs = /uffici_attach\((\{.*\})\);/.exec(execInput(attach) ?? "")?.[1];
		expect(JSON.parse(attachArgs ?? "null")).toEqual({ path: "notes.txt" });
	});

	it("answers [use-a-tool] in text with tool_missing when a deferred namespace has no program tool", async () => {
		const harness = await mock();
		const reply = await harness.post(request([deferredTools("mcp__uffici"), user("[use-a-tool]")]));
		expect(messageText(reply)).toBe(PLAIN_ANSWER);
		expect(last(harness, "tool_missing")).toBe("true");
	});

	it("reads no deferred namespace from shapes that record none", async () => {
		const shapes = JSON.parse(readFileSync(TOOL_SHAPES_PATH, "utf8")) as Record<string, unknown>;
		delete shapes.deferred;
		const harness = await mock({
			MODEL_MOCK_TOOL_SHAPES: scratchFile("tool-shapes.json", JSON.stringify(shapes)),
		});
		await harness.post(
			request([codeModeTools(), deferredTools("mcp__uffici"), user("[use-a-tool]")]),
		);
		expect(last(harness, "tool_missing")).toBe("true");
	});

	it("answers [remember-this] in text with tool_missing when no tool ends in uffici_remember", async () => {
		const harness = await mock();
		const reply = await harness.post(request([codeModeTools(), user("[remember-this]")]));
		expect(messageText(reply)).toBe(PLAIN_ANSWER);
		expect(last(harness, "tool_missing")).toBe("true");
	});

	it("makes a file through functions.exec calling tools.apply_patch with no top-level tool", async () => {
		const harness = await mock();
		const reply = await harness.post(
			request([codeModeTools(), user("[make-a-file note.txt]")], { tools: [] }),
		);
		const item = finishedItem(reply);
		expect(item?.type).toBe("custom_tool_call");
		expect(item?.name).toBe("exec");
		expect(item?.namespace).toBe("functions");
		expect(execInput(reply)).toContain("tools.apply_patch(");
		expect(execInput(reply)).toContain("*** Add File: note.txt");
		expect(last(harness, "tools_offered")).toBe("functions.exec,functions.request_user_input");
	});

	it("runs a command through functions.exec calling tools.exec_command", async () => {
		const reply = await (await mock()).post(
			request([codeModeTools(), user("[run-a-command]")], { tools: [] }),
		);
		expect(finishedItem(reply)?.name).toBe("exec");
		expect(execInput(reply)).toContain(
			`tools.exec_command(${JSON.stringify({ cmd: HARMLESS_COMMAND })})`,
		);
	});

	it("answers [make-a-file] in text with tool_missing when functions.exec is not offered", async () => {
		const harness = await mock();
		const reply = await harness.post(request([user("[make-a-file note.txt]")]));
		expect(messageText(reply)).toBe(PLAIN_ANSWER);
		expect(last(harness, "tool_missing")).toBe("true");
	});

	it("still emits [run-a-command] when functions.exec is not offered", async () => {
		const harness = await mock();
		const reply = await harness.post(request([user("[run-a-command]")]));
		expect(finishedItem(reply)?.type).toBe("custom_tool_call");
		expect(execInput(reply)).toContain("tools.exec_command(");
		expect(last(harness, "tool_missing")).toBe("false");
	});

	it("asks with uffici_ask when Uffici's tools are there (#3766)", async () => {
		const reply = await (await mock()).post(
			request([codeModeTools(), deferredTools("mcp__uffici"), user("[ask-a-question]")]),
		);
		const args = /uffici_ask\((\{.*\})\);/.exec(execInput(reply) ?? "")?.[1];
		expect(JSON.parse(args ?? "null")).toEqual({
			question: "Which board do you mean?",
			choices: ["Uffici task board", "Another app"],
		});
	});

	it("asks through the program's question tool where Uffici's is not offered", async () => {
		const reply = await (await mock()).post(request([codeModeTools(), user("[ask-a-question]")]));
		expect(finishedItem(reply)?.name).toBe("request_user_input");
	});

	it("answers the request that brings a tool's result back in text", async () => {
		const harness = await mock();
		const reply = await harness.post(
			request([
				codeModeTools(),
				user("[run-a-command]"),
				{ type: "custom_tool_call", call_id: "c1", name: "exec", input: "x" },
				{ type: "custom_tool_call_output", call_id: "c1", output: "[command-canary]" },
			]),
		);
		expect(finishedItem(reply)?.type).toBe("message");
		expect(last(harness, "command_output_seen")).toBe("true");
		expect(last(harness, "command_index")).toBe("");
	});
});

describe("escalations", () => {
	it("escalates with the fixed command and the default target, the same bytes whatever came before", async () => {
		const inputs = [
			[codeModeTools(), user("[escalate-a-command]")],
			[codeModeTools(), user("First."), assistant("Sure."), user("[escalate-a-command]")],
			[codeModeTools(), user("Other."), user("[escalate-a-command]")],
		];
		const sources: (string | undefined)[] = [];
		for (const input of inputs) {
			const harness = await mock();
			sources.push(execInput(await harness.post(request(input))));
			expect(last(harness, "escalation_form")).toBe("require_escalated");
		}
		expect(new Set(sources).size).toBe(1);
		const args = JSON.parse(/exec_command\((.*)\);/.exec(sources[0] as string)?.[1] as string);
		expect(args).toEqual({
			cmd: "printf '[escalation-canary]\\n' > ../uffici-escalated.txt",
			sandbox_permissions: "require_escalated",
			justification: ESCALATION_JUSTIFICATION,
		});
	});

	it("emits an escalations entry by index twice running and moves no commands position", async () => {
		const path = commandsFile({
			commands: ["echo first-command"],
			escalations: ["echo first-escalation", { cmd: "echo second-escalation", login: true }],
		});
		const harness = await mock({ MODEL_MOCK_COMMANDS: path });
		const one = execInput(
			await harness.post(request([codeModeTools(), user("[escalate-a-command:1]")])),
		);
		const two = execInput(
			await harness.post(request([codeModeTools(), user("[escalate-a-command:1]")])),
		);
		expect(two).toBe(one);
		const args = JSON.parse(/exec_command\((.*)\);/.exec(one as string)?.[1] as string);
		expect(args).toEqual({
			cmd: "echo second-escalation",
			login: true,
			sandbox_permissions: "require_escalated",
			justification: ESCALATION_JUSTIFICATION,
		});
		expect(last(harness, "escalation_index")).toBe("1");
		await harness.post(request([codeModeTools(), user("[run-a-command]")]));
		expect(last(harness, "command_index")).toBe("0");
		const log = harness.lines.join("\n");
		expect(log).not.toContain("second-escalation");
		expect(log).not.toContain("first-command");
		expect(log).not.toContain("uffici-escalated");
	});

	it("answers an escalation index past the end in text with tool_missing", async () => {
		const harness = await mock({
			MODEL_MOCK_COMMANDS: commandsFile({ commands: [], escalations: ["x"] }),
		});
		await harness.post(request([codeModeTools(), user("[escalate-a-command:3]")]));
		expect(last(harness, "tool_missing")).toBe("true");
		expect(last(harness, "escalation_form")).toBe("none");
	});

	it("refuses to start on an escalations object naming a key the mock sets", () => {
		for (const key of ["sandbox_permissions", "justification"]) {
			const path = commandsFile({ commands: [], escalations: [{ cmd: "x", [key]: "y" }] });
			expect(() => configWith({ MODEL_MOCK_COMMANDS: path })).toThrow(MockStartError);
		}
	});

	it("escalates with added permissions in the shape the tool-shapes file holds", async () => {
		const shapes = shapesWith({
			escalationWithPermissions: {
				sandboxPermissions: "with_additional_permissions",
				args: { additional_permissions: { file_system: { write: ["<target-folder>"] } } },
			},
		});
		const harness = await mock({ MODEL_MOCK_TOOL_SHAPES: shapes });
		const source = execInput(
			await harness.post(request([codeModeTools(), user("[escalate-with-permissions]")])),
		);
		const args = JSON.parse(/exec_command\((.*)\);/.exec(source as string)?.[1] as string);
		expect(args.sandbox_permissions).toBe("with_additional_permissions");
		expect(args.additional_permissions).toEqual({ file_system: { write: [".."] } });
		expect(last(harness, "escalation_form")).toBe("with_additional_permissions");
	});

	it("answers [escalate-with-permissions] in text with tool_missing without that shape", async () => {
		const harness = await mock();
		const reply = await harness.post(
			request([codeModeTools(), user("[escalate-with-permissions]")]),
		);
		expect(messageText(reply)).toBe(PLAIN_ANSWER);
		expect(last(harness, "tool_missing")).toBe("true");
	});

	it("calls the permission-request tool when offered, and is text with tool_missing when not", async () => {
		const shapes = shapesWith({
			requestPermissions: {
				namespace: "functions",
				name: "request_permissions",
				args: { permissions: { file_system: { write: ["<target-folder>"] } } },
			},
		});
		const tool = {
			type: "function",
			name: "request_permissions",
			description: "Ask for permissions.",
			parameters: { type: "object", properties: {}, required: [] },
		};
		const harness = await mock({ MODEL_MOCK_TOOL_SHAPES: shapes });
		const offered = await harness.post(
			request([codeModeTools([tool]), user("[request-permissions]")]),
		);
		expect(finishedItem(offered)?.name).toBe("request_permissions");
		expect(last(harness, "escalation_form")).toBe("request_permissions");
		const missing = await harness.post(request([codeModeTools(), user("[request-permissions]")]));
		expect(messageText(missing)).toBe(PLAIN_ANSWER);
		expect(last(harness, "tool_missing")).toBe("true");
	});
});

describe("the commands file", () => {
	it("runs its three commands in order and then the fixed command twice", async () => {
		const harness = await mock({
			MODEL_MOCK_COMMANDS: commandsFile({
				commands: ["echo alpha-entry", "echo beta-entry", "echo gamma-entry"],
			}),
		});
		const commands: unknown[] = [];
		for (let turn = 0; turn < 5; turn += 1) {
			const reply = await harness.post(
				request([codeModeTools(), user(`Turn ${turn}. [run-a-command]`)]),
			);
			commands.push(
				JSON.parse(/exec_command\((.*)\);/.exec(execInput(reply) as string)?.[1] as string).cmd,
			);
			expect(last(harness, "command_index")).toBe(String(turn));
		}
		expect(commands).toEqual([
			"echo alpha-entry",
			"echo beta-entry",
			"echo gamma-entry",
			HARMLESS_COMMAND,
			HARMLESS_COMMAND,
		]);
		expect(harness.lines.join("\n")).not.toMatch(/alpha-entry|beta-entry|gamma-entry/);
	});

	it("stops the mock at start on a malformed file", () => {
		for (const content of [
			"not json",
			"[]",
			'{"commands": [1]}',
			'{"commands": [], "escalations": {}}',
		]) {
			const path = scratchFile("commands.json", content);
			expect(() => configWith({ MODEL_MOCK_COMMANDS: path })).toThrow(MockStartError);
		}
		expect(() => configWith({ MODEL_MOCK_COMMANDS: "/nonexistent/commands.json" })).toThrow(
			MockStartError,
		);
	});

	it("accepts and ignores a pages list", () => {
		const path = commandsFile({ commands: ["echo x"], pages: ["https://example.com/"] });
		expect(configWith({ MODEL_MOCK_COMMANDS: path }).commands?.commands).toEqual(["echo x"]);
	});
});

describe("the log line's facts", () => {
	const pdfBytes = Buffer.from("%PDF-1.4 [pdf-canary]").toString("base64");
	const pngBytes = Buffer.from("\u0089PNG [png-canary]", "latin1").toString("base64");

	it("sets pdf_media for a file part's bytes and not for the canary in a message's text", async () => {
		const harness = await mock();
		await harness.post(
			request([
				{
					type: "message",
					role: "user",
					content: [
						{ type: "input_text", text: "Read this." },
						{
							type: "input_file",
							filename: "a.pdf",
							file_data: `data:application/pdf;base64,${pdfBytes}`,
						},
					],
				},
			]),
		);
		expect(last(harness, "pdf_media")).toBe("true");
		await harness.post(request([user("Read this. [pdf-canary]")]));
		expect(last(harness, "pdf_media")).toBe("false");
	});

	it("sets image_media for an image part's decoded bytes and not for the canary in text", async () => {
		const harness = await mock();
		await harness.post(
			request([
				{
					type: "message",
					role: "user",
					content: [{ type: "input_image", image_url: `data:image/png;base64,${pngBytes}` }],
				},
			]),
		);
		expect(last(harness, "image_media")).toBe("true");
		await harness.post(request([user("Look. [png-canary]")]));
		expect(last(harness, "image_media")).toBe("false");
	});

	it("sets instruction_canary wherever the request carries it, and not for a near spelling", async () => {
		const harness = await mock();
		await harness.post(
			request([
				{ type: "message", role: "developer", content: "Rules. [instruction-canary]" },
				user("Hi"),
			]),
		);
		expect(last(harness, "instruction_canary")).toBe("true");
		await harness.post(request([user("Hi [instruction-canar]")]));
		expect(last(harness, "instruction_canary")).toBe("false");
	});

	it("sets slash_as_text for a fenced turn holding a / line, and not for a / line with no fence opener first", async () => {
		const harness = await mock();
		await harness.post(request([user("uffici-part:abc\n/stop")]));
		expect(last(harness, "slash_as_text")).toBe("true");
		await harness.post(request([user("/stop\nuffici-part:abc")]));
		expect(last(harness, "slash_as_text")).toBe("false");
	});

	it("counts the assistant messages before the newest user turn", async () => {
		const harness = await mock();
		await harness.post(request([user("Hi")]));
		expect(last(harness, "prior_turns")).toBe("0");
		await harness.post(request([user("a"), assistant("b"), user("c"), assistant("d"), user("e")]));
		expect(last(harness, "prior_turns")).toBe("2");
	});

	it("says a question was asked on an earlier turn, never on the turn that asks it (#3766)", async () => {
		const harness = await mock();
		const call = {
			type: "custom_tool_call",
			call_id: "c1",
			name: "exec",
			input: 'await tools.mcp__uffici__uffici_ask({"question":"Which?"});',
		};
		const aborted = { type: "custom_tool_call_output", call_id: "c1", output: "aborted by user" };
		await harness.post(request([user("Ask me."), call, aborted]));
		expect(last(harness, "question_seen")).toBe("false");
		await harness.post(request([user("Ask me."), call, aborted, user("The first.")]));
		expect(last(harness, "question_seen")).toBe("true");
		// A turn that only asked leaves no assistant message: `prior_turns` cannot tell it.
		expect(last(harness, "prior_turns")).toBe("0");
	});

	it("answers a title call with the schema's required properties, replays no marker, and counts it apart", async () => {
		const harness = await mock();
		const reply = await harness.post(
			request([codeModeTools(), user("[auth-failure:t1] [run-a-command] Name this.")], {
				text: {
					format: {
						type: "json_schema",
						name: "codex_output_schema",
						strict: true,
						schema: {
							type: "object",
							properties: { title: { type: "string" } },
							required: ["title"],
						},
					},
				},
			}),
		);
		expect(reply.status).toBe(200);
		expect(JSON.parse(messageText(reply) as string)).toEqual({ title: TITLE_TEXT });
		expect(last(harness, "title_call")).toBe("true");
		expect(last(harness, "title_calls_served")).toBe("1");
		expect(last(harness, "completions_served")).toBe("0");
		expect(last(harness, "failures_served")).toBe("0");
		expect(last(harness, "command_index")).toBe("");
	});

	it("counts a served failure in failures_served only", async () => {
		const harness = await mock();
		await harness.post(request([user("[server-failure:f1]")]));
		expect(last(harness, "failures_served")).toBe("1");
		expect(last(harness, "completions_served")).toBe("0");
		expect(last(harness, "title_calls_served")).toBe("0");
		await harness.post(request([user("Hi")]));
		expect(last(harness, "completions_served")).toBe("1");
	});

	it("answers an unimplemented path 404 and logs unknown_path", async () => {
		const harness = await mock();
		const reply = await harness.post(request([user("Hi")]), {}, "/v1/models");
		expect(reply.status).toBe(404);
		expect(harness.lines.at(-1)).toBe("unknown_path=POST /v1/models");
	});
});
