/**
 * #3259's acceptance, with the scripted ACP agent: what reaches `systemPrompt` on every
 * session open and what reaches each prompt, framed.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { AI_IDENTITY_LINES } from "../src/ai-identity.ts";
import { OUTCOMES } from "../src/outcomes.ts";
import { FENCE_CLOSE_PREFIX, FENCE_OPEN_PREFIX } from "../src/prompt/fence.ts";
import {
	CHANNEL_SEND_UNREADABLE_INSTRUCTION,
	PLATFORM_HINT,
	SYSTEM_BLOCK_OPEN,
} from "../src/prompt/system.ts";
import { SESSION_MAP_FILE } from "../src/sessions/store.ts";
import { AcpRig, type AcpRigOptions, type Message, until } from "./support/acp-rig.ts";
import { golden } from "./support/companion-stand-in.ts";

let rigs: AcpRig[] = [];
afterEach(async () => {
	for (const current of rigs) await current.stop();
	rigs = [];
});

async function start(options: AcpRigOptions = {}): Promise<AcpRig> {
	const current = await AcpRig.start(options);
	rigs.push(current);
	return current;
}

/** Answers `session/resume` not at all: the scripted agent can only load. */
const LOAD_ONLY: AcpRigOptions["agentSetup"] = (agent) =>
	agent.behave("initialize", {
		result: {
			protocolVersion: 1,
			agentCapabilities: {
				loadSession: true,
				sessionCapabilities: { close: {}, systemPrompt: {} },
			},
		},
	});

const IDENTITY = AI_IDENTITY_LINES.join("\n");
const CONTEXT = (golden("brief-with-context") as { context: unknown }).context;
const SEND = (golden("brief-channel-send") as { channelSend: Message }).channelSend;
const PERSON = (golden("brief-person-requested") as { personRequested: Message }).personRequested;

function systemPrompt(call: Message | undefined): string {
	const params = (call?.params ?? {}) as { systemPrompt?: { mode?: string; content?: Message[] } };
	expect(params.systemPrompt?.mode).toBe("append");
	return String(params.systemPrompt?.content?.[0]?.text ?? "");
}

/** Every open the agent received, in order, whichever its method. */
function opens(current: AcpRig): Message[] {
	return current.agent.received
		.map((record) => record.message)
		.filter((message) =>
			["session/new", "session/resume", "session/load"].includes(String(message.method)),
		);
}

function prompt(current: AcpRig, index: number): { type: string; text: string }[] {
	const params = current.agent.calls("session/prompt")[index]?.params as
		| { prompt?: { type: string; text: string }[] }
		| undefined;
	return params?.prompt ?? [];
}

/** The parts of a prompt as `[label, body]`, read back from their fences. */
function parts(blocks: readonly { type: string; text: string }[]): [string, string][] {
	return blocks.map((block) => {
		const lines = block.text.split("\n");
		const open = new RegExp(`^${FENCE_OPEN_PREFIX}([a-z_]+):([0-9a-f]{32})$`).exec(lines[0] ?? "");
		expect(open, block.text).not.toBeNull();
		const [, label, delimiter] = open as RegExpExecArray;
		expect(lines.at(-1)).toBe(`${FENCE_CLOSE_PREFIX}${label}:${delimiter}`);
		return [label as string, lines.slice(1, -1).join("\n")];
	});
}

function labels(current: AcpRig, index: number): string[] {
	return parts(prompt(current, index)).map(([label]) => label);
}

function bodiesOf(current: AcpRig, index: number, label: string): string[] {
	return parts(prompt(current, index))
		.filter(([name]) => name === label)
		.map(([, text]) => text);
}

async function idleClose(current: AcpRig, closes: number): Promise<void> {
	current.wire.clock.advance(31 * 60_000);
	await until(() => current.agent.calls("session/close").length === closes);
}

