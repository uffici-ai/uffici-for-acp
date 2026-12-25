/**
 * A harness's question becomes the person's card (#3262 requirements 10 to 16): the
 * scripted agent asks through a form elicitation; the turn ends `session/cancel` first,
 * then the elicitation answered `cancel`; ONE post carries the text, the question and the
 * card; the answer comes back as a member's message on the same session.
 */

import { afterEach, describe, expect, it } from "vitest";

import type { MappedQuestion } from "../src/harness-package.ts";
import {
	CHOICES_LEFT_OUT_LINE,
	questionHandlerFor,
	questionPost,
	withoutRestatedQuestion,
} from "../src/questions.ts";
import { AcpRig, type AcpRigOptions, type Message, until } from "./support/acp-rig.ts";
import { ALL_FEATURES } from "./support/client-rig.ts";

let rig: AcpRig | undefined;
afterEach(async () => {
	await rig?.stop();
	rig = undefined;
});

const chunk = (text: string, messageId?: string) => ({
	update: {
		sessionUpdate: "agent_message_chunk",
		content: { type: "text", text },
		...(messageId === undefined ? {} : { messageId }),
	},
});

const form = (message = "MARK-form") => ({
	request: {
		method: "elicitation/create",
		params: { sessionId: "$SID", mode: "form", message, requestedSchema: { type: "object" } },
	},
});

