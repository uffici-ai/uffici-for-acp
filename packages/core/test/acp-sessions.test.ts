import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { JsonRpcConnection } from "../src/acp/jsonrpc.ts";
import { InstanceNotReady, type TurnOutcome } from "../src/harness-package.ts";
import { OUTCOMES } from "../src/outcomes.ts";
import { SESSION_MAP_FILE } from "../src/sessions/store.ts";
import { AcpRig, type AcpRigOptions, until } from "./support/acp-rig.ts";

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
		rig = await AcpRig.start({ pkg: { removeSession: async (id) => void removed.push(id) } });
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
		expect(restart).toHaveBeenCalledTimes(1);
	});
});

describe("a release", () => {
	it("with no open request closes and removes the session, and the next brief is new", async () => {
		const removed: string[] = [];
		rig = await AcpRig.start({ pkg: { removeSession: async (id) => void removed.push(id) } });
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

	it("refuses a session whose mode is not confirmed before a prompt, and opens it again next time", async () => {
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
		expect(current.agent.calls("session/resume")).toHaveLength(1);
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
			"acp:session/resume",
			"pkg:confirmMode",
			"pkg:alignSession",
			"pkg:confirmMode",
			"acp:session/prompt",
		]);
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