const entry = (over: Message): Message => ({
	id: "e9",
	cursor: "c0009",
	at: "2026-09-17T14:03:00Z",
	author: { type: "member", id: "member_2", label: "Ana Marques", self: false },
	kind: "message",
	text: "hello",
	...over,
});

describe("what reaches systemPrompt", () => {
	it("carries the identity lines, then the hints, then the context, on new and on resume; the opener and the message reach the prompt", async () => {
		const current = await start({ pkg: { limitsHint: "LIMITS-MARKER cannot browse." } });
		current.openers.set("r1", (golden("opener") as { entries: unknown[] }).entries);
		await current.brief("r1", { conversationId: "c1", extra: { context: CONTEXT } });
		await current.closed("r1");
		await idleClose(current, 1);
		await current.brief("r2", { conversationId: "c1", extra: { context: CONTEXT } });
		await current.closed("r2");
		const methods = opens(current).map((call) => call.method);
		expect(methods).toEqual(["session/new", "session/resume"]);
		for (const call of opens(current)) {
			const text = systemPrompt(call);
			expect(text.startsWith(`${IDENTITY}\n\n${PLATFORM_HINT}\n\nLIMITS-MARKER`)).toBe(true);
			expect(text.indexOf("LIMITS-MARKER")).toBeLessThan(text.indexOf(SYSTEM_BLOCK_OPEN));
			expect(text).toContain("Acme's printers are under contract.");
		}
		expect(labels(current, 0)).toEqual(["opener", "reason", "member"]);
		expect(bodiesOf(current, 0, "opener")[0]).toContain(
			"Smith (@smith) (agent): I will take a look.",
		);
		expect(bodiesOf(current, 0, "member")[0]).toBe(
			"Ana Marques:\nCan you check the Lisbon invoice?",
		);
		expect(labels(current, 1)).toEqual(["reason", "member"]);
	});

	it("carries them on load, and leaves no blank line for an empty limits hint", async () => {
		const current = await start({ agentSetup: LOAD_ONLY });
		await current.brief("r1", { conversationId: "c1", extra: { context: CONTEXT } });
		await current.closed("r1");
		await idleClose(current, 1);
		await current.brief("r2", { conversationId: "c1", extra: { context: CONTEXT } });
		await current.closed("r2");
		expect(opens(current).map((call) => call.method)).toEqual(["session/new", "session/load"]);
		for (const call of opens(current)) {
			const text = systemPrompt(call);
			expect(text.startsWith(`${IDENTITY}\n\n${PLATFORM_HINT}\n\n${SYSTEM_BLOCK_OPEN}`)).toBe(true);
			expect(text).not.toContain("\n\n\n");
		}
	});

	it("reads the limits hint afresh: a session opened after a second adapter start carries the new marker only", async () => {
		const current = await start({ pkg: { limitsHint: "OLD-MARKER" } });
		await current.brief("r1", { conversationId: "c1" });
		await current.closed("r1");
		(current.pkg as { limitsHint: string }).limitsHint = "NEW-MARKER";
		await current.client.restartAdapter({ boundMs: 300_000 });
		await current.brief("r2", { conversationId: "c1" });
		await current.closed("r2");
		const [first, second] = opens(current);
		expect(systemPrompt(first)).toContain("OLD-MARKER");
		expect(systemPrompt(second)).toContain("NEW-MARKER");
		expect(systemPrompt(second)).not.toContain("OLD-MARKER");
	});

	it("passes the current block after a plugin restart, with nothing read of the earlier block but its hash", async () => {
		const first = await start();
		await first.brief("r1", { conversationId: "c1", extra: { context: CONTEXT } });
		await first.closed("r1");
		const dataDir = first.wire.standIn.env().UFFICI_PLUGIN_DATA as string;
		const map = readFileSync(join(dataDir, SESSION_MAP_FILE), "utf8");
		expect(map).not.toContain("Acme");
		const stored = JSON.parse(map) as { sessions: Record<string, Message> };
		expect(Object.keys(stored.sessions.c1 ?? {}).sort()).toEqual(["blockHash", "sessionId"]);
		expect(stored.sessions.c1?.blockHash).toMatch(/^[0-9a-f]{64}$/);
		const sessionId = first.agent.promptSession(0);

		const edited = structuredClone(CONTEXT) as { blocks: { text: string }[] };
		(edited.blocks[2] as { text: string }).text = "Acme moved to the Porto office.";
		const second = await start({ sessionMap: map });
		await second.brief("r2", { conversationId: "c1", extra: { context: edited } });
		await second.closed("r2");
		const resumed = second.agent.calls("session/resume");
		expect(resumed).toHaveLength(1);
		expect((resumed[0]?.params as { sessionId?: string } | undefined)?.sessionId).toBe(sessionId);
		expect(systemPrompt(resumed[0])).toContain("Acme moved to the Porto office.");
		expect(systemPrompt(resumed[0])).not.toContain("printers");
		// #3765: a harness may keep the instructions the session was created with, so the turn says them once.
		expect(bodiesOf(second, 0, "context_change")[0]).toContain("Acme moved to the Porto office.");
		await second.brief("r3", { conversationId: "c1", extra: { context: edited } });
		await second.closed("r3");
		expect(labels(second, 1)).not.toContain("context_change");
	});

	for (const how of [
		"an error",
		"a refusal",
		"a cancelled stop",
		"a normal end the package reads as a failure",
	] as const) {
		it(`says it again when the turn that carried it failed with ${how}`, async () => {
			let failing = false;
			const current = await start({
				pkg: {
					limitsHint: "OLD-MARKER",
					classifyFailure: (turn) => ("error" in turn || failing ? "model_error" : null),
				},
			});
			await current.brief("r1", { conversationId: "c1" });
			await current.closed("r1");
			(current.pkg as { limitsHint: string }).limitsHint = "NEW-MARKER";
			await current.client.restartAdapter({ boundMs: 300_000 });
			const action = {
				"an error": { error: { code: -32603, message: "x" } },
				"a refusal": { steps: [], stop: "refusal" },
				"a cancelled stop": { steps: [], stop: "cancelled" },
				"a normal end the package reads as a failure": undefined,
			}[how];
			if (action === undefined) failing = true;
			else await current.agent.behave("session/prompt", action, true);
			for (const id of ["r2", "r3", "r4"]) {
				await current.brief(id, { conversationId: "c1" });
				await current.closed(id);
				failing = false;
			}
			expect([1, 2, 3].map((index) => labels(current, index).includes("context_change"))).toEqual([
				true,
				true,
				false,
			]);
		});
	}

	for (const stop of ["max_tokens", "max_turn_requests"]) {
		it(`says it once when the turn that carried it stopped at ${stop}`, async () => {
			const current = await start({ pkg: { limitsHint: "OLD-MARKER" } });
			await current.brief("r1", { conversationId: "c1" });
			await current.closed("r1");
			(current.pkg as { limitsHint: string }).limitsHint = "NEW-MARKER";
			await current.client.restartAdapter({ boundMs: 300_000 });
			await current.agent.behave("session/prompt", { steps: [], stop }, true);
			for (const id of ["r2", "r3"]) {
				await current.brief(id, { conversationId: "c1" });
				await current.closed(id);
			}
			expect(labels(current, 1)).toContain("context_change");
			expect(labels(current, 2)).not.toContain("context_change");
		});
	}

	it("says a changed limits hint once after an adapter restart", async () => {
		const current = await start({ pkg: { limitsHint: "OLD-MARKER" } });
		await current.brief("r1", { conversationId: "c1" });
		await current.closed("r1");
		(current.pkg as { limitsHint: string }).limitsHint = "NEW-MARKER";
		await current.client.restartAdapter({ boundMs: 300_000 });
		for (const id of ["r2", "r3"]) {
			await current.brief(id, { conversationId: "c1" });
			await current.closed(id);
		}
		expect(bodiesOf(current, 1, "context_change")[0]).toContain("NEW-MARKER");
		expect(labels(current, 2)).not.toContain("context_change");
	});

	it("says a block put back under an open session, whose history holds the edited one", async () => {
		const current = await start();
		const edited = structuredClone(CONTEXT) as { blocks: { text: string }[] };
		(edited.blocks[1] as { text: string }).text = "- Always quote prices.";
		for (const [id, context] of [
			["r1", CONTEXT],
			["r2", edited],
			["r3", CONTEXT],
			["r4", CONTEXT],
		] as const) {
			await current.brief(id, { conversationId: "c1", extra: { context } });
			await current.closed(id);
		}
		expect([1, 2, 3].map((index) => labels(current, index).includes("context_change"))).toEqual([
			true,
			true,
			false,
		]);
	});
});