const QUESTION: MappedQuestion = {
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

	it("ends the turn cancel-first, answers the form cancel, posts the text then the card, and the answer wakes the same session", async () => {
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
		// #3538: the text written first is its own post; the card's post is the question alone.
		const posts = current.posts("r1");
		expect(posts).toHaveLength(2);
		expect(posts[0]?.text).toBe("Let me look.");
		expect(posts[0]).not.toHaveProperty("question");
		expect(posts[1]).toMatchObject({
			text: "Which office should I check?",
			question: { id: "ask_r1", choices: ["Lisbon", "Porto"], multiSelect: false },
		});

		// The person's answer is a member's message: a new turn on the same session.
		await current.agent.behave("session/prompt", { steps: [chunk("Lisbon it is.")] }, true);
		await current.brief("r2", { conversationId: "c" });
		expect(await current.closed("r2")).toMatchObject({ outcome: "answered" });
		expect(current.agent.calls("session/new")).toHaveLength(1);
		expect(current.agent.promptSession(1)).toBe(current.agent.promptSession(0));
		expect(current.posts("r2")[0]?.text).toBe("Lisbon it is.");
	});

	it("keeps two agent messages apart and shows the question once (#3538)", async () => {
		rig = await start(QUESTION);
		await rig.agent.behave("session/prompt", {
			steps: [
				chunk("The amounts add up ", "m1"),
				chunk("to **42**.", "m1"),
				chunk(`${QUESTION.prompt}\n- Lisbon\n- Porto`, "m2"),
				form(),
				{ waitCancel: {} },
			],
		});
		await rig.brief("r1");
		await rig.closed("r1");
		const posts = rig.posts("r1");
		expect(posts.map((post) => post.text)).toEqual([
			"The amounts add up to **42**.",
			QUESTION.prompt,
		]);
		expect(posts[1]).toMatchObject({ question: { choices: ["Lisbon", "Porto"] } });
	});

	it("separates a turn's messages by a paragraph when no question follows (#3538)", async () => {
		rig = await start(QUESTION);
		await rig.agent.behave("session/prompt", {
			steps: [chunk("First.", "m1"), chunk("Second.", "m2"), chunk(" More.", "m2")],
		});
		await rig.brief("r1");
		await rig.closed("r1");
		expect(rig.posts("r1")[0]?.text).toBe("First.\n\nSecond. More.");
	});

	it("posts each chunk of a message the harness resent after a retried stream once (#3388)", async () => {
		const retry = {
			update: { sessionUpdate: "session_info_update", _meta: { retried: true } },
		};
		rig = await start(undefined, {
			pkg: {
				restartsMessage: (update) =>
					(update as { _meta?: { retried?: boolean } })._meta?.retried === true,
			},
		});
		await rig.agent.behave("session/prompt", {
			steps: [
				chunk("First.", "m1"),
				chunk("The amounts ", "m2"),
				chunk("add", "m2"),
				retry,
				chunk("The amounts ", "m2"),
				chunk("add up.", "m2"),
				chunk(" Done.", "m2"),
				chunk("Last.", "m3"),
			],
		});
		await rig.brief("r1");
		expect(await rig.closed("r1")).toMatchObject({ outcome: "answered" });
		expect(rig.posts("r1")[0]?.text).toBe("First.\n\nThe amounts add up. Done.\n\nLast.");
	});

	it("keeps a message's chunks after a retry that resends another message, and with no member to ask", async () => {
		const retry = {
			update: { sessionUpdate: "session_info_update", _meta: { retried: true } },
		};
		rig = await start(undefined, {
			pkg: {
				restartsMessage: (update) =>
					(update as { _meta?: { retried?: boolean } })._meta?.retried === true,
			},
		});
		await rig.agent.behave("session/prompt", {
			steps: [chunk("Kept.", "m1"), retry, chunk("New.", "m2"), chunk(" Again.", "m2")],
		});
		await rig.brief("r1");
		await rig.closed("r1");
		expect(rig.posts("r1")[0]?.text).toBe("Kept.\n\nNew. Again.");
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
		expect(post?.question).toEqual({ id: "ask_r1", choices: many.slice(0, 10), multiSelect: true });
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
		const { answer, post } = questionPost(
			{ prompt: "Q?", choices: [long, " ", "ok"], multiSelect: false },
			"",
			true,
			"a b/c",
		);
		expect(answer).toBeUndefined();
		expect(post.text).toBe(`Q?\n\n${CHOICES_LEFT_OUT_LINE}`);
		expect(post.question).toEqual({
			id: "ask_a_b_c",
			choices: ["x".repeat(200), "ok"],
			multiSelect: false,
		});
		const { id } = questionPost(QUESTION, "", true, "r".repeat(300)).post.question ?? {};
		expect(id).toHaveLength(200);
	});

	it("says choices were left out in the plain-text form too", () => {
		const { post } = questionPost(
			{ ...QUESTION, choices: Array.from({ length: 11 }, (_, index) => `c${index}`) },
			"Before.",
			false,
			"r1",
		);
		expect(post.text.startsWith("Before.\n\nWhich office should I check?\n\n- c0")).toBe(true);
		expect(post.text).toContain("- c9");
		expect(post.text).not.toContain("- c10");
		expect(post.text).toContain(CHOICES_LEFT_OUT_LINE);
	});

	it("keeps the text written before a question OUT of the card's post (#3538)", () => {
		const { answer, post } = questionPost(
			QUESTION,
			"The secret word is **FILE-KIWI**.",
			true,
			"r1",
		);
		expect(answer).toBe("The secret word is **FILE-KIWI**.");
		expect(post.text).toBe(QUESTION.prompt);
		expect(post.question?.choices).toEqual(QUESTION.choices);
	});

	it("drops the question the agent wrote out before asking it, with its list (#3538)", () => {
		const written = `The amounts add up to 42.\n\n${QUESTION.prompt}\n- one\n- two`;
		expect(questionPost(QUESTION, written, true, "r1").answer).toBe("The amounts add up to 42.");
		expect(questionPost(QUESTION, `${QUESTION.prompt}\n- one`, true, "r1").answer).toBeUndefined();
	});

	it("keeps the prose written after the restated question's list (#3539 review)", () => {
		const written = `Done.\n\n${QUESTION.prompt}\n1. one\n2) two\n* three\n\nI'll wait for your pick.`;
		expect(withoutRestatedQuestion(written, QUESTION.prompt)).toBe(
			"Done.\n\nI'll wait for your pick.",
		);
		expect(withoutRestatedQuestion(`${QUESTION.prompt}\nAfter.`, QUESTION.prompt)).toBe("After.");
	});

	it("keeps a prompt quoted inside a line, which is not a restatement (#3538)", () => {
		const written = `You asked "${QUESTION.prompt}" earlier.`;
		expect(withoutRestatedQuestion(written, QUESTION.prompt)).toBe(written);
		expect(withoutRestatedQuestion("text", "  ")).toBe("text");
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
