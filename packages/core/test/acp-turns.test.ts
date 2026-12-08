import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { FAILURE_KINDS, type TurnOutcome } from "../src/harness-package.ts";
import { FAILURE_ROWS, OUTCOMES, outcomeFor, STOP_REASONS } from "../src/outcomes.ts";
import { AcpRig, until } from "./support/acp-rig.ts";

let rig: AcpRig | undefined;
afterEach(async () => {
	await rig?.stop();
	rig = undefined;
});

const chunk = (text: string) => ({
	update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
});

/** Every frame the plugin sent and every log line, as one text: a marker must appear in neither. */
function everythingSent(current: AcpRig): string {
	return JSON.stringify([current.wire.standIn.frames(), current.logs]);
}

/** The SDK's stop reasons, read from the 2.12.0 line's stable schema the Codex adapter ships. */
function sdkStopReasons(): string[] {
	const require = createRequire(import.meta.url);
	const codexAcp = dirname(
		require.resolve("@agentclientprotocol/codex-acp/package.json", {
			paths: [join(import.meta.dirname, "../../codex")],
		}),
	);
	const schema = JSON.parse(
		readFileSync(join(codexAcp, "..", "sdk", "schema", "v1", "schema.json"), "utf8"),
	) as { $defs: { StopReason: { oneOf: { const: string }[] } } };
	return schema.$defs.StopReason.oneOf.map((entry) => entry.const);
}

describe("the outcome table", () => {
	it("has a row for every stop reason in the SDK's union, and for every failure kind", () => {
		const reasons = sdkStopReasons();
		expect(reasons.length).toBeGreaterThanOrEqual(5);
		expect([...STOP_REASONS].sort()).toEqual([...reasons].sort());
		for (const reason of reasons) {
			const withText = outcomeFor({ stopReason: reason, hasText: true, cancelledByWire: true });
			expect(Object.hasOwn(OUTCOMES, withText)).toBe(true);
			expect(withText).not.toBe("unknown_stop");
		}
		for (const kind of FAILURE_KINDS)
			expect(Object.hasOwn(OUTCOMES, FAILURE_ROWS[kind])).toBe(true);
		expect(outcomeFor({ stopReason: "new_reason", hasText: true })).toBe("unknown_stop");
		expect(outcomeFor({ stopReason: "cancelled", hasText: false })).toBe("unknown_stop");
		for (const row of Object.values(OUTCOMES)) {
			const sentence = (row as { sentence?: string }).sentence;
			if (sentence !== undefined) expect(sentence.length).toBeLessThanOrEqual(300);
			if (row.outcome === "error")
				expect((row as { errorClass?: string }).errorClass).toBeDefined();
		}
	});
});

describe("the system instructions", () => {
	it("starts no adapter that cannot take them", async () => {
		rig = await AcpRig.start({
			agentSetup: (agent) =>
				agent.behave("initialize", { result: { protocolVersion: 1, agentCapabilities: {} } }),
		});
		expect(rig.bootResult).toEqual({ started: false });
		expect(rig.readies()).toBe(0);
	});
});

