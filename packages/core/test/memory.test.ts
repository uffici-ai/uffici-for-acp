/** Recall per brief and the four memory tools (#3262 requirements 1 to 4), against a fake wire. */

import { afterEach, describe, expect, it } from "vitest";

import { INSTRUCTIONS } from "../src/call-instructions.ts";
import {
	clipQuery,
	DEGRADED_EMPTY,
	DEGRADED_NOTE,
	MAX_QUERY_CHARS,
	RECALL_FAILED_LEAD,
	RECALL_HEADING,
	recallPart,
	recallQuery,
	renderRecall,
	UNREADABLE,
} from "../src/memory/recall.ts";
import { MEMORY_TOOL_OPS, memoryPayload, registerMemoryTools } from "../src/memory/tools.ts";
import {
	NOT_AVAILABLE,
	type PluginToolContext,
	pluginToolHandler,
} from "../src/tools/plugin-tools.ts";
import type { CallAnswer } from "../src/wire/client.ts";

const FACT = {
	urn: "urn:uffici:fact:00000000-0000-4000-8000-000000000001",
	level: "conversation",
	distance: 0.1,
	text: "The invoice is due Friday.\nPaid by transfer.",
	at: "2026-12-09T10:00:00Z",
	source: { kind: "remembered" },
};

function member(text: string, type = "member") {
	return { kind: "message", text, author: { type, id: "m", label: "Ana" } };
}

class FakeWire {
	readonly sent: { op: string; payload: Record<string, unknown>; requestId?: string }[] = [];
	readonly lines: [string, Readonly<Record<string, unknown>>][] = [];
	readonly log = {
		info: (message: string, attrs: Readonly<Record<string, unknown>> = {}) =>
			this.lines.push([message, attrs]),
		warn: (message: string, attrs: Readonly<Record<string, unknown>> = {}) =>
			this.lines.push([message, attrs]),
	};
	constructor(
		readonly features: ReadonlySet<string>,
		private readonly answer: CallAnswer,
	) {}
	async call(
		op: string,
		payload: Readonly<Record<string, unknown>>,
		options: { requestId?: string } = {},
	): Promise<CallAnswer> {
		this.sent.push({
			op,
			payload: { ...payload },
			...(options.requestId === undefined ? {} : { requestId: options.requestId }),
		});
		return this.answer;
	}
}

const ok = (payload: Record<string, unknown>): CallAnswer => ({ ok: true, payload });
const failed: CallAnswer = {
	ok: false,
	error: { class: "upstream_failed", instruction: "MEMORY IS DOWN; tell the person." },
};

describe("the brief's recall", () => {
	it("recalls with the newest message a person wrote, and nothing for a brief nobody wrote in", () => {
		expect(
			recallQuery({
				delta: [member("first"), member("agent said", "agent"), member("  newest  ")],
			}),
		).toBe("newest");
		expect(recallQuery({ delta: [member("olá", "correspondent")] })).toBe("olá");
		expect(recallQuery({ delta: [member("x", "agent"), { kind: "system", text: "y" }] })).toBe("");
		expect(recallQuery({})).toBe("");
		expect(clipQuery(`${"a".repeat(MAX_QUERY_CHARS)}END`)).toHaveLength(MAX_QUERY_CHARS);
		expect(clipQuery(`${"a".repeat(MAX_QUERY_CHARS)}END`).endsWith("END")).toBe(true);
	});

	it("names a brain hit as the agent's own brain, never by an id (#4165)", async () => {
		const wire = new FakeWire(
			new Set(["memory"]),
			ok({ hits: [{ ...FACT, level: "brain" }], degraded: false }),
		);
		const part = await recallPart(wire, "r1", { delta: [member("the invoice?")] });
		expect(part).toEqual({
			kind: "recall",
			text: `${RECALL_HEADING}\n- [your brain] The invoice is due Friday. (${FACT.urn})\n  Paid by transfer.`,
		});
	});

	it("is a fenced `recall` part with each fact's level and URN, the later lines under it", async () => {
		const wire = new FakeWire(new Set(["memory"]), ok({ hits: [FACT], degraded: false }));
		const part = await recallPart(wire, "r1", { delta: [member("the invoice?")] });
		expect(part).toEqual({
			kind: "recall",
			text: `${RECALL_HEADING}\n- [conversation] The invoice is due Friday. (${FACT.urn})\n  Paid by transfer.`,
		});
		expect(wire.sent).toEqual([
			{
				op: "memory.recall",
				payload: { query: "the invoice?", deadlineMs: 5_000 },
				requestId: "r1",
			},
		]);
		// Logged: the count, never the query or a fact.
		expect(JSON.stringify(wire.lines)).not.toContain("invoice");
	});

	it("says the recall was the plugin's only to a companion that announced recallTrigger (#3509)", async () => {
		for (const announced of [true, false]) {
			const features = new Set(announced ? ["memory", "recallTrigger"] : ["memory"]);
			const wire = new FakeWire(features, ok({ hits: [], degraded: false }));
			await recallPart(wire, "r1", { delta: [member("the invoice?")] });
			expect(wire.sent[0]?.payload).toEqual({
				query: "the invoice?",
				deadlineMs: 5_000,
				...(announced ? { trigger: "prefetch" } : {}),
			});
		}
	});

	it("sends nothing to a companion without memory, and nothing for a brief with no person's message", async () => {
		const without = new FakeWire(new Set(), ok({ hits: [FACT], degraded: false }));
		expect(await recallPart(without, "r1", { delta: [member("q")] })).toBeUndefined();
		const withIt = new FakeWire(new Set(["memory"]), ok({ hits: [FACT], degraded: false }));
		expect(await recallPart(withIt, "r1", { delta: [] })).toBeUndefined();
		expect([...without.sent, ...withIt.sent]).toEqual([]);
	});

	it("names a failed recall with the wire's sentence, and the turn proceeds", async () => {
		const wire = new FakeWire(new Set(["memory"]), failed);
		expect(await recallPart(wire, "r1", { delta: [member("q")] })).toEqual({
			kind: "recall",
			text: `${RECALL_FAILED_LEAD} MEMORY IS DOWN; tell the person.`,
		});
		const silent = new FakeWire(new Set(["memory"]), {
			ok: false,
			error: { class: "timed_out", instruction: "" },
		});
		expect((await recallPart(silent, "r1", { delta: [member("q")] }))?.kind).toBe("recall");
		expect(JSON.stringify(await recallPart(silent, "r1", { delta: [member("q")] }))).toContain(
			INSTRUCTIONS.upstream_failed,
		);
	});

	it("says an unreadable answer, a degraded one, and nothing when nothing matched", async () => {
		const unreadable = new FakeWire(new Set(["memory"]), ok({ hits: "no" }));
		expect(await recallPart(unreadable, "r", { delta: [member("q")] })).toEqual({
			kind: "recall",
			text: UNREADABLE,
		});
		const empty = new FakeWire(new Set(["memory"]), ok({ hits: [], degraded: false }));
		expect(await recallPart(empty, "r", { delta: [member("q")] })).toBeUndefined();
		expect(renderRecall({ hits: [], degraded: false, missing: ["embeddings"] })?.text).toBe(
			DEGRADED_EMPTY,
		);
		expect(renderRecall({ hits: [FACT], degraded: true })?.text.endsWith(DEGRADED_NOTE)).toBe(true);
		expect(renderRecall(null)).toBeUndefined();
		expect(renderRecall({ hits: [null], degraded: false })).toBeUndefined();
		expect(renderRecall({ hits: [{ ...FACT, urn: 3 }], degraded: false })).toBeUndefined();
		expect(renderRecall({ hits: [{ ...FACT, text: "" }], degraded: false })?.hits).toBe(1);
	});
});

