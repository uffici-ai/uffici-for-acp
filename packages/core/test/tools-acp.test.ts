/**
 * Uffici's tools through the ACP client (#3260), on an in-memory transport, the
 * scripted agent and the companion stand-in: one server per session, bound to its
 * conversation; calls on the open request; the list read before every prompt, and a
 * changed list shown by closing the session and resuming it — never mid-turn.
 */

import { afterEach, describe, expect, it } from "vitest";

import { INSTRUCTIONS } from "../src/call-instructions.ts";
import { AcpTransport } from "../src/tools/acp-transport.ts";
import { PLUGIN_TOOLS } from "../src/tools/plugin-tools.ts";
import { TOOL_DENIED_INSTRUCTION, UFFICI_TOOL_SERVER_NAME } from "../src/tools/server.ts";
import type { ToolTransport } from "../src/tools/transport.ts";
import { AcpRig, type AcpRigOptions, type Message, until } from "./support/acp-rig.ts";
import { MemoryTransport } from "./support/memory-transport.ts";

const NEEDS_APPROVAL = {
	ok: false,
	error: "needs_approval",
	message:
		"A person must approve this tool before it runs, and they have been asked in the conversation.",
};

function tool(name: string, description = `${name} does a thing.`) {
	return { name, description, parameters: { type: "object" }, permission: "allow" };
}

let rig: AcpRig | undefined;
afterEach(async () => {
	await rig?.stop();
	rig = undefined;
});

interface Platform {
	list: unknown[];
	result: unknown;
}

async function start(
	transport: ToolTransport,
	platform: Platform,
	options: AcpRigOptions = {},
): Promise<AcpRig> {
	return AcpRig.start({
		transport,
		payloadFor: (op) => {
			if (op === "tools.list") return { tools: platform.list };
			if (op === "tools.call" || op === "tools.rerun") {
				return { callUrn: "urn:uffici:tool_call:5", result: platform.result };
			}
			return undefined;
		},
		...options,
	});
}

/** The `mcpServers` of every open (new, resume, load), in order. */
function servers(current: AcpRig): unknown[] {
	return current.agent.received
		.map((record) => record.message)
		.filter((message) =>
			["session/new", "session/resume", "session/load"].includes(String(message.method)),
		)
		.map((message) => (message.params as { mcpServers?: unknown }).mcpServers);
}

function serverIdOf(entries: unknown): string {
	const [entry] = entries as { serverId: string }[];
	return entry?.serverId as string;
}

const calls = (current: AcpRig, op: string): Message[] =>
	current.wire.standIn.framesOf("call").filter((frame) => frame.op === op);

/** The conversation a forwarded call's request was briefed for. */
function conversationOf(current: AcpRig, frame: Message): unknown {
	const requestId = (frame.payload as { requestId?: string }).requestId;
	return current.wire.briefs.find((brief) => brief.requestId === requestId)?.conversationId;
}

const holdPrompt = (current: AcpRig) =>
	current.agent.behave("session/prompt", { steps: [{ waitGo: true }] }, true);