describe("only the prompt's own output is posted", () => {
	it("drops updates outside the prompt, of a sub-session and of every other kind, and counts them", async () => {
		rig = await AcpRig.start();
		const current = rig;
		await current.agent.behave("session/prompt", {
			steps: [
				chunk("one "),
				{
					update: {
						sessionUpdate: "agent_thought_chunk",
						content: { type: "text", text: "MARK-thought" },
					},
				},
				{ update: { sessionUpdate: "plan", entries: [{ content: "MARK-plan" }] } },
				{ update: { sessionUpdate: "session_info_update", title: "MARK-title" } },
				{ update: { sessionUpdate: "usage_update", used: 1 } },
				{ update: { sessionUpdate: "brand_new_kind", text: "MARK-new" } },
				{ update: { sessionUpdate: "current_mode_update", currentModeId: "other-mode" } },
				{ update: { sessionUpdate: "config_option_update", configOptions: [{ id: "x" }] } },
				chunk("two"),
			],
		});
		await current.brief("r1", { conversationId: "c1" });
		await current.closed("r1");
		expect(current.posts("r1").map((post) => post.text)).toEqual(["one two"]);
		const line = current.closedLine("r1");
		expect(line).toMatchObject({
			"dropped.agent_thought_chunk": 1,
			"dropped.plan": 1,
			"dropped.usage_update": 1,
			"dropped.brand_new_kind": 1,
		});
		// A session_info_update inside the prompt is handed to classifyFailure (#3258
		// requirement 16), never posted; only one outside the prompt is dropped.
		expect(line).not.toHaveProperty("dropped.session_info_update");
		const sid = { sessionId: current.agent.promptSession(0) };
		// After the response, and from a session the client never opened.
		current.agent.send({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId: sid.sessionId,
				update: { sessionUpdate: "session_info_update", title: "MARK-late" },
			},
		});
		current.agent.send({
			jsonrpc: "2.0",
			method: "session/update",
			params: { sessionId: "sub-session", update: chunk("MARK-sub").update },
		});
		await until(() => current.client.counts.get("dropped.agent_message_chunk") === 1);
		current.client.flushCounts();
		const counts = current.logs.find((entry) => entry[1] === "counts")?.[2];
		expect(counts).toMatchObject({
			"dropped.session_info_update": 1,
			"dropped.agent_message_chunk": 1,
		});
		expect(everythingSent(current)).not.toContain("MARK");
	});

	it("keeps the mode updates in the session's modeState for the next confirmMode", async () => {
		const seen: unknown[] = [];
		rig = await AcpRig.start({
			pkg: {
				confirmMode: async (session) => {
					seen.push(structuredClone(session.modeState));
					return { confirmed: true };
				},
			},
		});
		await rig.agent.behave("session/prompt", {
			steps: [
				{ update: { sessionUpdate: "current_mode_update", currentModeId: "changed" } },
				{ update: { sessionUpdate: "config_option_update", configOptions: [{ id: "opt" }] } },
				chunk("hi"),
			],
		});
		await rig.brief("r1", { conversationId: "c1" });
		await rig.closed("r1");
		await rig.brief("r2", { conversationId: "c1" });
		await rig.closed("r2");
		expect(seen.at(-1)).toEqual({
			modes: { currentModeId: "changed", availableModes: [] },
			configOptions: [{ id: "opt" }],
		});
	});

	it("posts an empty turn as `empty` and still writes the line", async () => {
		rig = await AcpRig.start();
		await rig.agent.behave("session/prompt", { steps: [] });
		await rig.brief("r1");
		expect(await rig.closed("r1")).toMatchObject({ outcome: "empty" });
		expect(rig.posts("r1")).toHaveLength(0);
		expect(rig.closedLine("r1")).toMatchObject({
			outcome: "empty",
			row: "end_turn_empty",
			posts: 0,
		});
	});

	it("posts text then the sentence for max_tokens", async () => {
		rig = await AcpRig.start();
		await rig.agent.behave("session/prompt", { steps: [chunk("partial")], stop: "max_tokens" });
		await rig.brief("r1");
		expect(await rig.closed("r1")).toMatchObject({ outcome: "answered" });
		expect(rig.posts("r1")[0]?.text).toBe(`partial\n\n${OUTCOMES.max_tokens.sentence}`);
	});

	it("ends an unknown stop reason, and a `cancelled` nobody asked for, with their own row", async () => {
		rig = await AcpRig.start();
		await rig.agent.behave("session/prompt", { steps: [chunk("x")], stop: "something_new" });
		await rig.brief("r1");
		expect(await rig.closed("r1")).toMatchObject({ outcome: "error", errorClass: "harness_error" });
		expect(rig.posts("r1")[0]?.text).toBe(`x\n\n${OUTCOMES.unknown_stop.sentence}`);
		await rig.agent.behave("session/prompt", { steps: [], stop: "cancelled" });
		await rig.brief("r2");
		expect(await rig.closed("r2")).toMatchObject({ outcome: "error", errorClass: "harness_error" });
		expect(rig.closedLine("r2")).toMatchObject({ row: "unknown_stop" });
	});
});

