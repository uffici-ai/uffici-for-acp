import { afterEach, describe, expect, it, vi } from "vitest";
import { JsonRpcConnection } from "../src/acp/jsonrpc.ts";
import type {
	ClassifiedPermission,
	HarnessPackage,
	PermissionKind,
} from "../src/harness-package.ts";
import { ENDED_KINDS, ENDED_REQUEST_SENTENCES } from "../src/outcomes.ts";
import type { HarnessRequestAnswer, HarnessRequestPolicy } from "../src/permissions.ts";
import { AcpRig, alive, type Message, until } from "./support/acp-rig.ts";

let rig: AcpRig | undefined;
afterEach(async () => {
	await rig?.stop();
	rig = undefined;
});

const OPTIONS = [
	{ optionId: "a1", name: "Allow", kind: "allow_once" },
	{ optionId: "aa", name: "Always", kind: "allow_always" },
	{ optionId: "r1", name: "Reject", kind: "reject_once" },
	{ optionId: "ra", name: "Never", kind: "reject_always" },
];

const chunk = (text: string) => ({
	update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
});

const permission = (id = "p1", options = OPTIONS) => ({
	request: {
		method: "session/request_permission",
		params: {
			sessionId: "$SID",
			toolCall: { toolCallId: id, title: "MARK-command rm -rf" },
			options,
		},
	},
});

/** The client's answers to the agent's permission requests. */
function permissionAnswers(current: AcpRig): Message[] {
	return current.agent.answers().filter((answer) => {
		const result = answer.result as { outcome?: unknown } | undefined;
		return result?.outcome !== undefined;
	});
}

function selected(current: AcpRig): string[] {
	return permissionAnswers(current).map((answer) => {
		const outcome = (answer.result as { outcome: { outcome: string; optionId?: string } }).outcome;
		return outcome.outcome === "selected" ? (outcome.optionId as string) : "cancelled";
	});
}

/** The index in the agent's record of the first cancel and the first permission answer. */
function cancelThenAnswer(current: AcpRig): { cancel: number; answer: number } {
	const cancel = current.agent.received.findIndex(
		(record) => record.message.method === "session/cancel",
	);
	const answer = current.agent.received.findIndex(
		(record) => (record.message.result as { outcome?: unknown } | undefined)?.outcome !== undefined,
	);
	return { cancel, answer };
}

function pkgWith(
	kind: PermissionKind,
	answer: ReturnType<HarnessPackage["answerUnexpectedRequest"]>,
	once?: string,
): Partial<HarnessPackage> {
	return {
		classifyPermissionRequest: (): ClassifiedPermission => ({
			kind,
			...(once === undefined ? {} : { onceOptionId: once }),
		}),
		answerUnexpectedRequest: () => answer,
	};
}

