import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { JsonRpcConnection } from "../src/acp/jsonrpc.ts";
import { InstanceNotReady, type TurnOutcome } from "../src/harness-package.ts";
import { OUTCOMES } from "../src/outcomes.ts";
import { SESSION_MAP_FILE } from "../src/sessions/store.ts";
import { AcpRig, type AcpRigOptions, until } from "./support/acp-rig.ts";
import { golden } from "./support/companion-stand-in.ts";

let rig: AcpRig | undefined;
afterEach(async () => {
	vi.restoreAllMocks();
	await rig?.stop();
	rig = undefined;
});

/** Records every ACP request and notification the client sends into the package's call log. */
async function traced(options: AcpRigOptions = {}): Promise<AcpRig> {
	const log: string[] = [];
	const request = JsonRpcConnection.prototype.request;
	const notify = JsonRpcConnection.prototype.notify;
	vi.spyOn(JsonRpcConnection.prototype, "request").mockImplementation(function (
		this: JsonRpcConnection,
		method,
		params,
	) {
		log.push(`acp:${method}`);
		return request.call(this, method, params);
	});
	vi.spyOn(JsonRpcConnection.prototype, "notify").mockImplementation(function (
		this: JsonRpcConnection,
		method,
		params,
	) {
		log.push(`acp:${method}`);
		notify.call(this, method, params);
	});
	const current = await AcpRig.start(options);
	const calls = current.calls;
	const push = calls.push.bind(calls);
	calls.length = 0;
	// One log: the package's members and the ACP calls, in the order the client made them.
	calls.push = (...items: string[]) => {
		for (const item of items) log.push(`pkg:${item}`);
		return push(...items);
	};
	log.length = 0;
	(current as unknown as { trace: string[] }).trace = log;
	return current;
}

function trace(current: AcpRig, keep: readonly string[]): string[] {
	return (current as unknown as { trace: string[] }).trace.filter((entry) => keep.includes(entry));
}

async function idleClose(current: AcpRig, closes: number): Promise<void> {
	current.wire.clock.advance(31 * 60_000);
	await until(() => current.agent.calls("session/close").length === closes);
}

const sessionOf = (current: AcpRig, conversationId: string) =>
	current.store.get(conversationId)?.sessionId;