describe("a failure is never posted as the agent's answer", () => {
	it("hands the package the prompt's session_info_updates in order, and a failure told by them posts nothing of the text", async () => {
		const seen: TurnOutcome[] = [];
		const info = (status: string) => ({
			update: {
				sessionUpdate: "session_info_update",
				_meta: { probe: { threadStatus: { type: status } } },
			},
		});
		rig = await AcpRig.start({
			pkg: {
				classifyFailure: (turn: TurnOutcome) => {
					seen.push(turn);
					if (!("infoUpdates" in turn)) return "other";
					const last = turn.infoUpdates.at(-1) as
						| { _meta?: { probe?: { threadStatus?: { type?: string } } } }
						| undefined;
					return last?._meta?.probe?.threadStatus?.type === "idle" ? null : "model_error";
				},
			},
		});
		// An answer the adapter vouches for: posted.
		await rig.agent.behave("session/prompt", {
			steps: [info("active"), chunk("the model's answer"), info("idle")],
		});
		await rig.brief("r1");
		await rig.closed("r1");
		expect(rig.posts("r1").map((post) => post.text)).toEqual(["the model's answer"]);
		const returned = seen.at(-1);
		expect(returned !== undefined && "infoUpdates" in returned).toBe(true);
		if (returned === undefined || !("infoUpdates" in returned)) return;
		expect(
			returned.infoUpdates.map(
				(update) =>
					(update as { _meta: { probe: { threadStatus: { type: string } } } })._meta.probe
						.threadStatus.type,
			),
		).toEqual(["active", "idle"]);
		// The same text with the adapter's failure status: the text never reaches a post.
		await rig.agent.behave("session/prompt", {
			steps: [chunk("NOT-AN-ANSWER high demand"), info("systemError")],
		});
		await rig.brief("r2");
		expect(await rig.closed("r2")).toMatchObject({ outcome: "error", errorClass: "model_error" });
		expect(everythingSent(rig)).not.toContain("NOT-AN-ANSWER");
	});

	it("posts the quota row's sentence alone for an error line, with or without text before it", async () => {
		rig = await AcpRig.start({
			pkg: {
				classifyFailure: (turn: TurnOutcome) =>
					"text" in turn && turn.text.includes("PROVIDER-ERROR") ? "quota" : null,
			},
		});
		await rig.agent.behave("session/prompt", { steps: [chunk("PROVIDER-ERROR 429")] });
		await rig.brief("r1");
		expect(await rig.closed("r1")).toMatchObject({ outcome: "error", errorClass: "model_error" });
		expect(rig.posts("r1").map((post) => post.text)).toEqual([OUTCOMES.quota.sentence]);
		await rig.agent.behave("session/prompt", {
			steps: [chunk("Sure, I SAID-THIS "), chunk("PROVIDER-ERROR")],
		});
		await rig.brief("r2");
		await rig.closed("r2");
		expect(rig.posts("r2").map((post) => post.text)).toEqual([OUTCOMES.quota.sentence]);
		expect(everythingSent(rig)).not.toContain("PROVIDER-ERROR");
		expect(everythingSent(rig)).not.toContain("SAID-THIS");
	});

	it("posts nothing of the text when classifyFailure throws, and ends with the harness failure row", async () => {
		rig = await AcpRig.start({
			pkg: {
				classifyFailure: () => {
					throw new Error("nope");
				},
			},
		});
		await rig.agent.behave("session/prompt", { steps: [chunk("SECRET-TEXT")] });
		await rig.brief("r1");
		expect(await rig.closed("r1")).toMatchObject({ outcome: "error", errorClass: "harness_error" });
		expect(rig.posts("r1").map((post) => post.text)).toEqual([OUTCOMES.harness_failure.sentence]);
		expect(everythingSent(rig)).not.toContain("SECRET-TEXT");
	});

	it("maps a prompt's error through classifyFailure", async () => {
		rig = await AcpRig.start({
			pkg: { classifyFailure: (turn: TurnOutcome) => ("error" in turn ? "sign_in_expired" : null) },
		});
		await rig.agent.behave("session/prompt", { error: { code: -32000, message: "LINE-401" } });
		await rig.brief("r1");
		expect(await rig.closed("r1")).toMatchObject({ outcome: "error", errorClass: "harness_error" });
		expect(rig.posts("r1")[0]?.text).toBe(OUTCOMES.sign_in_expired.sentence);
		await until(
			() => rig?.statusReports().some((report) => report.reason === "sign_in_required") === true,
		);
		expect(everythingSent(rig)).not.toContain("LINE-401");
	});
});

