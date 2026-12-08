import { afterEach, describe, expect, it } from "vitest";

import { AcpRig, until } from "./support/acp-rig.ts";

const text = (value: string) => ({
	sessionUpdate: "agent_message_chunk",
	content: { type: "text", text: value },
});

let rig: AcpRig | undefined;
afterEach(async () => {
	await rig?.stop();
	rig = undefined;
});

describe("a brief becomes one prompt and one post", () => {
	it("prompts once, posts once, reuses the session, and opens another for another conversation", async () => {
		rig = await AcpRig.start();
		expect(rig.bootResult).toEqual({ started: true });
		await until(() => rig?.readies() === 1);
		await rig.brief("r1", { conversationId: "c1" });
		expect(await rig.closed("r1")).toMatchObject({ outcome: "answered" });
		expect(rig.posts("r1")).toHaveLength(1);
		expect(rig.posts("r1")[0]?.text).toBe("answer");
		expect(rig.ack("r1")[0]).toMatchObject({ outcome: "accepted", session: "fresh" });

		await rig.brief("r2", { conversationId: "c1" });
		await rig.closed("r2");
		expect(rig.ack("r2")[0]).toMatchObject({ session: "resumed" });
		expect(rig.agent.calls("session/new")).toHaveLength(1);
		expect(rig.agent.calls("session/prompt")).toHaveLength(2);

		await rig.brief("r3", { conversationId: "c2" });
		await rig.closed("r3");
		const news = rig.agent.calls("session/new");
		expect(news).toHaveLength(2);
		const cwds = news.map((call) => (call.params as { cwd: string }).cwd);
		expect(new Set(cwds).size).toBe(2);
		const prompts = rig.agent
			.calls("session/prompt")
			.map((call) => (call.params as { sessionId: string }).sessionId);
		expect(prompts[0]).toBe(prompts[1]);
		expect(prompts[2]).not.toBe(prompts[0]);
	});

	it("never has two prompts in flight on one session: a second brief waits for the first to end", async () => {
		rig = await AcpRig.start();
		const current = rig;
		// Forced interleaving: the first prompt holds until the test lets it go.
		await current.agent.behave(
			"session/prompt",
			{ steps: [{ waitGo: true }, { update: text("first") }] },
			true,
		);
		await current.agent.behave("session/prompt", { steps: [{ update: text("second") }] });
		await current.brief("r1", { conversationId: "c1" });
		await until(() => current.agent.calls("session/prompt").length === 1);
		await current.brief("r2", { conversationId: "c1" });
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(current.agent.calls("session/prompt")).toHaveLength(1);
		expect(current.done("r1")).toBeUndefined();
		current.agent.go();
		await current.closed("r1");
		await current.closed("r2");
		expect(current.posts("r1").map((post) => post.text)).toEqual(["first"]);
		expect(current.posts("r2").map((post) => post.text)).toEqual(["second"]);
		expect(current.agent.promptSession(0)).toBe(current.agent.promptSession(1));
	});
});