describe("which session takes a brief", () => {
	it("never resumes on resetSession: the old session is closed and removed, the turn is fresh", async () => {
		const removed: string[] = [];
		rig = await AcpRig.start({ pkg: { removeSession: async (id) => void removed.push(id) } });
		const restart = vi.spyOn(rig.client, "restartAdapter");
		await rig.brief("r1", { conversationId: "c1" });
		await rig.closed("r1");
		const old = sessionOf(rig, "c1");
		await rig.brief("r2", { conversationId: "c1", resetSession: false });
		await rig.closed("r2");
		expect(rig.ack("r2")[0]).toMatchObject({ outcome: "accepted", session: "resumed" });
		await rig.brief("r3", { conversationId: "c1", resetSession: true });
		await rig.closed("r3");
		expect(rig.ack("r3")[0]).toMatchObject({ outcome: "accepted", session: "fresh" });
		await until(() => removed.length === 1);
		expect(removed).toEqual([old]);
		expect(restart).toHaveBeenCalledTimes(1);
		expect(rig.agent.calls("session/resume")).toHaveLength(0);
		expect(
			rig.agent
				.calls("session/close")
				.map((call) => (call.params as { sessionId: string }).sessionId),
		).toContain(old);
		expect(rig.agent.calls("session/new")).toHaveLength(2);
		expect(sessionOf(rig, "c1")).not.toBe(old);
		await until(() => rig?.store.owed().length === 0);
	});

	it("abandons an open that has not answered 25 seconds after its brief: one ack, fresh, a new session", async () => {
		rig = await AcpRig.start();
		const current = rig;
		await current.brief("r1", { conversationId: "c1" });
		await current.closed("r1");
		await idleClose(current, 1);
		await current.agent.behave("session/resume", { hang: true }, true);
		await current.brief("r2", { conversationId: "c1" });
		await until(() => current.agent.calls("session/resume").length === 1);
		current.wire.clock.advance(25_000);
		await current.closed("r2");
		expect(current.ack("r2")).toHaveLength(1);
		expect(current.ack("r2")[0]).toMatchObject({ session: "fresh" });
		expect(current.agent.calls("session/new")).toHaveLength(2);
		const first = current.sentFor("r2").find((frame) => frame.type !== "call");
		expect(first?.type).toBe("ack");
	});

	it("keeps the new session's answer when the abandoned open answers late, mid-turn", async () => {
		rig = await AcpRig.start();
		const current = rig;
		await current.brief("r1", { conversationId: "c1" });
		await current.closed("r1");
		await idleClose(current, 1);
		await current.agent.behave("session/resume", { manual: true }, true);
		await current.agent.behave("session/prompt", { manual: true }, true);
		await current.brief("r2", { conversationId: "c1" });
		await until(() => current.agent.calls("session/resume").length === 1);
		current.wire.clock.advance(25_000);
		await until(() => current.agent.calls("session/prompt").length === 2);
		const late = current.agent.calls("session/resume")[0];
		const prompt = current.agent.calls("session/prompt")[1];
		current.agent.send({ jsonrpc: "2.0", id: late?.id, result: {} });
		await until(() => current.agent.calls("session/close").length === 2);
		current.agent.send({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId: (prompt?.params as { sessionId: string } | undefined)?.sessionId,
				update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "kept" } },
			},
		});
		current.agent.send({ jsonrpc: "2.0", id: prompt?.id, result: { stopReason: "end_turn" } });
		expect(await current.closed("r2")).toMatchObject({ outcome: "answered" });
		expect(current.posts("r2").map((post) => post.text)).toEqual(["kept"]);
	});

	/** r1 is stopped while its open hangs, and r2 arrives: the late answer is the test's to send. */
	async function stoppedMidOpen(current: AcpRig, method: "session/new" | "session/resume") {
		await current.agent.behave(method, { manual: true }, true);
		const before = current.agent.calls(method).length;
		await current.brief("r1", { conversationId: "c1" });
		await until(() => current.agent.calls(method).length > before);
		const late = current.agent.calls(method).at(-1);
		current.wire.standIn.send({ v: 1, type: "cancel", requestId: "r1", reason: "stopped" });
		await until(() => current.closedLine("r1") !== undefined);
		return late?.id;
	}

	it("waits for a stopped request's open and uses its session: one resume, never two (#3767)", async () => {
		rig = await AcpRig.start();
		const current = rig;
		await current.brief("r0", { conversationId: "c1" });
		await current.closed("r0");
		const old = sessionOf(current, "c1");
		await idleClose(current, 1);
		const id = await stoppedMidOpen(current, "session/resume");
		await current.brief("r2", { conversationId: "c1" });
		current.agent.send({ jsonrpc: "2.0", id, result: {} });
		expect(await current.closed("r2")).toMatchObject({ outcome: expect.any(String) });
		expect(current.agent.calls("session/resume")).toHaveLength(1);
		expect(current.agent.calls("session/new")).toHaveLength(1);
		expect(current.agent.promptSession(1)).toBe(old);
	});

	const OPENER = (golden("opener") as { entries: unknown[] }).entries;

	for (const stopped of ["mid-open", "waiting for the opener"] as const) {
		for (const then of ["open", "idle-closed", "restarted"] as const) {
			it(`removes nothing for a request stopped ${stopped}, and asks for the history next (${then}, #3767)`, async () => {
				const removeSession = vi.fn(async () => undefined);
				const alignSession = vi.fn(async () => undefined);
				rig = await AcpRig.start({ pkg: { removeSession, alignSession } });
				const current = rig;
				// Another conversation, whose session the stop must not cost.
				await current.brief("other", { conversationId: "c9" });
				await current.closed("other");
				const restart = vi.spyOn(current.client, "restartAdapter");
				if (stopped === "mid-open") {
					const id = await stoppedMidOpen(current, "session/new");
					current.agent.send({ jsonrpc: "2.0", id, result: { sessionId: "unused" } });
					await until(() => alignSession.mock.calls.length === 2);
				} else {
					current.openers.set("r1", undefined);
					await current.brief("r1", { conversationId: "c1" });
					await until(() => current.ack("r1").length === 1);
					// The ack comes before the session opens: without this wait a restart can end
					// the old process before it reads this open, and one session/new goes missing.
					await until(() => alignSession.mock.calls.length === 2);
					current.wire.standIn.send({
						v: 1,
						type: "cancel",
						requestId: "r1",
						reason: "stopped",
					});
					await until(() => current.closedLine("r1") !== undefined);
				}
				expect(current.store.get("c1")).toBeUndefined();
				if (then === "idle-closed") await idleClose(current, 2);
				expect(restart).not.toHaveBeenCalled();
				if (then === "restarted") await current.client.restartAdapter({ boundMs: 300_000 });
				current.openers.set("r2", OPENER);
				await current.brief("r2", { conversationId: "c1" });
				await current.closed("r2");
				expect(current.ack("r2")).toMatchObject([{ session: "fresh" }]);
				expect(JSON.stringify(current.agent.calls("session/prompt")[1]?.params)).toContain(
					"Can you check the Lisbon invoice?",
				);
				expect(current.agent.calls("session/resume")).toHaveLength(0);
				expect(current.agent.calls("session/new")).toHaveLength(then === "open" ? 2 : 3);
				expect(removeSession).not.toHaveBeenCalled();
				expect(current.store.owed()).toEqual([]);
				expect(current.store.get("c9")).toBeDefined();
			});
		}
	}

	for (const how of ["stop", "deadline"] as const) {
		it(`sends no prompt after a ${how} that came while the prompt waited to be sent (#3769)`, async () => {
			let checks = 0;
			let release: (() => void) | undefined;
			const confirmMode = async () => {
				checks += 1;
				// The first check is the open's; the second is the prompt's own.
				if (checks === 2) await new Promise<void>((resolve) => (release = resolve));
				return { confirmed: true };
			};
			rig = await AcpRig.start({ pkg: { confirmMode } });
			const current = rig;
			await current.brief("r1", { conversationId: "c1", ms: 60_000 });
			await until(() => release !== undefined);
			if (how === "stop") {
				current.wire.standIn.send({ v: 1, type: "cancel", requestId: "r1", reason: "stopped" });
			} else current.wire.clock.advance(60_000);
			await until(() => current.closedLine("r1") !== undefined);
			release?.();
			// The conversation's next brief runs only after r1's turn ended.
			await current.brief("r2", { conversationId: "c1" });
			await current.closed("r2");
			expect(current.closedLine("r1")).toMatchObject({
				row: how === "stop" ? "cancelled" : "deadline",
			});
			expect(current.agent.calls("session/prompt")).toHaveLength(1);
			expect(current.ack("r2")).toMatchObject([{ session: "fresh" }]);
		});
	}

	it("asks for the history when the stopped request's resume fails and it opened a new session (#3767)", async () => {
		rig = await AcpRig.start();
		const current = rig;
		await current.brief("r0", { conversationId: "c1" });
		await current.closed("r0");
		await idleClose(current, 1);
		const id = await stoppedMidOpen(current, "session/resume");
		current.openers.set("r2", OPENER);
		await current.brief("r2", { conversationId: "c1" });
		current.agent.send({ jsonrpc: "2.0", id, error: { code: -32603, message: "x" } });
		await current.closed("r2");
		expect(current.ack("r2")).toMatchObject([{ session: "fresh" }]);
		expect(JSON.stringify(current.agent.calls("session/prompt")[1]?.params)).toContain(
			"Can you check the Lisbon invoice?",
		);
	});

	for (const method of ["session/new", "session/resume"] as const) {
		it(`drops a stopped request's ${method} that answers after the next brief opened a new session (#3767)`, async () => {
			rig = await AcpRig.start();
			const current = rig;
			if (method === "session/resume") {
				await current.brief("r0", { conversationId: "c1" });
				await current.closed("r0");
				await idleClose(current, 1);
			}
			const prompts = current.agent.calls("session/prompt").length;
			const closes = current.agent.calls("session/close").length;
			const id = await stoppedMidOpen(current, method);
			await current.agent.behave("session/prompt", { manual: true }, true);
			await current.brief("r2", { conversationId: "c1" });
			current.wire.clock.advance(25_000);
			await until(() => current.agent.calls("session/prompt").length === prompts + 1);
			const owe = vi.spyOn(current.store, "owe");
			const kept = current.agent.promptSession(prompts);
			current.agent.send({ jsonrpc: "2.0", id, result: { sessionId: "late" } });
			await until(() => current.agent.calls("session/close").length === closes + 1);
			current.agent.send({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId: kept,
					update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "kept" } },
				},
			});
			const prompt = current.agent.calls("session/prompt")[prompts];
			current.agent.send({ jsonrpc: "2.0", id: prompt?.id, result: { stopReason: "end_turn" } });
			expect(await current.closed("r2")).toMatchObject({ outcome: "answered" });
			expect(current.posts("r2").map((post) => post.text)).toEqual(["kept"]);
			expect(sessionOf(current, "c1")).toBe(kept);
			// A removal may cost every conversation its session: never for one nobody prompted.
			expect(owe).toHaveBeenCalledTimes(method === "session/new" ? 0 : 1);
		});
	}

	it("keeps the map on a sign-in failure of a resume, reports it, and resumes once ready again", async () => {
		const removed: string[] = [];
		rig = await AcpRig.start({
			pkg: {
				removeSession: async (id) => void removed.push(id),
				classifyFailure: (turn: TurnOutcome) => ("error" in turn ? "sign_in_expired" : null),
			},
		});
		const current = rig;
		await current.brief("r1", { conversationId: "c1" });
		await current.closed("r1");
		const old = sessionOf(current, "c1");
		await idleClose(current, 1);
		await current.agent.behave(
			"session/resume",
			{ error: { code: -32000, message: "auth required" } },
			true,
		);
		await current.brief("r2", { conversationId: "c1" });
		expect(await current.closed("r2")).toMatchObject({
			outcome: "error",
			errorClass: "harness_error",
		});
		expect(current.posts("r2")[0]?.text).toBe(OUTCOMES.sign_in_expired.sentence);
		await until(() =>
			current.statusReports().some((report) => report.reason === "sign_in_required"),
		);
		expect(removed).toEqual([]);
		expect(sessionOf(current, "c1")).toBe(old);
		await current.brief("r3", { conversationId: "c1" });
		await current.closed("r3");
		expect(current.closedLine("r3")).toMatchObject({ row: "not_signed_in", opens: 0 });
		current.wire.clock.advance(60_000);
		await until(() => current.statusReports().at(-1)?.ready === true);
		await current.brief("r4", { conversationId: "c1" });
		await current.closed("r4");
		expect(current.agent.calls("session/resume")).toHaveLength(2);
		expect(current.ack("r4")[0]).toMatchObject({ session: "resumed" });
	});

	it("starts fresh after a resume that errors otherwise, removing the old session through a restart", async () => {
		const removed: string[] = [];
		const keptAt: string[][] = [];
		rig = await AcpRig.start({
			pkg: {
				removeSession: async (id, _instance, kept) => {
					removed.push(id);
					keptAt.push([...kept]);
				},
			},
		});
		const current = rig;
		const restart = vi.spyOn(current.client, "restartAdapter");
		await current.brief("r1", { conversationId: "c1" });
		await current.closed("r1");
		const old = sessionOf(current, "c1");
		await idleClose(current, 1);
		await current.agent.behave(
			"session/resume",
			{ error: { code: -32603, message: "no rollout found" } },
			true,
		);
		await current.brief("r2", { conversationId: "c1" });
		await current.closed("r2");
		expect(current.ack("r2")[0]).toMatchObject({ session: "fresh" });
		await until(() => removed.length === 1);
		expect(removed).toEqual([old]);
		// #3980: the conversation's new session is named as kept, never the one removed.
		expect(keptAt).toEqual([[sessionOf(current, "c1")]]);
		expect(sessionOf(current, "c1")).not.toBe(old);
		expect(restart).toHaveBeenCalledTimes(1);
	});
});