describe("the protocol's edges", () => {
	it("sends an initialize with its own name and no _meta, and no elicitation capability without a handler", async () => {
		rig = await AcpRig.start();
		const initialize = rig.agent.calls("initialize")[0]?.params as Record<string, unknown>;
		expect(initialize).not.toHaveProperty("_meta");
		expect(initialize.clientInfo).toMatchObject({ name: "uffici-for-acp" });
		expect(JSON.stringify(initialize.clientCapabilities)).not.toContain("elicitation");
	});

	it("answers an elicitation `cancel` with no handler", async () => {
		rig = await AcpRig.start();
		await rig.agent.behave("session/prompt", {
			steps: [
				{
					request: {
						method: "elicitation/create",
						params: { sessionId: "$SID", mode: "form", message: "q" },
					},
				},
				chunk("done"),
			],
		});
		await rig.brief("r1");
		await rig.closed("r1");
		expect(rig.agent.answers().map((answer) => answer.result)).toContainEqual({ action: "cancel" });
	});

	it("advertises the form elicitation only with a handler, and hands it a form", async () => {
		const asked: unknown[] = [];
		rig = await AcpRig.start({
			client: {
				questionHandler: async (_session, elicitation) => {
					asked.push(elicitation);
					return { action: "accept", content: { a: 1 } };
				},
			},
		});
		const initialize = rig.agent.calls("initialize")[0]?.params as Record<string, unknown>;
		expect(initialize.clientCapabilities).toEqual({ elicitation: { form: {} } });
		await rig.agent.behave("session/prompt", {
			steps: [
				{
					request: {
						method: "elicitation/create",
						params: { sessionId: "$SID", mode: "form", message: "q" },
					},
				},
				{
					request: {
						method: "elicitation/create",
						params: { sessionId: "$SID", mode: "url", url: "x" },
					},
				},
				chunk("done"),
			],
		});
		await rig.brief("r1");
		await rig.closed("r1");
		expect(asked).toHaveLength(1);
		expect(rig.agent.answers().map((answer) => answer.result)).toEqual([
			{ action: "accept", content: { a: 1 } },
			{ action: "cancel" },
		]);
	});

	it("drops an unknown notification and answers an unknown request, never carrying its parameters", async () => {
		rig = await AcpRig.start();
		const current = rig;
		await current.agent.behave("session/prompt", {
			steps: [
				{ notify: { method: "vendor/account", params: { email: "MARKER-unknown" } } },
				{ request: { method: "fs/read_text_file", params: { path: "MARKER-path" } } },
				{ notify: { method: "bad name with spaces", params: { x: "MARKER-2" } } },
				chunk("ok"),
			],
		});
		await current.brief("r1");
		await current.closed("r1");
		expect(current.agent.answers()[0]).toMatchObject({ error: { code: -32601 } });
		current.client.flushCounts();
		const counts = current.logs.find((entry) => entry[1] === "counts")?.[2];
		expect(counts).toMatchObject({
			"unknownMethods.vendor/account": 1,
			"unknownMethods.fs/read_text_file": 1,
			"unknownMethods.other": 1,
		});
		expect(everythingSent(current)).not.toContain("MARKER");
	});
});

describe("the activity list", () => {
	it("carries kinds and counts only, never what a call carried", async () => {
		const kinds: Record<
			string,
			{ kind: "command" | "edit"; outcome: "ok" | "refused" | null } | null
		> = {
			t1: { kind: "command", outcome: null },
			t2: { kind: "command", outcome: null },
			t3: { kind: "command", outcome: null },
			t4: { kind: "edit", outcome: null },
			t5: null,
		};
		const done: Record<string, "ok" | "refused"> = { t1: "ok", t2: "ok", t3: "refused", t4: "ok" };
		rig = await AcpRig.start({
			pkg: {
				activityKind: (update) => {
					const record = update as { toolCallId: string; sessionUpdate: string };
					const base = kinds[record.toolCallId];
					if (base === null || base === undefined) return null;
					return {
						kind: base.kind,
						outcome:
							record.sessionUpdate === "tool_call" ? null : (done[record.toolCallId] ?? null),
					};
				},
			},
		});
		const steps: Record<string, unknown>[] = [];
		for (const id of Object.keys(kinds)) {
			steps.push({
				update: {
					sessionUpdate: "tool_call",
					toolCallId: id,
					title: `MARK-title-${id}`,
					rawInput: { command: `MARK-cmd-${id}`, path: `MARK-path-${id}` },
				},
			});
			steps.push({
				update: {
					sessionUpdate: "tool_call_update",
					toolCallId: id,
					status: "completed",
					rawOutput: { output: `MARK-out-${id}` },
				},
			});
		}
		steps.push(chunk("did it"));
		await rig.agent.behave("session/prompt", { steps });
		await rig.brief("r1");
		await rig.closed("r1");
		expect(rig.posts("r1")[0]?.activity).toEqual([
			{ tool: "command", summary: "Ran 3 commands. 1 was stopped by this agent's confinement." },
			{ tool: "edit", summary: "Changed files 1 time." },
		]);
		expect(rig.closedLine("r1")).toMatchObject({
			"activity.command.ok": 2,
			"activity.command.refused": 1,
			"activity.edit.ok": 1,
			modeConfirmed: 2,
			opens: 1,
			prompts: 1,
		});
		expect(everythingSent(rig)).not.toContain("MARK");
	});
});
