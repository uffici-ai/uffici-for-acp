/**
 * A harness's question becomes the person's card (#3262 requirements 10 to 16): the
 * scripted agent asks through a form elicitation; the turn ends `session/cancel` first,
 * then the elicitation answered `cancel`; ONE post carries the text, the question and the
 * card; the answer comes back as a member's message on the same session.
 */

import { afterEach, describe, expect, it } from "vitest";

import type { MappedQuestion } from "../src/harness-package.ts";
import { CHOICES_LEFT_OUT_LINE, questionHandlerFor, questionPost } from "../src/questions.ts";
import { AcpRig, type AcpRigOptions, type Message, until } from "./support/acp-rig.ts";
import { ALL_FEATURES } from "./support/client-rig.ts";

let rig: AcpRig | undefined;
afterEach(async () => {
	await rig?.stop();
	rig = undefined;
});

const chunk = (text: string) => ({
	update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
});

const form = (message = "MARK-form") => ({
	request: {
		method: "elicitation/create",
		params: { sessionId: "$SID", mode: "form", message, requestedSchema: { type: "object" } },
	},
});

const QUESTION: MappedQuestion = {
	id: "pick_city",
	prompt: "Which office should I check?",
	choices: ["Lisbon", "Porto"],
	multiSelect: false,
};

/** A rig whose package maps every form to `question`, or to nothing. */
function start(question: MappedQuestion | undefined, options: AcpRigOptions = {}): Promise<AcpRig> {
	const handler = questionHandlerFor({ mapQuestion: () => question });
	return AcpRig.start({ ...options, client: { questionHandler: handler, ...options.client } });
}

function elicitationAnswers(current: AcpRig): Message[] {
	return current.agent.answers().filter((answer) => {
		const result = answer.result as { action?: unknown } | undefined;
		return result?.action !== undefined;
	});
}