describe("a release", () => {
	it("with no open request closes and removes the session, and the next brief is new", async () => {
		const removed: string[] = [];
		const keptAt: string[][] = [];
		rig = await AcpRig.start({
			pkg: {
				removeSession: async (id, _instance, kept) => {
					removed.push(id);
					keptAt.push([...kept]);
				},
			},
		});
		const current = rig;
		await current.brief("r1", { conversationId: "c1" });
		await current.closed("r1");
		const old = sessionOf(current, "c1");
		current.wire.standIn.send({
			v: 1,
			type: "release",
			conversationId: "c1",
			reason: "pass_ended",
		});
		await until(() => removed.length === 1);
		expect(removed).toEqual([old]);
		// #3980: a released conversation keeps no session, so the package removes it whole.
		expect(keptAt).toEqual([[]]);
		expect(current.agent.calls("session/close")).toHaveLength(1);
		await until(() => current.store.owed().length === 0);
		expect(current.store.get("c1")).toBeUndefined();
		await current.brief("r2", { conversationId: "c1" });
		await current.closed("r2");
		expect(current.ack("r2")[0]).toMatchObject({ session: "fresh" });
		expect(current.agent.calls("session/resume")).toHaveLength(0);
	});

	it("with an open request touches nothing and is counted", async () => {
		const removed: string[] = [];
		rig = await AcpRig.start({ pkg: { removeSession: async (id) => void removed.push(id) } });
		const current = rig;
		await current.agent.behave("session/prompt", {
			steps: [
				{ waitGo: true },
				{ update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } },
			],
		});
		await current.brief("r1", { conversationId: "c1" });
		await until(() => current.agent.calls("session/prompt").length === 1);
		current.wire.standIn.send({ v: 1, type: "release", conversationId: "c1", reason: "archived" });
		await until(() => current.client.counts.get("releasesLeftToOpenRequest") === 1);
		current.agent.go();
		expect(await current.closed("r1")).toMatchObject({ outcome: "answered" });
		expect(removed).toEqual([]);
		expect(current.agent.calls("session/close")).toHaveLength(0);
	});

	it("leaves an owed entry that is never resumed when the removal throws or the restart does not start", async () => {
		let throws = true;
		rig = await AcpRig.start({
			pkg: {
				removeSession: async () => {
					if (throws) throw new Error("cannot");
				},
			},
		});
		const current = rig;
		await current.brief("r1", { conversationId: "c1" });
		await current.closed("r1");
		const old = sessionOf(current, "c1") as string;
		current.wire.standIn.send({ v: 1, type: "release", conversationId: "c1", reason: "deleted" });
		await until(() => current.agent.pids.length === 2);
		await until(() => current.client.counts.get("sessionRemovalsOwed") >= 1);
		expect(current.store.owed()).toEqual([old]);
		await current.brief("r2", { conversationId: "c1" });
		await current.closed("r2");
		expect(current.agent.calls("session/resume")).toHaveLength(0);
		throws = false;
		current.agent.exitAtStart = true;
		current.wire.standIn.send({ v: 1, type: "release", conversationId: "c1", reason: "deleted" });
		await until(() => current.agent.pids.length === 3);
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(current.store.owed()).toContain(old);
	});
});