describe("a permission request", () => {
	it("has a sentence for every kind but Uffici's own tools", () => {
		const kinds: PermissionKind[] = [
			"command",
			"web",
			"edit_outside",
			"read_outside",
			"uffici_tool",
			"network_host",
			"other",
		];
		for (const kind of kinds) {
			if (kind === "uffici_tool") continue;
			expect(ENDED_REQUEST_SENTENCES[kind as Exclude<PermissionKind, "uffici_tool">]).toMatch(
				/\.$/,
			);
		}
		expect(ENDED_KINDS).toHaveLength(6);
	});

	it("allows Uffici's own tool with its allow_once option", async () => {
		rig = await AcpRig.start({ pkg: pkgWith("uffici_tool", { endTurn: true }, "a1") });
		await rig.agent.behave("session/prompt", { steps: [permission(), chunk("used the tool")] });
		await rig.brief("r1");
		expect(await rig.closed("r1")).toMatchObject({ outcome: "answered" });
		expect(selected(rig)).toEqual(["a1"]);
		expect(rig.posts("r1")[0]?.text).toBe("used the tool");
		expect(rig.agent.calls("session/cancel")).toHaveLength(0);
	});

	it("ends the turn for each other kind: the cancel first, then `cancelled`, one post with the sentence", async () => {
		for (const kind of ENDED_KINDS) {
			const current = await AcpRig.start({ pkg: pkgWith(kind, { endTurn: true }) });
			rig = current;
			// The order the client acts in, not only the order bytes reach the agent.
			const acts: string[] = [];
			const originalNotify = JsonRpcConnection.prototype.notify;
			const notify = vi.spyOn(JsonRpcConnection.prototype, "notify").mockImplementation(function (
				this: JsonRpcConnection,
				method,
				params,
			) {
				acts.push(method);
				originalNotify.call(this, method, params);
			});
			const originalAnswer = current.client.answerPermission.bind(current.client);
			const answer = vi
				.spyOn(current.client, "answerPermission")
				.mockImplementation((pending, optionId) => {
					acts.push(`answer:${optionId ?? "cancelled"}`);
					return originalAnswer(pending, optionId);
				});
			await current.agent.behave("session/prompt", {
				steps: [chunk("before "), permission(), { waitCancel: {} }],
			});
			await current.brief("r1");
			expect(await current.closed("r1")).toMatchObject({ outcome: "answered" });
			notify.mockRestore();
			answer.mockRestore();
			expect(acts.filter((act) => act === "session/cancel" || act.startsWith("answer:"))).toEqual([
				"session/cancel",
				"answer:cancelled",
			]);
			const order = cancelThenAnswer(current);
			expect(order.cancel).toBeGreaterThanOrEqual(0);
			expect(order.cancel).toBeLessThan(order.answer);
			expect(selected(current)).toEqual(["cancelled"]);
			expect(current.posts("r1").map((post) => post.text)).toEqual([
				`before \n\n${ENDED_REQUEST_SENTENCES[kind]}`,
			]);
			expect(current.closedLine("r1")).toMatchObject({
				row: "harness_request_ended",
				[`ended.${kind}`]: 1,
			});
			await current.stop();
			rig = undefined;
		}
	});

	it("declines once under `never`: the turn goes on, no sentence, counted, and the instance stands not ready until a restart", async () => {
		rig = await AcpRig.start({
			pkg: pkgWith("command", { endTurn: false, declineOptionId: "r1" }),
		});
		const current = rig;
		const restart = vi.spyOn(current.client, "restartAdapter");
		await current.agent.behave("session/prompt", {
			steps: [permission(), { waitGo: true }, chunk("went on")],
		});
		await current.brief("r1");
		// The status report and the answer travel on different paths (the companion's wire,
		// the adapter's stdio), so neither arrives first by contract: wait for both.
		await until(
			() =>
				current.statusReports().some((report) => report.reason === "drift") &&
				selected(current).length > 0,
		);
		expect(current.done("r1")).toBeUndefined();
		expect(selected(current)).toEqual(["r1"]);
		expect(current.logs.find((line) => line[1] === "instance_not_ready")?.[2]).toMatchObject({
			reason: "drift",
			cause: "permission_request",
		});
		current.wire.clock.advance(60_000);
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(current.statusReports().at(-1)).toMatchObject({ ready: false, reason: "drift" });
		current.agent.go();
		expect(await current.closed("r1")).toMatchObject({ outcome: "answered" });
		expect(current.posts("r1").map((post) => post.text)).toEqual(["went on"]);
		expect(current.closedLine("r1")).toMatchObject({ "declined.command": 1 });
		expect(current.agent.calls("session/cancel")).toHaveLength(0);
		await until(() => current.statusReports().at(-1)?.ready === true);
		expect(restart).toHaveBeenCalledTimes(1);
		expect(current.agent.pids).toHaveLength(2);
	});

	it("follows no `{ready: true}` when the restart's agent fails to start", async () => {
		rig = await AcpRig.start({
			pkg: pkgWith("command", { endTurn: false, declineOptionId: "r1" }),
		});
		const current = rig;
		await current.agent.behave("session/prompt", {
			steps: [permission(), { waitGo: true }, chunk("went on")],
		});
		await current.brief("r1");
		await until(() => current.statusReports().some((report) => report.reason === "drift"));
		current.agent.exitAtStart = true;
		current.agent.go();
		await current.closed("r1");
		await until(() => current.agent.pids.length === 2);
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(current.statusReports().at(-1)).toMatchObject({ ready: false, reason: "drift" });
	});

	it("reads `never` from a registered policy as from none", async () => {
		rig = await AcpRig.start({
			pkg: pkgWith("web", { endTurn: false, declineOptionId: "r1" }),
			client: { permissionPolicy: { approvals: () => "never" } },
		});
		const current = rig;
		await current.agent.behave("session/prompt", { steps: [permission(), chunk("on")] });
		await current.brief("r1");
		await current.closed("r1");
		expect(current.statusReports().some((report) => report.reason === "drift")).toBe(true);
	});

	it("never sends an option that persists anything", async () => {
		const cases: [
			ReturnType<HarnessPackage["answerUnexpectedRequest"]>,
			string | undefined,
			string,
		][] = [
			[{ endTurn: false, declineOptionId: "ra" }, undefined, "cancelled"],
			[{ endTurn: false, declineOptionId: "aa" }, undefined, "cancelled"],
			[{ endTurn: false, declineOptionId: "zz" }, undefined, "cancelled"],
			[{ endTurn: true }, "aa", "cancelled"],
			[{ endTurn: true }, "ra", "cancelled"],
		];
		for (const [answer, once, expected] of cases) {
			const current = await AcpRig.start({
				pkg: pkgWith(once === undefined ? "command" : "uffici_tool", answer, once),
			});
			rig = current;
			await current.agent.behave("session/prompt", { steps: [permission(), { waitCancel: {} }] });
			await current.brief("r1");
			await current.closed("r1");
			expect(selected(current)).toEqual([expected]);
			if (once !== undefined) expect(current.closedLine("r1")).toMatchObject({ "ended.other": 1 });
			await current.stop();
			rig = undefined;
		}
		// The one sender itself, whatever a caller hands it: an option that persists is never sent.
		rig = await AcpRig.start();
		const request = { sessionId: "s", toolCall: {}, options: OPTIONS };
		const sent: unknown[] = [];
		for (const optionId of ["aa", "ra", "zz", null, "a1", "r1"]) {
			rig.client.answerPermission({ request, resolve: (value) => sent.push(value) }, optionId);
		}
		const cancelled = { outcome: { outcome: "cancelled" } };
		expect(sent).toEqual([
			cancelled,
			cancelled,
			cancelled,
			cancelled,
			{ outcome: { outcome: "selected", optionId: "a1" } },
			{ outcome: { outcome: "selected", optionId: "r1" } },
		]);
	});

	it("answers two pending requests with one cancel, then both `cancelled`", async () => {
		rig = await AcpRig.start({ pkg: pkgWith("command", { endTurn: true }) });
		const current = rig;
		await current.agent.behave("session/prompt", { steps: [{ waitGo: true }, { waitCancel: {} }] });
		await current.brief("r1");
		await until(() => current.agent.calls("session/prompt").length === 1);
		const sessionId = current.agent.promptSession(0);
		for (const id of ["x1", "x2"]) {
			current.agent.send({
				jsonrpc: "2.0",
				id,
				method: "session/request_permission",
				params: { sessionId, toolCall: { toolCallId: id }, options: OPTIONS },
			});
		}
		await until(() => permissionAnswers(current).length === 2);
		current.agent.go();
		await current.closed("r1");
		expect(current.agent.calls("session/cancel")).toHaveLength(1);
		const order = cancelThenAnswer(current);
		expect(order.cancel).toBeLessThan(order.answer);
		expect(selected(current)).toEqual(["cancelled", "cancelled"]);
	});
});