describe("Uffici's tool server, per session", () => {
	it("attaches exactly one server, named uffici, to every open — with the platform's list read first", async () => {
		const transport = new MemoryTransport();
		rig = await start(
			transport,
			{ list: [tool("fetch")], result: { ok: true } },
			{
				// A package that adds a server of its own is overridden: ours is the only one.
				pkg: {
					sessionOptions: () => ({
						toolSeam: "acp",
						mcpServers: [{ name: "other", command: "/bin/x" }],
					}),
				},
			},
		);
		await rig.brief("r1", { conversationId: "c1" });
		await rig.closed("r1");
		const [entries] = servers(rig);
		expect(entries).toEqual([
			{ type: "memory", name: UFFICI_TOOL_SERVER_NAME, serverId: "memory-1" },
		]);
		expect(transport.served).toHaveLength(1);
		expect(transport.served[0]?.endpoint.tools().map((t) => t.name)).toEqual([
			...PLUGIN_TOOLS.map((t) => t.name),
			"fetch",
		]);
		expect(calls(rig, "tools.list").map((frame) => frame.payload)).toEqual([
			{ conversationId: "c1" },
		]);
	});

	it("forwards a call on session A for conversation A only, on its open request, while two sessions are open", async () => {
		const transport = new MemoryTransport();
		rig = await start(transport, { list: [tool("fetch")], result: { ok: true, rows: 2 } });
		const current = rig;
		await holdPrompt(current);
		await holdPrompt(current);
		await current.brief("rA", { conversationId: "cA" });
		await current.brief("rB", { conversationId: "cB" });
		await until(() => current.agent.calls("session/prompt").length === 2);
		const [a, b] = servers(current).map(serverIdOf);
		const answerA = await transport.call(a as string, "fetch", { url: "x" });
		const answerB = await transport.call(b as string, "fetch", {});
		expect(answerA).toEqual({
			text: JSON.stringify({ callUrn: "urn:uffici:tool_call:5", result: { ok: true, rows: 2 } }),
			isError: false,
		});
		expect(answerB.isError).toBe(false);
		const forwarded = calls(current, "tools.call");
		expect(forwarded.map((frame) => frame.payload)).toEqual([
			{ name: "fetch", arguments: { url: "x" }, requestId: "rA" },
			{ name: "fetch", arguments: {}, requestId: "rB" },
		]);
		expect(forwarded.map((frame) => conversationOf(current, frame))).toEqual(["cA", "cB"]);
		current.agent.go();
		current.agent.go();
		await current.closed("rA");
		await current.closed("rB");
	});

	it("relays the platform's needs_approval verbatim, and refuses a call after done here with nothing sent", async () => {
		const transport = new MemoryTransport();
		rig = await start(transport, { list: [tool("update_card")], result: NEEDS_APPROVAL });
		const current = rig;
		await holdPrompt(current);
		await current.brief("r1", { conversationId: "c1" });
		await until(() => current.agent.calls("session/prompt").length === 1);
		const id = serverIdOf(servers(current)[0]);
		expect(await transport.call(id, "update_card", {})).toEqual({
			text: JSON.stringify({ callUrn: "urn:uffici:tool_call:5", result: NEEDS_APPROVAL }),
			isError: true,
		});
		current.agent.go();
		await current.closed("r1");
		const sent = calls(current, "tools.call").length;
		const late = await transport.call(id, "update_card", {});
		expect(JSON.parse(late.text)).toEqual({
			error: INSTRUCTIONS.not_permitted,
			errorClass: "not_permitted",
		});
		expect(calls(current, "tools.call")).toHaveLength(sent);
	});

	it("accepts uffici_rerun with an empty platform list, and refuses a tool in neither list here", async () => {
		const transport = new MemoryTransport();
		rig = await start(transport, { list: [], result: { ok: true } });
		const current = rig;
		await holdPrompt(current);
		await current.brief("r1", { conversationId: "c1" });
		await until(() => current.agent.calls("session/prompt").length === 1);
		const id = serverIdOf(servers(current)[0]);
		expect(
			(await transport.call(id, "uffici_rerun", { call: "urn:uffici:tool_call:3" })).isError,
		).toBe(false);
		expect(calls(current, "tools.rerun").map((frame) => frame.payload)).toEqual([
			{ call: "urn:uffici:tool_call:3", requestId: "r1" },
		]);
		expect(JSON.parse((await transport.call(id, "uffici_shell", {})).text).errorClass).toBe(
			"unknown_op",
		);
		expect(calls(current, "tools.call")).toEqual([]);
		current.agent.go();
		await current.closed("r1");
	});

	it("answers uffici_rerun not-available to a companion whose hello lacks rerun, and sends no tools.rerun", async () => {
		const transport = new MemoryTransport();
		rig = await start(
			transport,
			{ list: [], result: { ok: true } },
			{ features: ["redelivery", "tools", "files", "conversationFolders", "statusReport"] },
		);
		const current = rig;
		await holdPrompt(current);
		await current.brief("r1", { conversationId: "c1" });
		await until(() => current.agent.calls("session/prompt").length === 1);
		const answer = await transport.call(serverIdOf(servers(current)[0]), "uffici_rerun", {
			call: "urn:uffici:tool_call:3",
		});
		expect(JSON.parse(answer.text)).toEqual({
			error: INSTRUCTIONS.unknown_op,
			errorClass: "unknown_op",
		});
		expect(calls(current, "tools.rerun")).toEqual([]);
		current.agent.go();
		await current.closed("r1");
	});
});