describe("the checks around every open and prompt", () => {
	it("orders prepareFolder, the open, confirmMode, alignSession, beforeFirstPrompt and the prompt", async () => {
		rig = await traced();
		const current = rig;
		await current.brief("r1", { conversationId: "c1" });
		await current.closed("r1");
		const keep = [
			"pkg:prepareFolder",
			"pkg:confirmMode",
			"pkg:alignSession",
			"pkg:beforeFirstPrompt",
			"pkg:checkBeforePrompt",
			"acp:session/new",
			"acp:session/resume",
			"acp:session/prompt",
		];
		expect(trace(current, keep)).toEqual([
			"pkg:prepareFolder",
			"acp:session/new",
			"pkg:confirmMode",
			"pkg:alignSession",
			"pkg:checkBeforePrompt",
			"pkg:beforeFirstPrompt",
			"pkg:prepareFolder",
			"pkg:confirmMode",
			"acp:session/prompt",
		]);
		await idleClose(current, 1);
		(current as unknown as { trace: string[] }).trace.length = 0;
		await current.brief("r2", { conversationId: "c1" });
		await current.closed("r2");
		expect(trace(current, keep)).toEqual([
			"pkg:prepareFolder",
			"acp:session/resume",
			"pkg:confirmMode",
			"pkg:alignSession",
			"pkg:checkBeforePrompt",
			"pkg:prepareFolder",
			"pkg:confirmMode",
			"acp:session/prompt",
		]);
		expect(current.agent.calls("session/set_mode")).toHaveLength(0);
	});

	it("refuses a session whose mode is not confirmed before a prompt, and starts fresh next time", async () => {
		let answers = [true, false];
		rig = await AcpRig.start({
			pkg: { confirmMode: async () => ({ confirmed: answers.shift() ?? true }) },
		});
		const current = rig;
		await current.brief("r1", { conversationId: "c1" });
		expect(await current.closed("r1")).toMatchObject({
			outcome: "error",
			errorClass: "harness_error",
		});
		expect(current.posts("r1")[0]?.text).toBe(OUTCOMES.mode_not_confirmed.sentence);
		expect(current.agent.calls("session/prompt")).toHaveLength(0);
		expect(current.agent.calls("session/close")).toHaveLength(1);
		await until(() => current.statusReports().some((report) => report.reason === "mode_refused"));
		current.wire.clock.advance(60_000);
		await until(() => current.statusReports().at(-1)?.ready === true);
		answers = [];
		await current.brief("r2", { conversationId: "c1" });
		await current.closed("r2");
		// Never prompted, so it holds no history: the next brief asks for it, not a resume (#3767).
		expect(current.ack("r2")).toMatchObject([{ session: "fresh" }]);
		expect(current.agent.calls("session/resume")).toHaveLength(0);
		expect(current.agent.calls("session/new")).toHaveLength(2);
		expect(current.agent.calls("session/prompt")).toHaveLength(1);
	});

	it("opens nothing when prepareFolder throws before an open, prompts nothing when it throws before a prompt", async () => {
		let throwAt = 1;
		let count = 0;
		rig = await AcpRig.start({
			pkg: {
				prepareFolder: async () => {
					count += 1;
					if (count === throwAt) throw new Error("planted link");
					return { removed: 2 };
				},
			},
		});
		const current = rig;
		await current.brief("r1", { conversationId: "c1" });
		await current.closed("r1");
		expect(current.closedLine("r1")).toMatchObject({ row: "drift" });
		expect(current.agent.calls("session/new")).toHaveLength(0);
		await until(() =>
			current.logs.some((line) => line[1] === "instance_not_ready" && line[2].cause === "folder"),
		);
		current.wire.clock.advance(60_000);
		await until(() => current.statusReports().at(-1)?.ready === true);
		throwAt = count + 2;
		await current.brief("r2", { conversationId: "c1" });
		await current.closed("r2");
		expect(current.agent.calls("session/new")).toHaveLength(1);
		expect(current.agent.calls("session/prompt")).toHaveLength(0);
		current.wire.clock.advance(60_000);
		await until(() => current.statusReports().at(-1)?.ready === true);
		throwAt = -1;
		await current.brief("r3", { conversationId: "c1" });
		await current.closed("r3");
		expect(current.closedLine("r3")).toMatchObject({ folderEntriesRemoved: 2 });
		expect(current.agent.calls("session/prompt")).toHaveLength(1);
	});

	it("refuses a session whose beforeFirstPrompt throws, with its own reason", async () => {
		rig = await AcpRig.start({
			pkg: {
				beforeFirstPrompt: async () => {
					throw new InstanceNotReady("machine_policy");
				},
			},
		});
		const current = rig;
		await current.brief("r1");
		await current.closed("r1");
		expect(current.closedLine("r1")).toMatchObject({ row: "machine_policy" });
		expect(current.agent.calls("session/prompt")).toHaveLength(0);
		await until(() => current.statusReports().some((report) => report.reason === "machine_policy"));
	});

	it("restarts before the prompt when checkBeforePrompt asks, and runs every open check again", async () => {
		let restartAsked = true;
		rig = await traced({
			pkg: {
				checkBeforePrompt: async () => {
					const restart = restartAsked;
					restartAsked = false;
					return { restart };
				},
			},
		});
		const current = rig;
		const restart = vi.spyOn(current.client, "restartAdapter");
		await current.brief("r1", { conversationId: "c1" });
		await current.closed("r1");
		expect(restart).toHaveBeenCalledTimes(1);
		expect(current.agent.pids).toHaveLength(2);
		const keep = [
			"pkg:confirmMode",
			"pkg:alignSession",
			"acp:session/new",
			"acp:session/resume",
			"acp:session/prompt",
		];
		expect(trace(current, keep)).toEqual([
			"acp:session/new",
			"pkg:confirmMode",
			"pkg:alignSession",
			// Never prompted, so the restarted adapter has nothing to resume (#3767).
			"acp:session/new",
			"pkg:confirmMode",
			"pkg:alignSession",
			"pkg:confirmMode",
			"acp:session/prompt",
		]);
	});

	it("closes and reopens a session before the prompt when reopenBeforePrompt asks, the adapter left running", async () => {
		const asked: string[] = [];
		let reopen = false;
		rig = await traced({
			pkg: {
				reopenBeforePrompt: (session) => {
					asked.push(session.sessionId);
					const answer = reopen;
					reopen = false;
					return answer;
				},
			},
		});
		const current = rig;
		const restart = vi.spyOn(current.client, "restartAdapter");
		await current.brief("r1", { conversationId: "c1" });
		await current.closed("r1");
		const first = sessionOf(current, "c1");
		reopen = true;
		await current.brief("r2", { conversationId: "c1" });
		await current.closed("r2");
		expect(restart).not.toHaveBeenCalled();
		expect(current.agent.pids).toHaveLength(1);
		expect(asked.length).toBeGreaterThanOrEqual(3);
		const keep = [
			"pkg:alignSession",
			"acp:session/new",
			"acp:session/resume",
			"acp:session/load",
			"acp:session/close",
			"acp:session/prompt",
		];
		const second = trace(current, keep).slice(
			trace(current, keep).indexOf("acp:session/prompt") + 1,
		);
		// The second brief's open session is closed BEFORE any prompt, then opened again by its history.
		expect(second).toEqual([
			"acp:session/close",
			expect.stringMatching(/^acp:session\/(resume|load)$/),
			"pkg:alignSession",
			"acp:session/prompt",
		]);
		expect(sessionOf(current, "c1")).toBe(first);
		expect(current.ack("r2")[0]).toMatchObject({ outcome: "accepted" });
	});

	it("logs each changed entry by key, index and reason — never a path — before the restart", async () => {
		let first = true;
		rig = await AcpRig.start({
			pkg: {
				checkBeforePrompt: async () => {
					if (!first) return { restart: false };
					first = false;
					return {
						restart: true,
						changed: [
							{ key: "sandbox.extraReadFolders", index: 2, reason: "moved" },
							{ key: "sandbox.extraWriteFolders", index: 0, reason: "missing" },
						],
					};
				},
			},
		});
		const current = rig;
		await current.brief("r1", { conversationId: "c1" });
		await current.closed("r1");
		const lines = current.logs.filter((line) => line[1] === "acp.settings_entry_changed");
		expect(lines.map((line) => [line[0], line[2]])).toEqual([
			[
				"warn",
				{
					event: "acp.settings_entry_changed",
					key: "sandbox.extraReadFolders",
					index: 2,
					reason: "moved",
				},
			],
			[
				"warn",
				{
					event: "acp.settings_entry_changed",
					key: "sandbox.extraWriteFolders",
					index: 0,
					reason: "missing",
				},
			],
		]);
	});

	it("ends with the drift row when checkBeforePrompt's restart does not start", async () => {
		rig = await AcpRig.start({ pkg: { checkBeforePrompt: async () => ({ restart: true }) } });
		const current = rig;
		current.agent.exitAtStart = true;
		await current.brief("r1", { conversationId: "c1" });
		await current.closed("r1");
		expect(current.closedLine("r1")).toMatchObject({ row: "drift" });
		await until(() => current.statusReports().some((report) => report.reason === "drift"));
	});
});

