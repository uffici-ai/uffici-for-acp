/**
 * Memory and files through a whole turn (#3262): the scripted ACP agent, the companion
 * stand-in, the TurnRunner. A fact remembered on one turn is in the next turn's `recall`
 * part and never on the system side; a prefetched file is listed without a download; a
 * file attached rides the turn's one post; an upload outside the folder is refused by the
 * companion and relayed.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { registerFileTools } from "../src/files/tools.ts";
import { registerMemoryTools } from "../src/memory/tools.ts";
import { questionHandlerFor } from "../src/questions.ts";
import { type PluginToolContext, pluginToolHandler } from "../src/tools/plugin-tools.ts";
import { AcpRig, type AcpRigOptions, type Message, until } from "./support/acp-rig.ts";
import { ALL_FEATURES } from "./support/client-rig.ts";

let rig: AcpRig | undefined;
let folder = "";
const restores: (() => void)[] = [];

beforeEach(() => {
	folder = mkdtempSync(join(tmpdir(), "conv-"));
});
afterEach(async () => {
	await rig?.stop();
	rig = undefined;
	for (const restore of restores.splice(0)) restore();
	rmSync(folder, { recursive: true, force: true });
});

const FACT = "[fact-canary] The Lisbon invoice is due Friday.";
const OUTSIDE =
	"That file is outside this conversation's folder; tell the person it could not be done.";

const chunk = (text: string) => ({
	update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
});

/** A companion that keeps what was remembered and recalls it, and refuses an upload leaving the folder. */
function start(options: AcpRigOptions = {}, remembered: readonly string[] = []): Promise<AcpRig> {
	const facts: string[] = [...remembered];
	let uploads = 0;
	return AcpRig.start({
		folderFor: () => folder,
		pkg: { reservedFolderNames: [".codex", ".git"] },
		payloadFor: (op, payload) => {
			const body = payload as Record<string, unknown>;
			if (op === "memory.remember") {
				facts.push(String(body.text));
				return { urn: "urn:uffici:fact:00000000-0000-4000-8000-000000000001" };
			}
			if (op === "memory.recall") {
				return {
					hits: facts.map((text, index) => ({
						urn: `urn:uffici:fact:00000000-0000-4000-8000-00000000000${index + 1}`,
						level: "conversation",
						distance: 0.1,
						text,
						at: "2026-12-09T10:00:00Z",
						source: { kind: "remembered" },
					})),
					degraded: false,
				};
			}
			if (op === "files.upload") {
				uploads += 1;
				return { ref: `ref-${uploads}`, id: `att-${uploads}`, name: "out.csv", size: 4 };
			}
			return undefined;
		},
		errorFor: (op, payload) =>
			op === "files.upload" &&
			String((payload as { localPath?: unknown }).localPath).startsWith("../")
				? { class: "not_permitted", instruction: OUTSIDE }
				: undefined,
		...options,
	});
}

/** A tool call on the request open now, as the tool server makes it. */
function toolContext(current: AcpRig, requestId: string): PluginToolContext {
	const wire = current.wire.client;
	return {
		conversationId: "c",
		requestId,
		features: wire.features,
		call: (op, payload, deadlineMs) =>
			wire.call(op, { ...payload, requestId }, { requestId, deadlineMs }),
	};
}

/** The text blocks of the `index`th prompt. */
function promptText(current: AcpRig, index: number): string {
	const params = current.agent.calls("session/prompt")[index]?.params as {
		prompt: { text: string }[];
	};
	return params.prompt.map((block) => block.text).join("\n");
}

function systemPrompts(current: AcpRig): string {
	return JSON.stringify(
		current.agent.calls("session/new").map((call) => (call.params as Message).systemPrompt),
	);
}

function calls(current: AcpRig, op: string): Message[] {
	return current.wire.standIn.framesOf("call").filter((frame) => frame.op === op);
}