describe("the list before every prompt", () => {
	it("an unchanged list across two prompts sends no notice and keeps the session; a changed one sends exactly one, then close and resume, then model and effort", async () => {
		const transport = new MemoryTransport();
		const platform: Platform = { list: [tool("fetch")], result: { ok: true } };
		const aligned: string[] = [];
		rig = await start(transport, platform, {
			pkg: { alignSession: async (session) => void aligned.push(session.sessionId) },
		});
		const current = rig;
		await current.brief("r1", { conversationId: "c1" });
		await current.closed("r1");
		await current.brief("r2", { conversationId: "c1" });
		await current.closed("r2");
		// One read at the open, one before the second prompt; the first prompt reads nothing more.
		expect(calls(current, "tools.list")).toHaveLength(2);
		expect(transport.served.map((record) => record.notices)).toEqual([0]);
		expect(current.agent.calls("session/close")).toEqual([]);
		expect(current.agent.calls("session/resume")).toEqual([]);

		platform.list = [tool("fetch"), tool("read_table")];
		const before = current.agent.received.length;
		await current.brief("r3", { conversationId: "c1" });
		expect(await current.closed("r3")).toMatchObject({ outcome: "answered" });
		expect(transport.served.map((record) => record.notices)).toEqual([1, 0]);
		const sessionId = current.agent.promptSession(0);
		expect(
			current.agent.received
				.slice(before)
				.map((record) => record.message.method)
				.filter((method) =>
					["session/close", "session/resume", "session/load", "session/prompt"].includes(
						String(method),
					),
				),
		).toEqual(["session/close", "session/resume", "session/prompt"]);
		expect(current.agent.calls("session/close")[0]?.params).toEqual({ sessionId });
		expect(current.agent.calls("session/resume")[0]?.params).toMatchObject({ sessionId });
		// The resumed session is the same one, re-aligned after the open, with a fresh server.
		expect(current.agent.promptSession(2)).toBe(sessionId);
		expect(aligned).toEqual([sessionId, sessionId]);
		expect(servers(current).map(serverIdOf)).toEqual(["memory-1", "memory-2"]);
		expect(transport.served.map((record) => record.closed)).toEqual([true, false]);
		expect(transport.served[1]?.endpoint.tools().map((t) => t.name)).toContain("read_table");
		// The resume read the list; its first prompt did not read it again.
		expect(calls(current, "tools.list")).toHaveLength(4);
		expect(current.ack("r3")[0]).toMatchObject({ outcome: "accepted", session: "resumed" });
	});

	it("never reopens without session/close: an adapter that cannot close keeps its session and its old list", async () => {
		const transport = new MemoryTransport();
		const platform: Platform = { list: [tool("fetch")], result: { ok: true } };
		rig = await start(transport, platform, {
			agentSetup: (agent) =>
				agent.behave("initialize", {
					result: {
						protocolVersion: 1,
						agentCapabilities: {
							loadSession: true,
							sessionCapabilities: { resume: {}, systemPrompt: {} },
						},
					},
				}),
		});
		const current = rig;
		await current.brief("r1", { conversationId: "c1" });
		await current.closed("r1");
		platform.list = [];
		await current.brief("r2", { conversationId: "c1" });
		expect(await current.closed("r2")).toMatchObject({ outcome: "answered" });
		expect(current.agent.calls("session/close")).toEqual([]);
		expect(current.agent.calls("session/resume")).toEqual([]);
		expect(current.agent.calls("session/load")).toEqual([]);
		expect(current.agent.promptSession(1)).toBe(current.agent.promptSession(0));
		expect(transport.served.map((record) => record.notices)).toEqual([1]);
		expect(current.logs.some((line) => line[1] === "tools.list_not_reopened")).toBe(true);
	});

	it("never reopens mid-turn: a list that changes while a prompt runs is read before the next one", async () => {
		const transport = new MemoryTransport();
		const platform: Platform = { list: [tool("fetch")], result: { ok: true } };
		rig = await start(transport, platform);
		const current = rig;
		await holdPrompt(current);
		await current.brief("r1", { conversationId: "c1" });
		await until(() => current.agent.calls("session/prompt").length === 1);
		platform.list = [];
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(current.agent.calls("session/close")).toEqual([]);
		expect(calls(current, "tools.list")).toHaveLength(1);
		current.agent.go();
		await current.closed("r1");
		expect(current.agent.calls("session/close")).toEqual([]);
	});

	it("leaves a withheld tool out and refuses its call with tool_denied; when nothing is withheld at the next prompt the list changed and both are shown", async () => {
		const transport = new MemoryTransport();
		let withheld: readonly string[] = ["web_search"];
		rig = await start(
			transport,
			{ list: [tool("web_search"), tool("fetch")], result: { ok: true } },
			{ pkg: { withheldPlatformTools: () => withheld } },
		);
		const current = rig;
		await holdPrompt(current);
		await current.brief("r1", { conversationId: "c1" });
		await until(() => current.agent.calls("session/prompt").length === 1);
		const first = transport.served[0];
		const names = first?.endpoint.tools().map((t) => t.name);
		expect(names).toContain("fetch");
		expect(names).not.toContain("web_search");
		const denied = await transport.call(serverIdOf(servers(current)[0]), "web_search", {});
		expect(JSON.parse(denied.text)).toEqual({
			callUrn: null,
			result: {
				ok: false,
				status: 403,
				error: "tool_denied",
				tool: "web_search",
				message: TOOL_DENIED_INSTRUCTION,
			},
		});
		expect(calls(current, "tools.call")).toEqual([]);
		current.agent.go();
		await current.closed("r1");
		withheld = [];
		await current.brief("r2", { conversationId: "c1" });
		await current.closed("r2");
		expect(first?.notices).toBe(1);
		expect(transport.served[1]?.endpoint.tools().map((t) => t.name)).toEqual(
			expect.arrayContaining(["web_search", "fetch"]),
		);
	});

	it("detaches every server when its session closes, and holds no listening TCP socket after two sessions", async () => {
		const transport = new MemoryTransport();
		rig = await start(transport, { list: [], result: { ok: true } });
		await rig.brief("r1", { conversationId: "c1" });
		await rig.brief("r2", { conversationId: "c2" });
		await rig.closed("r1");
		await rig.closed("r2");
		expect(transport.served).toHaveLength(2);
		const handles = (process as unknown as { getActiveResourcesInfo(): string[] })
			.getActiveResourcesInfo()
			.filter((kind) => kind === "TCPServerWrap");
		expect(handles).toEqual([]);
		await rig.client.closeIdle(rig.wire.clock.now() + 31 * 60_000);
		expect(transport.served.map((record) => record.closed)).toEqual([true, true]);
		await expect(transport.call("memory-1", "uffici_rerun", {})).rejects.toThrow(/detached/);
	});

	it("closes the attachment of an open that failed", async () => {
		const transport = new MemoryTransport();
		rig = await start(transport, { list: [], result: { ok: true } });
		const current = rig;
		await current.agent.behave("session/new", { error: { code: -32603, message: "no" } }, true);
		await current.brief("r1", { conversationId: "c1" });
		await current.closed("r1");
		await until(() => transport.served[0]?.closed === true);
		await current.agent.behave("session/new", { result: { modes: {} } }, true);
		await current.brief("r2", { conversationId: "c2" });
		await current.closed("r2");
		await until(() => transport.served[1]?.closed === true);
	});
});