describe("open sessions", () => {
	it("closes the longest idle for a fourth conversation, and refuses one when every session is in a prompt", async () => {
		rig = await AcpRig.start({ pkg: { maxOpenSessions: 3 } });
		const current = rig;
		for (const id of ["a", "b", "c"]) {
			await current.brief(id, { conversationId: id });
			await current.closed(id);
		}
		await current.brief("d", { conversationId: "d" });
		await current.closed("d");
		expect(
			current.agent
				.calls("session/close")
				.map((call) => (call.params as { sessionId: string }).sessionId),
		).toEqual([sessionOf(current, "a")]);
		await current.agent.behave("session/prompt", { steps: [{ waitGo: true }] });
		for (const id of ["b2", "c2", "d2"])
			await current.brief(id, { conversationId: id.slice(0, 1) });
		await until(() => current.agent.calls("session/prompt").length === 7);
		await current.brief("e", { conversationId: "e" });
		await current.closed("e");
		expect(current.closedLine("e")).toMatchObject({ row: "too_many_sessions" });
		current.agent.go();
	});

	it("keeps 32 sessions open at 32", async () => {
		rig = await AcpRig.start({ pkg: { maxOpenSessions: 32 } });
		for (let index = 0; index < 32; index += 1) {
			await rig.brief(`r${index}`, { conversationId: `c${index}` });
			await rig.closed(`r${index}`);
		}
		expect(rig.agent.calls("session/close")).toHaveLength(0);
		expect(rig.agent.calls("session/new")).toHaveLength(32);
	});
});