describe("the question card", () => {
	it("advertises the form elicitation, never the URL one, once the core registers its handler", async () => {
		rig = await start(QUESTION);
		const initialize = rig.agent.calls("initialize")[0]?.params as Record<string, unknown>;
		expect(initialize.clientCapabilities).toEqual({ elicitation: { form: {} } });
	});

	it("ends the turn cancel-first, answers the form cancel, posts once with the card, and the answer wakes the same session", async () => {
		rig = await start(QUESTION);
		const current = rig;
		await current.agent.behave(
			"session/prompt",
			{ steps: [chunk("Let me look."), form(), { waitCancel: {} }] },
			true,
		);
		await current.brief("r1", { conversationId: "c" });
		expect(await current.closed("r1")).toMatchObject({ outcome: "answered" });
		// session/cancel reached the agent before the form's answer.
		const cancelAt = current.agent.received.findIndex(
			(record) => record.message.method === "session/cancel",
		);
		const answerAt = current.agent.received.findIndex(
			(record) => (record.message.result as { action?: unknown } | undefined)?.action !== undefined,
		);
		expect(cancelAt).toBeGreaterThanOrEqual(0);
		expect(cancelAt).toBeLessThan(answerAt);
		expect(elicitationAnswers(current).map((answer) => answer.result)).toEqual([
			{ action: "cancel" },
		]);
		const posts = current.posts("r1");
		expect(posts).toHaveLength(1);
		expect(posts[0]).toMatchObject({
			text: "Let me look.\n\nWhich office should I check?",
			question: { id: "pick_city", choices: ["Lisbon", "Porto"], multiSelect: false },
		});

		// The person's answer is a member's message: a new turn on the same session.
		await current.agent.behave("session/prompt", { steps: [chunk("Lisbon it is.")] }, true);
		await current.brief("r2", { conversationId: "c" });
		expect(await current.closed("r2")).toMatchObject({ outcome: "answered" });
		expect(current.agent.calls("session/new")).toHaveLength(1);
		expect(current.agent.promptSession(1)).toBe(current.agent.promptSession(0));
		expect(current.posts("r2")[0]?.text).toBe("Lisbon it is.");
	});

	it("never declines a question or answers it with content", async () => {
		rig = await start(QUESTION);
		await rig.agent.behave("session/prompt", { steps: [form(), { waitCancel: {} }] });
		await rig.brief("r1");
		await rig.closed("r1");
		for (const answer of elicitationAnswers(rig)) {
			expect(answer.result).toEqual({ action: "cancel" });
		}
		expect(elicitationAnswers(rig)).toHaveLength(1);
	});

	it("answers a form the package does not map `cancel`, counts it, and lets the turn go on", async () => {
		rig = await start(undefined);
		await rig.agent.behave("session/prompt", { steps: [form(), chunk("went on")] });
		await rig.brief("r1");
		expect(await rig.closed("r1")).toMatchObject({ outcome: "answered" });
		expect(elicitationAnswers(rig).map((answer) => answer.result)).toEqual([{ action: "cancel" }]);
		expect(rig.agent.calls("session/cancel")).toHaveLength(0);
		expect(rig.posts("r1")[0]?.text).toBe("went on");
		expect(rig.posts("r1")[0]).not.toHaveProperty("question");
		expect(rig.closedLine("r1")).toMatchObject({ "elicitations.unmapped": 1 });
	});

	it("puts a form's other questions as lines of the same post, and keeps the first ten choices, saying so", async () => {
		const many = Array.from({ length: 12 }, (_, index) => `choice ${index + 1}`);
		rig = await start({
			id: "q",
			prompt: "First?",
			choices: many,
			multiSelect: true,
			otherPrompts: ["Second?", "Third?"],
		});
		await rig.agent.behave("session/prompt", { steps: [form(), { waitCancel: {} }] });
		await rig.brief("r1");
		await rig.closed("r1");
		const [post] = rig.posts("r1");
		expect(post?.text).toBe(`First?\n\nSecond?\nThird?\n\n${CHOICES_LEFT_OUT_LINE}`);
		expect(post?.question).toEqual({ id: "q", choices: many.slice(0, 10), multiSelect: true });
	});

	it("posts the question as text with its choices to a companion without `question`, and still ends the turn", async () => {
		rig = await start(QUESTION, { features: ALL_FEATURES.filter((name) => name !== "question") });
		await rig.agent.behave("session/prompt", { steps: [form(), { waitCancel: {} }] });
		await rig.brief("r1");
		expect(await rig.closed("r1")).toMatchObject({ outcome: "answered" });
		const [post] = rig.posts("r1");
		expect(post?.text).toBe("Which office should I check?\n\n- Lisbon\n- Porto");
		expect(post).not.toHaveProperty("question");
		await until(() => rig?.agent.calls("session/cancel").length === 1);
	});

	it("answers a URL elicitation `cancel` and leaves the turn going", async () => {
		rig = await start(QUESTION);
		await rig.agent.behave("session/prompt", {
			steps: [
				{
					request: {
						method: "elicitation/create",
						params: { sessionId: "$SID", mode: "url", url: "https://example.com" },
					},
				},
				chunk("done"),
			],
		});
		await rig.brief("r1");
		await rig.closed("r1");
		expect(elicitationAnswers(rig).map((answer) => answer.result)).toEqual([{ action: "cancel" }]);
		expect(rig.posts("r1")[0]?.text).toBe("done");
	});
});

describe("questionPost and the handler", () => {
	it("clips a choice past 200 characters, drops empty ones, and makes the id the wire's", () => {
		const long = "x".repeat(205);
		const post = questionPost(
			{ id: "a b/c", prompt: "Q?", choices: [long, " ", "ok"], multiSelect: false },
			"",
			true,
		);
		expect(post.text).toBe(`Q?\n\n${CHOICES_LEFT_OUT_LINE}`);
		expect(post.question).toEqual({
			id: "a_b_c",
			choices: ["x".repeat(200), "ok"],
			multiSelect: false,
		});
		expect(questionPost({ ...QUESTION, id: "" }, "", true).question?.id).toBe("question");
	});

	it("says choices were left out in the plain-text form too", () => {
		const post = questionPost(
			{ ...QUESTION, choices: Array.from({ length: 11 }, (_, index) => `c${index}`) },
			"Before.",
			false,
		);
		expect(post.text.startsWith("Before.\n\nWhich office should I check?\n\n- c0")).toBe(true);
		expect(post.text).toContain("- c9");
		expect(post.text).not.toContain("- c10");
		expect(post.text).toContain(CHOICES_LEFT_OUT_LINE);
	});

	it("reads a throwing or empty mapping as no question", () => {
		expect(
			questionHandlerFor({
				mapQuestion: () => {
					throw new Error("boom");
				},
			})({}),
		).toBeUndefined();
		expect(
			questionHandlerFor({ mapQuestion: () => ({ ...QUESTION, prompt: " " }) })({}),
		).toBeUndefined();
		expect(questionHandlerFor({ mapQuestion: () => QUESTION })({})).toBe(QUESTION);
	});
});