describe("a session loaded after a restart (#3261)", () => {
	it("is reopened by load under its stored id, acked resumed, and its prompt goes to it", async () => {
		const first = await start({ agentSetup: LOAD_ONLY });
		await first.brief("r1", { conversationId: "c1", extra: { context: CONTEXT } });
		await first.closed("r1");
		const dataDir = first.wire.standIn.env().UFFICI_PLUGIN_DATA as string;
		const map = readFileSync(join(dataDir, SESSION_MAP_FILE), "utf8");
		const sessionId = first.agent.promptSession(0);

		const second = await start({ agentSetup: LOAD_ONLY, sessionMap: map });
		await second.brief("r2", { conversationId: "c1", extra: { context: CONTEXT } });
		expect(await second.closed("r2")).toMatchObject({ outcome: "answered" });
		expect(second.agent.calls("session/new")).toEqual([]);
		const loaded = second.agent.calls("session/load");
		expect(loaded).toHaveLength(1);
		expect((loaded[0]?.params as { sessionId?: string } | undefined)?.sessionId).toBe(sessionId);
		expect(second.ack("r2")[0]).toMatchObject({ session: "resumed" });
		expect(second.agent.promptSession(0)).toBe(sessionId);
	});
});

describe("a block that changed under an open session", () => {
	it("sends an edited context as one context_change part, then puts it in systemPrompt at the next open", async () => {
		const current = await start();
		await current.brief("r1", { conversationId: "c1", extra: { context: CONTEXT } });
		await current.closed("r1");
		const edited = structuredClone(CONTEXT) as { blocks: { text: string }[] };
		(edited.blocks[1] as { text: string }).text = "- Always quote prices.";
		await current.brief("r2", { conversationId: "c1", extra: { context: edited } });
		await current.closed("r2");
		expect(labels(current, 1).filter((label) => label === "context_change")).toHaveLength(1);
		expect(bodiesOf(current, 1, "context_change")[0]).toContain("- Always quote prices.");
		await idleClose(current, 1);
		await current.brief("r3", { conversationId: "c1", extra: { context: edited } });
		await current.closed("r3");
		const resumed = current.agent.calls("session/resume")[0];
		expect(systemPrompt(resumed).startsWith(IDENTITY)).toBe(true);
		expect(systemPrompt(resumed)).toContain("- Always quote prices.");
		expect(labels(current, 2)).not.toContain("context_change");
	});

	for (const [name, field, value, heading] of [
		["channelSend", "channelSend", SEND, "## Channel"],
		["personRequested", "personRequested", PERSON, "## Person requested"],
	] as const) {
		it(`places ${name} in systemPrompt on an open, in a context_change part on an open session, and back in systemPrompt after a resume`, async () => {
			const current = await start();
			const instruction = String(value.instruction);
			await current.brief("r0", { conversationId: "c0", extra: { [field]: value } });
			await current.closed("r0");
			expect(systemPrompt(opens(current)[0])).toContain(`${heading}\n- ${instruction}`);

			await current.brief("r1", { conversationId: "c1" });
			await current.closed("r1");
			await current.brief("r2", { conversationId: "c1", extra: { [field]: value } });
			await current.closed("r2");
			await current.brief("r3", { conversationId: "c1", extra: { [field]: value } });
			await current.closed("r3");
			for (const index of [2, 3]) {
				expect(bodiesOf(current, index, "context_change")[0]).toContain(
					`${heading}\n- ${instruction}`,
				);
			}
			await idleClose(current, 2);
			await current.brief("r4", { conversationId: "c1", extra: { [field]: value } });
			await current.closed("r4");
			expect(systemPrompt(current.agent.calls("session/resume")[0])).toContain(instruction);
			expect(labels(current, 4)).not.toContain("context_change");
			expect(JSON.stringify(prompt(current, 4))).not.toContain(instruction);
		});
	}
});