/** An adapter that offers the `acp` seam, as the pinned one does (#3290, `toolSeam`). */
const OFFERS_ACP = {
	result: {
		protocolVersion: 1,
		agentCapabilities: {
			loadSession: true,
			sessionCapabilities: { resume: {}, close: {}, systemPrompt: {} },
			mcpCapabilities: { acp: true, http: true, sse: false },
		},
	},
};

describe("the acp seam through the client", () => {
	it("declares the server on the ACP connection and answers the adapter's mcp/message call on the open request", async () => {
		const transport = new AcpTransport("0.0.0-test");
		rig = await start(
			transport,
			{ list: [tool("fetch")], result: { ok: true, rows: 3 } },
			{
				pkg: { sessionOptions: () => ({ toolSeam: "acp" }) },
				agentSetup: (agent) => {
					agent.behave("initialize", OFFERS_ACP);
					agent.behave(
						"session/prompt",
						{
							steps: [
								{
									request: {
										method: "mcp/message",
										params: {
											serverId: "$SERVER",
											sessionId: "$SID",
											method: "tools/call",
											params: { name: "fetch", arguments: { url: "x" } },
										},
									},
								},
								{
									update: {
										sessionUpdate: "agent_message_chunk",
										content: { type: "text", text: "fetched" },
									},
								},
							],
						},
						true,
					);
				},
			},
		);
		const current = rig;
		await current.brief("r1", { conversationId: "c1" });
		expect(await current.closed("r1")).toMatchObject({ outcome: "answered" });
		const [open] = current.agent.calls("session/new");
		const params = open?.params as Record<string, unknown>;
		expect(params.toolSeam).toBeUndefined();
		const [entry] = params.mcpServers as { type: string; name: string; serverId: string }[];
		expect(entry).toMatchObject({ type: "acp", name: UFFICI_TOOL_SERVER_NAME });
		const [call] = calls(current, "tools.call");
		expect(call?.payload).toMatchObject({
			name: "fetch",
			arguments: { url: "x" },
			requestId: "r1",
		});
		const answer = current.agent.received
			.map((record) => record.message)
			.find((message) => message.method === undefined && JSON.stringify(message).includes("rows"));
		expect(answer?.result).toMatchObject({
			result: { isError: false, resultType: "complete" },
		});
		expect(transport.attached).toBe(1);
	});

	it.each([
		["the adapter does not offer the acp seam", {}, { toolSeam: "acp" }],
		["the package names another seam", OFFERS_ACP, { toolSeam: "stdio_shim" }],
		["the package names no seam", OFFERS_ACP, {}],
	])("opens no session when %s, and says so", async (_label, initialize, options) => {
		const transport = new AcpTransport("0.0.0-test");
		rig = await start(
			transport,
			{ list: [tool("fetch")], result: { ok: true } },
			{
				// The type requires a seam; a package built outside it can still name none or a
				// wrong one, which the runtime check refuses.
				pkg: { sessionOptions: () => options as never },
				agentSetup: (agent) => {
					if ("result" in initialize) agent.behave("initialize", initialize);
				},
			},
		);
		const current = rig;
		await current.brief("r1", { conversationId: "c1" });
		expect(await current.closed("r1")).not.toMatchObject({ outcome: "answered" });
		expect(current.agent.calls("session/new")).toEqual([]);
		expect(current.logs.some((line) => line[1] === "tools.seam_unavailable")).toBe(true);
		expect(transport.attached).toBe(0);
	});
});