describe("memory through a turn", () => {
	it("puts a fact remembered on one turn in the next turn's recall part, never on the system side", async () => {
		restores.push(registerMemoryTools());
		rig = await start();
		const current = rig;
		await current.agent.behave(
			"session/prompt",
			{ steps: [{ waitGo: true }, chunk("noted")] },
			true,
		);
		await current.brief("r1", { conversationId: "c" });
		await until(() => current.agent.calls("session/prompt").length === 1);
		const remembered = await pluginToolHandler("uffici_remember")?.(
			{ text: FACT },
			toolContext(current, "r1"),
		);
		expect(remembered?.isError).toBe(false);
		current.agent.go();
		await current.closed("r1");
		expect(promptText(current, 0)).not.toContain("fact-canary");

		await current.agent.behave("session/prompt", { steps: [chunk("It is due Friday.")] }, true);
		await current.brief("r2", { conversationId: "c" });
		await current.closed("r2");
		const second = promptText(current, 1);
		expect(second).toMatch(/uffici-part:recall:[0-9a-f]+\nThis organization's Uffici memory/);
		expect(second).toContain(FACT);
		expect(systemPrompts(current)).not.toContain("fact-canary");
		expect(current.agent.calls("session/new")).toHaveLength(1);
		const recall = calls(current, "memory.recall").map((frame) => frame.payload as Message);
		expect(recall.at(-1)).toMatchObject({
			requestId: "r2",
			query: "Can you check the Lisbon invoice?",
		});
	});

	it("puts what memory holds in a fresh session's first prompt, and never in the instructions it opens with", async () => {
		rig = await start({}, [FACT]);
		await rig.agent.behave("session/prompt", { steps: [chunk("ok")] });
		await rig.brief("r1");
		await rig.closed("r1");
		expect(promptText(rig, 0)).toContain(FACT);
		expect(rig.agent.calls("session/new")).toHaveLength(1);
		expect(systemPrompts(rig)).not.toContain("fact-canary");
	});

	it("sends no recall and prompts no recall part to a companion without memory", async () => {
		rig = await start({ features: ALL_FEATURES.filter((name) => name !== "memory") });
		await rig.agent.behave("session/prompt", { steps: [chunk("ok")] });
		await rig.brief("r1");
		await rig.closed("r1");
		expect(calls(rig, "memory.recall")).toEqual([]);
		expect(promptText(rig, 0)).not.toContain("uffici-part:recall");
	});
});

describe("files through a turn", () => {
	it("lists a prefetched PDF with no download sent, and names the one the companion could not fetch", async () => {
		writeFileSync(join(folder, "att1-invoice.pdf"), "%PDF-1.7 twelve");
		rig = await start();
		await rig.agent.behave("session/prompt", { steps: [chunk("read it")] });
		await rig.brief("r1", {
			extra: {
				delta: [
					{
						id: "e1",
						cursor: "c1",
						at: "2026-12-09T10:00:00Z",
						author: { type: "member", id: "m", label: "Ana", self: false },
						kind: "message",
						text: "Here is the invoice.",
						attachments: [
							{ id: "att1", name: "invoice.pdf", ref: "r1", localPath: "att1-invoice.pdf" },
							{ id: "att2", name: "big.zip", ref: "r2", prefetchError: { class: "over_budget" } },
						],
					},
				],
			},
		});
		await rig.closed("r1");
		const text = promptText(rig, 0);
		expect(text).toContain("- att1-invoice.pdf (invoice.pdf, 15)");
		expect(text).toContain("- attachmentId att2 (big.zip)");
		expect(calls(rig, "files.download")).toEqual([]);
		expect(systemPrompts(rig)).not.toContain("att1-invoice.pdf");
	});

	it("attaches a file to the turn's one post, and relays the companion's refusal of a path outside the folder", async () => {
		restores.push(registerFileTools({ reservedFolderNames: [".codex"] } as never));
		rig = await start();
		const current = rig;
		await current.agent.behave("session/prompt", {
			steps: [{ waitGo: true }, chunk("Here it is.")],
		});
		await current.brief("r1");
		await until(() => current.agent.calls("session/prompt").length === 1);
		const context = toolContext(current, "r1");
		expect(
			(await pluginToolHandler("uffici_attach")?.({ path: "out.csv" }, context))?.isError,
		).toBe(false);
		const outside = await pluginToolHandler("uffici_upload")?.(
			{ path: "../other/secret.txt", to: "/x.txt" },
			context,
		);
		expect(outside).toEqual({
			text: JSON.stringify({ error: OUTSIDE, errorClass: "not_permitted" }),
			isError: true,
		});
		current.agent.go();
		await current.closed("r1");
		const posts = current.posts("r1");
		expect(posts).toHaveLength(1);
		expect(posts[0]).toMatchObject({
			text: "Here it is.",
			attachments: [{ id: "att-1", name: "out.csv", ref: "ref-1" }],
		});
	});

	it("posts the files alone with their names when the turn wrote no text", async () => {
		restores.push(registerFileTools({ reservedFolderNames: [".codex"] } as never));
		rig = await start();
		const current = rig;
		await current.agent.behave("session/prompt", { steps: [{ waitGo: true }] });
		await current.brief("r1");
		await until(() => current.agent.calls("session/prompt").length === 1);
		await pluginToolHandler("uffici_attach")?.({ path: "out.csv" }, toolContext(current, "r1"));
		current.agent.go();
		expect(await current.closed("r1")).toMatchObject({ outcome: "answered" });
		expect(current.posts("r1")[0]).toMatchObject({ text: "Attached: out.csv" });
	});

	// #3539 review: a question asked with a file attached carries the file on its own
	// post — never an "Attached:" stub beside it — with the card and without.
	for (const withCard of [true, false]) {
		it(`puts a turn's files on the question's post when nothing was written before it (card ${withCard ? "on" : "off"})`, async () => {
			restores.push(registerFileTools({ reservedFolderNames: [".codex"] } as never));
			rig = await start({
				...(withCard ? {} : { features: ALL_FEATURES.filter((name) => name !== "question") }),
				client: {
					questionHandler: questionHandlerFor({
						mapQuestion: () => ({
							id: "q",
							prompt: "Which one?",
							choices: ["A", "B"],
							multiSelect: false,
						}),
					}),
				},
			});
			const current = rig;
			await current.agent.behave("session/prompt", {
				steps: [
					{ waitGo: true },
					{
						request: {
							method: "elicitation/create",
							params: {
								sessionId: "$SID",
								mode: "form",
								message: "m",
								requestedSchema: { type: "object" },
							},
						},
					},
					{ waitCancel: {} },
				],
			});
			await current.brief("r1");
			await until(() => current.agent.calls("session/prompt").length === 1);
			await pluginToolHandler("uffici_attach")?.({ path: "out.csv" }, toolContext(current, "r1"));
			current.agent.go();
			await current.closed("r1");
			const posts = current.posts("r1");
			expect(posts).toHaveLength(1);
			expect(posts[0]).toMatchObject({ attachments: [{ name: "out.csv" }] });
			expect(posts[0]?.text).not.toContain("Attached:");
			expect(posts[0]?.text).toContain("Which one?");
		});
	}
});