describe("what reaches the prompt", () => {
	const SLASH = ["/logout", "/status", "   /logout", "$skill"];
	const MANY = ["/clear", "!rm -rf .", "# remember this", "@file"];

	for (const [prefixes, messages] of [
		[["/"], SLASH],
		[["/", "!", "#", "@"], MANY],
	] as const) {
		it(`fences a whole message that is a reserved word, prefixes ${prefixes.join(" ")}`, async () => {
			const current = await start({ pkg: { reservedPromptPrefixes: prefixes } });
			let index = 0;
			for (const type of ["member", "correspondent"]) {
				for (const text of messages) {
					const id = `r${index}`;
					await current.brief(id, {
						conversationId: `c${index}`,
						extra: {
							delta: [entry({ author: { type, id: "p", label: "Pat", self: false }, text })],
						},
					});
					await current.closed(id);
					const blocks = prompt(current, index);
					expect(blocks[0]?.type).toBe("text");
					expect(blocks[0]?.text.startsWith(FENCE_OPEN_PREFIX)).toBe(true);
					for (const block of blocks) {
						for (const prefix of prefixes) {
							expect(block.text.startsWith(prefix)).toBe(false);
							expect(block.text.trimStart().startsWith(prefix)).toBe(false);
						}
					}
					expect(bodiesOf(current, index, type)).toEqual([`Pat:\n${text}`]);
					index += 1;
				}
			}
		});
	}

	it("gives another agent's message its own agent part, never a member part", async () => {
		const current = await start();
		await current.brief("r1", {
			extra: {
				delta: [
					entry({ text: "@archer please help" }),
					entry({
						author: { type: "agent", id: "a2", label: "Archer", handle: "@archer", self: false },
						text: "On it.",
					}),
				],
			},
		});
		await current.closed("r1");
		expect(labels(current, 0)).toEqual(["reason", "member", "agent"]);
		expect(bodiesOf(current, 0, "agent")).toEqual(["Archer (@archer):\nOn it."]);
		expect(bodiesOf(current, 0, "member")[0]).not.toContain("On it.");
	});

	it("tells the model a context part was unavailable, in the wire's sentence", async () => {
		const current = await start();
		await current.brief("r1", {
			extra: { context: (golden("brief-context-missing") as { context: unknown }).context },
		});
		await current.closed("r1");
		expect(systemPrompt(opens(current)[0])).toContain(
			"- context: The organization's and this place's context were unavailable because of a system problem",
		);
		// On a session already open, the same sentence reaches the prompt itself.
		await current.brief("r2", {
			conversationId: "conv-r1",
			extra: { context: (golden("brief-context-missing") as { context: unknown }).context },
		});
		await current.closed("r2");
		await current.brief("r3", {
			conversationId: "conv-r1",
			extra: {
				context: {
					...(CONTEXT as object),
					missing: [
						{
							part: "context",
							class: "knowledge_unavailable",
							instruction: "KNOWLEDGE-DOWN tell them.",
						},
					],
				},
			},
		});
		await current.closed("r3");
		expect(bodiesOf(current, 2, "context_change")[0]).toContain(
			"- context: KNOWLEDGE-DOWN tell them.",
		);
	});

	it("places a channel instruction of an unknown class, and the fixed sentence for a blank one, logging neither", async () => {
		const current = await start();
		await current.brief("r1", {
			extra: {
				channelSend: {
					...SEND,
					class: "window_kind_from_later",
					instruction: "UNKNOWN-CLASS-MARK relay this.",
				},
			},
		});
		await current.closed("r1");
		expect(systemPrompt(opens(current)[0])).toContain(
			"## Channel\n- UNKNOWN-CLASS-MARK relay this.",
		);
		await current.brief("r2", { extra: { channelSend: { ...SEND, instruction: " " } } });
		await current.closed("r2");
		expect(systemPrompt(opens(current)[1])).toContain(
			`## Channel\n- ${CHANNEL_SEND_UNREADABLE_INSTRUCTION}`,
		);
		const logged = JSON.stringify(current.logs);
		expect(logged).not.toContain("UNKNOWN-CLASS-MARK");
		expect(logged).not.toContain(String(SEND.instruction));
		expect(current.logs).toContainEqual([
			"warn",
			"prompt.part_unreadable",
			{ event: "prompt.part_unreadable", requestId: "r2", part: "channelSend" },
		]);
	});

	it("gives every prompt one reason part naming each changed level, and labels every platform entry", async () => {
		const current = await start();
		await current.brief("r1", {
			extra: {
				contextChanged: [
					{ name: "Organization", scope: "organization" },
					{ name: "Clients", scope: "folder" },
				],
				delta: [
					entry({
						author: { type: "system", id: "platform", label: "Uffici", self: false },
						text: "SYSTEM-MARK",
					}),
					entry({ kind: "tool_line", text: "TOOL-MARK Smith searched the table." }),
					entry({ kind: "tombstone", text: "" }),
					entry({ kind: "reaction", text: "UNKNOWN-MARK" }),
				],
			},
		});
		await current.closed("r1");
		expect(labels(current, 0)).toEqual(["reason", "platform", "platform", "platform", "platform"]);
		const [reason] = bodiesOf(current, 0, "reason");
		expect(reason).toContain("mentioned");
		expect(reason).toContain("Organization, Clients");
		expect(bodiesOf(current, 0, "platform")).toEqual([
			"Uffici: SYSTEM-MARK",
			"TOOL-MARK Smith searched the table.",
			"Ana Marques: (message deleted)",
			"Ana Marques [reaction]: UNKNOWN-MARK",
		]);
	});

	it("says so when the delta holds nothing new", async () => {
		const current = await start();
		await current.brief("r1", { extra: { delta: [] } });
		await current.closed("r1");
		expect(labels(current, 0)).toEqual(["reason", "notice"]);
	});

	it("frames with a second delimiter when a part holds the first, and ends with the schema-refusal row when none fits", async () => {
		const zero = "0".repeat(32);
		let draws = 0;
		const current = await start({
			runner: {
				randomBytes: (size) => {
					draws += 1;
					return new Uint8Array(size).fill(draws === 2 ? 0x11 : 0);
				},
			},
		});
		await current.brief("r1", { extra: { delta: [entry({ text: `see ${zero}` })] } });
		await current.closed("r1");
		expect(
			prompt(current, 0)[0]?.text.startsWith(`${FENCE_OPEN_PREFIX}reason:${"11".repeat(16)}`),
		).toBe(true);
		expect(bodiesOf(current, 0, "member")).toEqual([`Ana Marques:\nsee ${zero}`]);

		await current.brief("r2", { extra: { delta: [entry({ text: `see ${zero}` })] } });
		const done = await current.closed("r2");
		expect(current.agent.calls("session/prompt")).toHaveLength(1);
		expect(done).toMatchObject({ outcome: OUTCOMES.schema_refusal.outcome });
	});
});
