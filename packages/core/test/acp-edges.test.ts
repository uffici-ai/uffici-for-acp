/**
 * What an adapter can send that is not what the protocol promises, and the start
 * checks' less travelled answers: the client reads each one closed and carries none
 * of what it was sent.
 */

import { afterEach, describe, expect, it } from "vitest";

import { InstanceNotReady } from "../src/harness-package.ts";
import { ENDED_REQUEST_SENTENCES } from "../src/outcomes.ts";
import { AcpRig, until } from "./support/acp-rig.ts";

let rig: AcpRig | undefined;
afterEach(async () => {
	await rig?.stop();
	rig = undefined;
});

const text = (value: string) => ({
	update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: value } },
});

describe("what an adapter sends that the protocol does not promise", () => {
	it("drops malformed updates and notifications, counting kinds only", async () => {
		const tools: unknown[] = [];
		rig = await AcpRig.start({
			pkg: {
				ignoredNotifications: ["vendor/known"],
				activityKind: (update: { toolCallId?: unknown }) => {
					tools.push(update.toolCallId);
					if (update.toolCallId === "boom") throw new Error("MARK-classifier");
					return { kind: "command", outcome: "ok" };
				},
			},
		});
		const current = rig;
		await current.agent.behave("session/prompt", {
			steps: [
				text("one"),
				{ update: { sessionUpdate: "agent_message_chunk", content: "MARK-not-an-object" } },
				{ update: { sessionUpdate: "agent_message_chunk", content: { type: "image" } } },
				{ update: { sessionUpdate: "tool_call", title: "MARK-no-id" } },
				{ update: { sessionUpdate: "tool_call", toolCallId: "boom" } },
				{ update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" } },
				{ update: { sessionUpdate: "current_mode_update", currentModeId: "m2" } },
				{ notify: { method: "elicitation/complete", params: { elicitationId: "MARK-e" } } },
				{ notify: { method: "vendor/known", params: { text: "MARK-known" } } },
				{ notify: { method: "session/update", params: "MARK-not-an-object" } },
				{ notify: { method: "session/update", params: { sessionId: 7, update: "x" } } },
				text(" two"),
			],
		});
		await current.brief("r1", { conversationId: "c1" });
		await current.closed("r1");
		expect(current.posts("r1").map((post) => post.text)).toEqual(["one two"]);
		expect(current.posts("r1")[0]?.activity).toEqual([
			{ tool: "command", summary: "Ran 1 command." },
		]);
		expect(tools).toEqual([undefined, "boom", "t1"]);
		expect(current.closedLine("r1")).toMatchObject({ "dropped.agent_message_chunk": 2 });
		expect(current.client.counts.get("dropped.other")).toBe(2);
		expect(current.client.counts.get("unknownMethods.vendor/known")).toBe(0);
		expect(JSON.stringify([current.wire.standIn.frames(), current.logs])).not.toContain("MARK");
	});

	it("keeps a mode update on a session whose modes were not an object", async () => {
		let seen: unknown;
		rig = await AcpRig.start({
			pkg: {
				confirmMode: async (session) => {
					seen = session.modeState.modes;
					return { confirmed: true };
				},
			},
			agentSetup: (agent) =>
				agent.behave("session/new", { result: { sessionId: "s-1", modes: "odd" } }),
		});
		const current = rig;
		await current.agent.behave("session/prompt", {
			steps: [{ update: { sessionUpdate: "current_mode_update", currentModeId: "m2" } }, text("x")],
		});
		await current.brief("r1", { conversationId: "c1" });
		await current.closed("r1");
		expect(seen).toBe("odd");
		await current.brief("r2", { conversationId: "c1" });
		await current.closed("r2");
		expect(seen).toEqual({ currentModeId: "m2" });
	});

	it("answers a permission request with no options, or options without names, as one the turn ends on", async () => {
		const seen: unknown[] = [];
		rig = await AcpRig.start({
			pkg: {
				classifyPermissionRequest: (request) => {
					seen.push(request.options);
					return { kind: "not-a-kind" as "command" };
				},
			},
		});
		const current = rig;
		await current.agent.behave("session/prompt", {
			steps: [
				{
					request: {
						method: "session/request_permission",
						params: {
							sessionId: "$SID",
							toolCall: {},
							options: [{ optionId: "a", kind: "allow_once" }, "MARK-junk"],
						},
					},
				},
				{ waitCancel: {} },
			],
		});
		await current.brief("r1", { conversationId: "c1" });
		await current.closed("r1");
		expect(seen).toEqual([[{ optionId: "a", name: "", kind: "allow_once" }]]);
		expect(current.agent.answers()[0]).toMatchObject({
			result: { outcome: { outcome: "cancelled" } },
		});
		// Read as `other`: the turn ends on that kind's sentence, never on the bogus kind.
		expect(current.done("r1")).toMatchObject({ outcome: "answered" });
		expect(current.posts("r1").at(-1)?.text).toBe(ENDED_REQUEST_SENTENCES.other);
	});

	it("reads a prompt's answer that is not an object as an unknown stop", async () => {
		rig = await AcpRig.start();
		const current = rig;
		await current.agent.behave("session/prompt", { manual: true });
		await current.brief("r1", { conversationId: "c1" });
		await until(() => current.agent.calls("session/prompt").length === 1);
		const id = current.agent.calls("session/prompt")[0]?.id;
		current.agent.send({ jsonrpc: "2.0", id, result: "MARK-odd" });
		await current.closed("r1");
		expect(current.closedLine("r1")).toMatchObject({ row: "unknown_stop" });
		expect(JSON.stringify(current.wire.standIn.frames())).not.toContain("MARK");
	});

	it("ends a turn whose open answered no session id with the harness failure row", async () => {
		rig = await AcpRig.start({
			agentSetup: (agent) => agent.behave("session/new", { result: "MARK-odd" }),
		});
		await rig.brief("r1", { conversationId: "c1" });
		await rig.closed("r1");
		expect(rig.closedLine("r1")).toMatchObject({ row: "harness_failure" });
		expect(rig.agent.calls("session/prompt")).toHaveLength(0);
	});

	it("refuses a package's request for a method the core sends itself", async () => {
		let refused: unknown;
		rig = await AcpRig.start({
			pkg: {
				confirmMode: async (session) => {
					refused = await session.send("session/prompt", {}).catch((error: Error) => error.message);
					return { confirmed: true };
				},
			},
		});
		await rig.brief("r1", { conversationId: "c1" });
		await rig.closed("r1");
		expect(refused).toBe("the core sends session/prompt itself");
		expect(rig.agent.calls("session/prompt")).toHaveLength(1);
	});
});

describe("the start checks' less travelled answers", () => {
	it("starts no adapter whose initialize answered no object", async () => {
		rig = await AcpRig.start({
			agentSetup: (agent) => agent.behave("initialize", { result: "MARK-odd" }),
		});
		expect(rig.bootResult).toEqual({ started: false });
		expect(rig.logs.some((line) => line[2].stage === "system_prompt")).toBe(true);
	});

	it("reports the reason a start command carries, and none for a plain throw", async () => {
		rig = await AcpRig.start({
			pkg: {
				start: async () => {
					throw new InstanceNotReady("sign_in_required");
				},
			},
		});
		expect(rig.bootResult).toEqual({ started: false, reason: "sign_in_required" });
		await rig.stop();
		rig = await AcpRig.start({
			pkg: {
				start: async () => {
					throw new Error("MARK-start");
				},
			},
		});
		expect(rig.bootResult).toEqual({ started: false });
		expect(rig.logs.some((line) => line[2].stage === "start")).toBe(true);
		expect(JSON.stringify(rig.logs)).not.toContain("MARK");
	});

	it("stops the adapter and reports drift when the confinement check throws", async () => {
		rig = await AcpRig.start({
			pkg: {
				sandboxCheck: async () => {
					throw new Error("x");
				},
			},
		});
		const current = rig;
		expect(current.bootResult).toEqual({ started: false, reason: "drift" });
		await until(() => current.agent.pids.length === 1);
	});
});