describe("the session map", () => {
	it("starts fresh from a corrupt map, losing only resumption", async () => {
		rig = await AcpRig.start({
			noBoot: true,
		});
		const dataDir = rig.wire.standIn.env().UFFICI_PLUGIN_DATA as string;
		mkdirSync(dataDir, { recursive: true });
		writeFileSync(join(dataDir, SESSION_MAP_FILE), "{not json");
		await rig.stop();
		rig = await AcpRig.start({ agentSetup: () => undefined });
		const fresh = rig;
		writeFileSync(
			join(fresh.wire.standIn.env().UFFICI_PLUGIN_DATA as string, SESSION_MAP_FILE),
			"{not json",
		);
		const { SessionStore } = await import("../src/sessions/store.ts");
		const store = new SessionStore(fresh.wire.standIn.env().UFFICI_PLUGIN_DATA as string);
		expect(store.startedFresh).toBe(true);
		expect(store.all()).toEqual([]);
		await fresh.brief("r1");
		expect(await fresh.closed("r1")).toMatchObject({ outcome: "answered" });
	});

	it("ends a request with the disk full row when the map cannot be written", async () => {
		rig = await AcpRig.start({
			storeIo: {
				read: () => {
					throw new Error("absent");
				},
				write: () => {
					throw Object.assign(new Error("full"), { code: "ENOSPC" });
				},
				rename: () => undefined,
			},
		});
		await rig.brief("r1");
		expect(await rig.closed("r1")).toMatchObject({ outcome: "error", errorClass: "internal" });
		expect(rig.posts("r1")[0]?.text).toBe(OUTCOMES.disk_full.sentence);
	});
});