describe("the four memory tools", () => {
	let restore: (() => void) | undefined;
	afterEach(() => {
		restore?.();
		restore = undefined;
	});

	function context(features: string[], answer: CallAnswer) {
		const sent: { op: string; payload: Record<string, unknown>; deadline: number }[] = [];
		const value: PluginToolContext = {
			conversationId: "c",
			requestId: "r1",
			features: new Set(features),
			call: async (op, payload, deadline) => {
				sent.push({ op, payload: { ...payload }, deadline });
				return answer;
			},
		};
		return { value, sent };
	}

	it("each forwards to its op with only the wire's fields", async () => {
		restore = registerMemoryTools();
		const { value, sent } = context(["memory"], ok({ urn: "u" }));
		const answers = await Promise.all([
			pluginToolHandler("uffici_recall")?.({ query: " q ", limit: 3, extra: 1 }, value),
			pluginToolHandler("uffici_remember")?.({ text: " A fact. " }, value),
			pluginToolHandler("uffici_forget")?.({ urn: "u1", replacementUrn: "u2" }, value),
			pluginToolHandler("uffici_unfold")?.({ urn: "u1", depth: 2 }, value),
		]);
		expect(answers.every((answer) => answer?.isError === false)).toBe(true);
		expect(answers[1]?.text).toBe(JSON.stringify({ urn: "u" }));
		expect(sent).toEqual([
			{
				op: "memory.recall",
				payload: { query: "q", limit: 3, deadlineMs: 10_000 },
				deadline: 12_000,
			},
			{ op: "memory.remember", payload: { text: "A fact." }, deadline: 15_000 },
			{ op: "memory.forget", payload: { urn: "u1", replacementUrn: "u2" }, deadline: 15_000 },
			{ op: "memory.unfold", payload: { urn: "u1", depth: 2 }, deadline: 15_000 },
		]);
	});

	it("answers the copied not-available sentence and sends nothing to a companion without memory", async () => {
		restore = registerMemoryTools();
		const { value, sent } = context(["tools", "files"], ok({}));
		for (const name of Object.keys(MEMORY_TOOL_OPS)) {
			expect(await pluginToolHandler(name)?.({ query: "q", text: "t", urn: "u" }, value)).toEqual(
				NOT_AVAILABLE,
			);
		}
		expect(sent).toEqual([]);
	});

	it("refuses a call missing its argument, and relays the companion's refusal verbatim", async () => {
		restore = registerMemoryTools();
		const { value } = context(["memory"], failed);
		expect((await pluginToolHandler("uffici_remember")?.({ text: " " }, value))?.text).toContain(
			"malformed_payload",
		);
		const refused = await pluginToolHandler("uffici_forget")?.({ urn: "u" }, value);
		expect(refused).toEqual({
			text: JSON.stringify({
				error: "MEMORY IS DOWN; tell the person.",
				errorClass: "upstream_failed",
			}),
			isError: true,
		});
		expect(memoryPayload("uffici_recall", {})).toBeUndefined();
		expect(memoryPayload("uffici_unfold", { urn: "" })).toBeUndefined();
	});

	it("restores the not-available handlers when unregistered", async () => {
		registerMemoryTools()();
		const { value, sent } = context(["memory"], ok({}));
		expect(await pluginToolHandler("uffici_remember")?.({ text: "t" }, value)).toEqual(
			NOT_AVAILABLE,
		);
		expect(sent).toEqual([]);
	});
});