describe("the permission seam under `ask`", () => {
	function policy(answer: HarnessRequestAnswer | undefined): HarnessRequestPolicy {
		return {
			approvals: () => "ask",
			...(answer === undefined ? {} : { ask: async () => answer }),
		};
	}

	it("declines an allow_once naming a reject_once option, and a decline, with no drift report", async () => {
		for (const answer of [
			{ answer: "allow_once", optionId: "r1" },
			{ answer: "allow_once", optionId: "aa" },
			{ answer: "decline" },
		] as HarnessRequestAnswer[]) {
			const current = await AcpRig.start({
				pkg: pkgWith("command", { endTurn: false, declineOptionId: "r1" }),
				client: { permissionPolicy: policy(answer) },
			});
			rig = current;
			await current.agent.behave("session/prompt", { steps: [permission(), chunk("on")] });
			await current.brief("r1");
			await current.closed("r1");
			expect(selected(current)).toEqual(["r1"]);
			expect(current.statusReports().some((report) => report.ready === false)).toBe(false);
			await current.stop();
			rig = undefined;
		}
	});

	it("ends the turn on `end_turn`, and on `unavailable` or no `ask`, with the kind's sentence", async () => {
		for (const [answer, row] of [
			[{ answer: "end_turn" }, "harness_request_ended"],
			[{ answer: "unavailable" }, "approvals_unavailable"],
			[undefined, "approvals_unavailable"],
		] as [HarnessRequestAnswer | undefined, string][]) {
			const current = await AcpRig.start({
				pkg: pkgWith("edit_outside", { endTurn: true }),
				client: { permissionPolicy: policy(answer) },
			});
			rig = current;
			await current.agent.behave("session/prompt", { steps: [permission(), { waitCancel: {} }] });
			await current.brief("r1");
			expect(await current.closed("r1")).toMatchObject({ outcome: "answered" });
			expect(current.posts("r1")[0]?.text).toBe(ENDED_REQUEST_SENTENCES.edit_outside);
			expect(current.closedLine("r1")).toMatchObject({ row });
			expect(selected(current)).toEqual(["cancelled"]);
			await current.stop();
			rig = undefined;
		}
	});

	it("relays: no sentence, and exactly one follow-up prompt carrying the relay in an `approval` part", async () => {
		rig = await AcpRig.start({
			pkg: pkgWith("command", { endTurn: true }),
			client: {
				permissionPolicy: policy({ answer: "end_turn", relay: "The person said: not now." }),
			},
		});
		await rig.agent.behave(
			"session/prompt",
			{ steps: [chunk("first"), permission(), { waitCancel: {} }] },
			true,
		);
		await rig.agent.behave("session/prompt", { steps: [chunk("second")] });
		await rig.brief("r1");
		expect(await rig.closed("r1")).toMatchObject({ outcome: "answered" });
		const prompts = rig.agent.calls("session/prompt");
		expect(prompts).toHaveLength(2);
		const text = JSON.stringify(prompts[1]?.params);
		expect(text).toContain("uffici-part:approval:");
		expect(text).toContain("The person said: not now.");
		expect(rig.posts("r1").map((post) => post.text)).toEqual(["first\n\nsecond"]);
	});

	it("says changed instructions again when the turn that carried them ended in a relay (#3765)", async () => {
		rig = await AcpRig.start({
			pkg: { ...pkgWith("command", { endTurn: true }), limitsHint: "OLD-MARKER" },
			client: {
				permissionPolicy: policy({ answer: "end_turn", relay: "The person said: not now." }),
			},
		});
		const current = rig;
		await current.brief("r1", { conversationId: "c1" });
		await current.closed("r1");
		(current.pkg as { limitsHint: string }).limitsHint = "NEW-MARKER";
		await current.client.restartAdapter({ boundMs: 300_000 });
		await current.agent.behave(
			"session/prompt",
			{ steps: [permission(), { waitCancel: {} }] },
			true,
		);
		for (const id of ["r2", "r3"]) {
			await current.brief(id, { conversationId: "c1" });
			await current.closed(id);
		}
		// r1, r2 (cancelled for the relay), the relay prompt, r3.
		const said = current.agent
			.calls("session/prompt")
			.map((call) => JSON.stringify(call.params).includes("uffici-part:context_change:"));
		expect(said).toEqual([false, true, false, true]);
	});

	/** A rig whose policy allows once, whose package records each start's settings, and whose drift check the test can make throw. */
	async function y4Rig(
		answer: HarnessRequestAnswer,
		unexpected: ReturnType<HarnessPackage["answerUnexpectedRequest"]> = { endTurn: true },
	) {
		const persistKept = vi.fn(async () => {});
		let revision = 0;
		const settings = { forStart: () => ({ model: `m${++revision}` }), persistKept };
		const started: unknown[] = [];
		const drift = { throws: false };
		const failStart = { throws: false };
		let agent!: AcpRig["agent"];
		const current = await AcpRig.start({
			agentSetup: (scripted) => {
				agent = scripted;
			},
			pkg: {
				...pkgWith("command", unexpected),
				start: async (_instance, _env, values) => {
					if (failStart.throws) throw new Error("start failed");
					started.push(values);
					return agent.command();
				},
				detectDrift: async () => {
					if (drift.throws) throw new Error("home changed");
					return [];
				},
			},
			client: { permissionPolicy: policy(answer), settings },
		});
		return {
			current,
			persistKept,
			started,
			drift,
			failStart,
			restart: vi.spyOn(current.client, "restartAdapter"),
		};
	}

	it("rebuilds the instance after an approved command (Y4)", async () => {
		const { current, persistKept, started, restart } = await y4Rig({
			answer: "allow_once",
			optionId: "a1",
		});
		rig = current;
		await current.agent.behave(
			"session/prompt",
			{ steps: [permission(), { waitGo: true }, chunk("ran it")] },
			true,
		);
		await current.agent.behave("session/prompt", { steps: [chunk("other")] });
		await current.brief("r1", { conversationId: "c1" });
		await until(() => selected(current).length === 1);
		expect(selected(current)).toEqual(["a1"]);
		current.agent.spawnChild();
		await until(() => current.agent.children.length === 1);
		const child = current.agent.children[0] as number;
		// A brief for another conversation waits: no open while the rebuild is owed.
		await current.brief("r2", { conversationId: "c2" });
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(current.agent.calls("session/prompt")).toHaveLength(1);
		current.agent.go();
		await current.closed("r1");
		await current.closed("r2");
		expect(restart).toHaveBeenCalledTimes(1);
		expect(restart.mock.calls[0]?.[0]).toMatchObject({ killProcessGroup: true });
		expect(persistKept).toHaveBeenCalledTimes(1);
		// Each start built from the settings in force at that start.
		expect(started).toEqual([{ model: "m1" }, { model: "m2" }]);
		expect(current.agent.pids).toHaveLength(2);
		// The group kill reached the child; it is gone once reaped (#3728).
		await until(() => !alive(child));
	});

	it("reports drift, held, when the rebuild's start finds the home changed (Y4)", async () => {
		const { current, drift } = await y4Rig({ answer: "allow_once", optionId: "a1" });
		rig = current;
		await current.agent.behave(
			"session/prompt",
			{ steps: [permission(), { waitGo: true }, chunk("ran it")] },
			true,
		);
		await current.brief("r1", { conversationId: "c1" });
		await until(() => selected(current).length === 1);
		drift.throws = true;
		current.agent.go();
		await current.closed("r1");
		await until(() =>
			current.statusReports().some((report) => report.ready === false && report.reason === "drift"),
		);
		expect(current.logs.find((line) => line[1] === "instance_not_ready")?.[2]).toMatchObject({
			reason: "drift",
			cause: "home",
		});
		expect(current.agent.pids).toHaveLength(1);
		expect(current.client.readiness.isHeld).toBe(true);
		const readyBefore = current.readies();
		// Still failing at the minute's re-check: still held, still not ready.
		current.wire.clock.advance(60_000);
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(current.client.readiness.isHeld).toBe(true);
		expect(current.readies()).toBe(readyBefore);
		// Ready again only once a later restart's checks pass.
		drift.throws = false;
		current.wire.clock.advance(60_000);
		await until(() => current.client.readiness.reason === undefined);
		// The ready report reaches the wire after readiness clears: wait for the report itself.
		await until(() => current.statusReports().at(-1)?.ready === true);
		expect(current.agent.pids).toHaveLength(2);
		expect(current.statusReports().at(-1)).toEqual({ ready: true });
	});

	it("reports a standing drift when the rebuild's start fails with no reason (Y4)", async () => {
		const { current, failStart } = await y4Rig({ answer: "allow_once", optionId: "a1" });
		rig = current;
		await current.agent.behave(
			"session/prompt",
			{ steps: [permission(), { waitGo: true }, chunk("ran it")] },
			true,
		);
		await current.brief("r1", { conversationId: "c1" });
		await until(() => selected(current).length === 1);
		failStart.throws = true;
		current.agent.go();
		await current.closed("r1");
		await until(() => current.client.readiness.reason === "drift");
		expect(current.client.readiness.isHeld).toBe(true);
		expect(current.logs.find((line) => line[1] === "instance_not_ready")?.[2]).toMatchObject({
			reason: "drift",
			cause: "home",
		});
	});

	it("rebuilds nothing and signals no process group without an allow_once (Y4)", async () => {
		const { current, restart, started } = await y4Rig(
			{ answer: "decline" },
			{ endTurn: false, declineOptionId: "r1" },
		);
		rig = current;
		const kill = vi.spyOn(process, "kill");
		await current.agent.behave("session/prompt", {
			steps: [permission(), chunk("went on")],
		});
		await current.brief("r1", { conversationId: "c1" });
		await current.closed("r1");
		expect(selected(current)).toEqual(["r1"]);
		expect(restart).not.toHaveBeenCalled();
		expect(kill.mock.calls.filter((call) => (call[0] as number) < 0)).toEqual([]);
		expect(started).toHaveLength(1);
		kill.mockRestore();
	});
});
