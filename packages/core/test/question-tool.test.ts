/**
 * `uffici_ask` (#3766): Uffici's own question tool, called on a session's tool server
 * over the scripted agent and the companion stand-in — the turn ends with the question
 * card, and the person's answer is the next message on the same session.
 */

import { afterEach, describe, expect, it } from "vitest";

import { INSTRUCTIONS } from "../src/call-instructions.ts";
import {
	ASK_TOOL,
	ASKED_ANSWER,
	NOT_ASKED_SENTENCE,
	questionFromArguments,
	registerQuestionTool,
} from "../src/question-tool.ts";
import { AcpRig, type AcpRigOptions, type Message, until } from "./support/acp-rig.ts";
import { MemoryTransport } from "./support/memory-transport.ts";

let rig: AcpRig | undefined;
let restore: (() => void) | undefined;
afterEach(async () => {
	restore?.();
	restore = undefined;
	await rig?.stop();
	rig = undefined;
});

async function start(options: AcpRigOptions = {}) {
	const transport = new MemoryTransport();
	rig = await AcpRig.start({
		transport,
		payloadFor: (op) => (op === "tools.list" ? { tools: [] } : undefined),
		...options,
	});
	restore = registerQuestionTool(rig.client);
	return { current: rig, transport };
}

/** The id of the tool server the last opened session was given. */
function serverId(current: AcpRig): string {
	const opens = current.agent.received
		.map((record) => record.message)
		.filter((message) => ["session/new", "session/resume"].includes(String(message.method)));
	const params = opens.at(-1)?.params as { mcpServers: { serverId: string }[] };
	return params.mcpServers[0]?.serverId as string;
}

/** Briefs a request whose turn says `text` and then waits for the core's cancel. */
async function asking(current: AcpRig, requestId: string, text = ""): Promise<void> {
	const prompts = current.agent.calls("session/prompt").length;
	const steps: Record<string, unknown>[] = [{ waitCancel: {} }];
	if (text !== "") {
		steps.unshift({
			update: {
				sessionUpdate: "agent_message_chunk",
				messageId: "m1",
				content: { type: "text", text },
			},
		});
	}
	await current.agent.behave("session/prompt", { steps }, true);
	await current.brief(requestId, { conversationId: "c" });
	await until(() => current.agent.calls("session/prompt").length === prompts + 1);
}

const ASK = { question: "Which office should I check?", choices: ["Lisbon", "Porto"] };
const questionOf = (post: Message | undefined) => post?.question as { id: string } | undefined;

describe("uffici_ask", () => {
	it("ends the turn with the card, and the answer wakes the same session", async () => {
		const { current, transport } = await start();
		await asking(current, "r1");
		const answer = await transport.call(serverId(current), ASK_TOOL, ASK);
		expect(answer).toEqual(ASKED_ANSWER);
		expect(await current.closed("r1")).toMatchObject({ outcome: "answered" });
		expect(current.agent.calls("session/cancel")).toHaveLength(1);
		const posts = current.posts("r1");
		expect(posts).toHaveLength(1);
		expect(posts[0]).toMatchObject({
			text: ASK.question,
			question: { choices: ["Lisbon", "Porto"], multiSelect: false },
		});

		await current.brief("r2", { conversationId: "c" });
		expect(await current.closed("r2")).toMatchObject({ outcome: "answered" });
		expect(current.agent.calls("session/new")).toHaveLength(1);
		expect(current.agent.promptSession(1)).toBe(current.agent.promptSession(0));
	});

	it("gives two questions of one conversation two ids (#3781)", async () => {
		const { current, transport } = await start();
		for (const id of ["r1", "r2"]) {
			await asking(current, id);
			await transport.call(serverId(current), ASK_TOOL, ASK);
			await current.closed(id);
		}
		const ids = ["r1", "r2"].map((id) => questionOf(current.posts(id)[0])?.id);
		expect(ids).toEqual(["ask_r1", "ask_r2"]);
	});

	it("takes one question a turn: a second call is refused and posts nothing", async () => {
		const { current, transport } = await start();
		await asking(current, "r1");
		const server = serverId(current);
		const [first, second] = await Promise.all([
			transport.call(server, ASK_TOOL, ASK),
			transport.call(server, ASK_TOOL, { question: "And another?" }),
		]);
		expect(first).toEqual(ASKED_ANSWER);
		expect(second).toEqual({
			text: JSON.stringify({ error: NOT_ASKED_SENTENCE }),
			isError: true,
		});
		await current.closed("r1");
		expect(current.posts("r1")).toHaveLength(1);
	});

	it("refuses arguments that are no question, sends nothing and leaves the turn going", async () => {
		const { current, transport } = await start();
		await asking(current, "r1");
		const answer = await transport.call(serverId(current), ASK_TOOL, { question: " " });
		expect(answer.isError).toBe(true);
		expect(answer.text).toContain(INSTRUCTIONS.malformed_payload);
		expect(current.agent.calls("session/cancel")).toHaveLength(0);
		expect(current.posts("r1")).toHaveLength(0);
	});

	it("asks nothing for a conversation with no running turn", async () => {
		const { current } = await start();
		expect(current.client.askPerson("none", questionFromArguments(ASK) as never)).toBe(false);
	});
});

describe("questionFromArguments", () => {
	it("reads the question, its choices and multi-select", () => {
		expect(questionFromArguments({ ...ASK, multiSelect: true })).toEqual({
			prompt: ASK.question,
			choices: ASK.choices,
			multiSelect: true,
		});
		expect(questionFromArguments({ question: " Why? ", choices: null, multiSelect: null })).toEqual(
			{
				prompt: "Why?",
				choices: [],
				multiSelect: false,
			},
		);
	});

	it.each([
		[{}],
		[{ question: 4 }],
		[{ question: "Why?", choices: "Lisbon" }],
		[{ question: "Why?", choices: ["Lisbon", 2] }],
		[{ question: "Why?", multiSelect: "yes" }],
	])("reads %j as no question", (args) => {
		expect(questionFromArguments(args)).toBeUndefined();
	});
});
