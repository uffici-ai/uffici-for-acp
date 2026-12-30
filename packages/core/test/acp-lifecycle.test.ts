import { afterEach, describe, expect, it, vi } from "vitest";

import {
	InstanceNotReady,
	NOT_READY_REASONS,
	type NotReadyReason,
} from "../src/harness-package.ts";
import { OUTCOMES } from "../src/outcomes.ts";
import { AcpRig, type AcpRigOptions, alive, until } from "./support/acp-rig.ts";

let rig: AcpRig | undefined;
afterEach(async () => {
	vi.restoreAllMocks();
	await rig?.stop();
	rig = undefined;
});

const chunk = (text: string) => ({
	update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
});

const pause = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

describe("the one restart", () => {
	it("waits for the prompt in flight, holds new opens, and shares one stop and one start among three calls", async () => {
		const order: string[] = [];
		rig = await AcpRig.start({ pkg: {} });
		const current = rig;
		await current.agent.behave(
			"session/prompt",
			{ steps: [{ waitGo: true }, chunk("first")] },
			true,
		);
		await current.brief("r1", { conversationId: "c1" });
		await until(() => current.agent.calls("session/prompt").length === 1);
		const startsBefore = current.calls.filter((name) => name === "start").length;
		const callback =
			(name: string, fail = false) =>
			async () => {
				order.push(`${name}:${current.client.adapterRunning ? "running" : "stopped"}`);
				if (fail) throw new Error("callback failed");
			};
		const results = [
			current.client.restartAdapter({ boundMs: 300_000, whileStopped: callback("one") }),
			current.client.restartAdapter({ boundMs: 300_000, whileStopped: callback("two", true) }),
			current.client.restartAdapter({ boundMs: 300_000, whileStopped: callback("three") }),
		];
		await current.brief("r2", { conversationId: "c2" });
		await until(() => current.ack("r2").length === 1);
		await pause();
		expect(current.agent.calls("session/new")).toHaveLength(1);
		expect(order).toEqual([]);
		current.agent.go();
		expect(await Promise.all(results)).toEqual([
			{ started: true },
			{ started: true },
			{ started: true },
		]);
		await current.closed("r1");
		await current.closed("r2");
		expect(current.calls.filter((name) => name === "start").length - startsBefore).toBe(1);
		expect(current.agent.pids).toHaveLength(2);
		expect(order).toEqual(["one:stopped", "two:stopped", "three:stopped"]);
		expect(current.logs.some((line) => line[1] === "acp.while_stopped_failed")).toBe(true);
		const newInstance = current.agent.received.find(
			(record) => record.message.method === "session/new" && record.instance === 1,
		);
		expect(newInstance).toBeDefined();
	});

	it("ends a prompt still open at the bound with the deadline row, and proceeds", async () => {
		rig = await AcpRig.start({ pkg: { turnLimitMs: () => 2_000 } });
		const current = rig;
		await current.agent.behave("session/prompt", { steps: [chunk("partial"), { waitCancel: {} }] });
		await current.brief("r1", { conversationId: "c1", ms: 300_000 });
		await until(() => current.agent.calls("session/prompt").length === 1);
		const result = current.client.restartAdapter({ boundMs: 2_000 });
		await pause();
		current.wire.clock.advance(2_000);
		expect(await result).toEqual({ started: true });
		expect(await current.closed("r1")).toMatchObject({ outcome: "error", errorClass: "timeout" });
		expect(current.posts("r1")[0]?.text).toBe(`partial\n\n${OUTCOMES.deadline.sentence}`);
	});

	it("answers `{started: false, reason}` for a start that fails", async () => {
		let fail = false;
		rig = await AcpRig.start({
			pkg: {
				layoutHome: async () => {
					if (fail) throw new InstanceNotReady("machine_policy");
				},
			},
		});
		fail = true;
		expect(await rig.client.restartAdapter({ boundMs: 1_000 })).toEqual({
			started: false,
			reason: "machine_policy",
		});
	});

	it("ends a brief a settings restart holds at its deadline minus 30 seconds; another restart does not", async () => {
		rig = await AcpRig.start();
		const current = rig;
		await current.agent.behave(
			"session/prompt",
			{ steps: [{ waitGo: true }, chunk("first")] },
			true,
		);
		await current.brief("r1", { conversationId: "c1" });
		await until(() => current.agent.calls("session/prompt").length === 1);
		const restart = current.client.restartAdapter({ boundMs: 300_000, holdReason: "settings" });
		await current.brief("r2", { conversationId: "c2", ms: 60_000 });
		await until(() => current.ack("r2").length === 1);
		current.wire.clock.advance(29_000);
		await pause();
		expect(current.done("r2")).toBeUndefined();
		current.wire.clock.advance(1_000);
		expect(await current.closed("r2")).toMatchObject({ outcome: "cancelled" });
		expect(current.posts("r2")).toHaveLength(0);
		expect(current.closedLine("r2")).toMatchObject({ row: "settings_restart" });
		current.agent.go();
		await restart;
		await current.closed("r1");
		await current.agent.behave(
			"session/prompt",
			{ steps: [{ waitGo: true }, chunk("again")] },
			true,
		);
		await current.brief("r3", { conversationId: "c1" });
		await until(() => current.agent.calls("session/prompt").length === 2);
		const plain = current.client.restartAdapter({ boundMs: 300_000 });
		await current.brief("r4", { conversationId: "c3", ms: 60_000 });
		await until(() => current.ack("r4").length === 1);
		current.wire.clock.advance(31_000);
		await pause();
		expect(current.done("r4")).toBeUndefined();
		current.agent.go();
		await plain;
		await current.closed("r4");
		expect(current.closedLine("r4")).toMatchObject({ outcome: "answered" });
	});
});

describe("the request's time limit", () => {
	it("fires the deadline row 10 seconds before turnLimitMs, at the same monotonic instant whatever the wall clock does", async () => {
		rig = await AcpRig.start({ pkg: { turnLimitMs: () => 40_000 } });
		const current = rig;
		await current.agent.behave("session/prompt", { steps: [{ waitCancel: {} }] });
		await current.brief("r1", { ms: 300_000 });
		await until(() => current.agent.calls("session/prompt").length === 1);
		current.wire.wall.now += 3_600_000;
		current.wire.clock.advance(29_999);
		current.wire.wall.now -= 7_200_000;
		await pause();
		expect(current.done("r1")).toBeUndefined();
		current.wire.clock.advance(1);
		expect(await current.closed("r1")).toMatchObject({ outcome: "error", errorClass: "timeout" });
	});

	it("prompts no brief with less than 15 seconds left", async () => {
		rig = await AcpRig.start();
		await rig.brief("r1", { ms: 14_000 });
		expect(await rig.closed("r1")).toMatchObject({ outcome: "error", errorClass: "timeout" });
		expect(rig.ack("r1")[0]).toMatchObject({ session: "fresh" });
		expect(rig.agent.calls("session/prompt")).toHaveLength(0);
	});
});

describe("a wire cancel", () => {
	it("cancels that session only, posts nothing, and stops an agent that ignores it after 35 seconds", async () => {
		rig = await AcpRig.start();
		const current = rig;
		await current.agent.behave(
			"session/prompt",
			{ steps: [{ waitCancel: { ignore: true } }] },
			true,
		);
		await current.agent.behave(
			"session/prompt",
			{ steps: [{ waitGo: true }, chunk("never")] },
			true,
		);
		await current.agent.behave(
			"session/prompt",
			{ steps: [{ waitGo: true }, chunk("never")] },
			true,
		);
		await current.brief("r1", { conversationId: "c1" });
		await until(() => current.agent.calls("session/prompt").length === 1);
		await current.brief("r2", { conversationId: "c2" });
		await current.brief("r3", { conversationId: "c3" });
		await until(() => current.agent.calls("session/prompt").length === 3);
		const sid = current.agent.promptSession(0);
		current.wire.standIn.send({ v: 1, type: "cancel", requestId: "r1", reason: "stopped" });
		await until(() => current.agent.calls("session/cancel").length === 1);
		expect(current.agent.calls("session/cancel")[0]?.params).toEqual({ sessionId: sid });
		await until(() => current.closedLine("r1") !== undefined);
		expect(current.done("r1")).toBeUndefined();
		expect(current.posts("r1")).toHaveLength(0);
		// A process the adapter started: the stop takes the whole group, so it goes too.
		current.agent.spawnChild();
		await until(() => current.agent.children.length === 1);
		const [child] = current.agent.children;
		current.wire.clock.advance(35_000);
		for (const id of ["r2", "r3"]) {
			expect(await current.closed(id)).toMatchObject({
				outcome: "error",
				errorClass: "harness_error",
			});
			expect(current.posts(id).map((post) => post.text)).toEqual([OUTCOMES.agent_exited.sentence]);
		}
		await until(() => !alive(child as number));
		await current.agent.behave("session/prompt", { steps: [chunk("back")] });
		await current.brief("r4", { conversationId: "c2" });
		await current.brief("r5", { conversationId: "c3" });
		await current.closed("r4");
		await current.closed("r5");
		expect(current.posts("r4")[0]?.text).toBe("back");
		expect(current.agent.pids).toHaveLength(2);
	});
});

describe("the wire closed for 120 seconds", () => {
	it("exits non-zero with every session closed", async () => {
		rig = await AcpRig.start();
		const current = rig;
		await current.brief("r1", { conversationId: "c1" });
		await current.brief("r2", { conversationId: "c2" });
		await current.closed("r1");
		await current.closed("r2");
		await current.wire.standIn.stop();
		let code: number | undefined;
		void current.wire.exit.then((value) => {
			code = value;
		});
		for (let round = 0; round < 200 && code === undefined; round += 1) {
			current.wire.clock.advance(1_000);
			await pause(5);
		}
		expect(code).toBeGreaterThan(0);
		expect(current.agent.calls("session/close")).toHaveLength(2);
	});
});

describe("readiness", () => {
	async function startWith(pkg: NonNullable<AcpRigOptions["pkg"]>): Promise<AcpRig> {
		rig = await AcpRig.start({ pkg });
		await pause();
		return rig;
	}

	it("sends no ready while not signed in, and ready once a 60-second pass finds otherwise", async () => {
		let state: "not_signed_in" | "unknown" = "not_signed_in";
		const current = await startWith({ signInState: async () => state });
		expect(current.readies()).toBe(0);
		expect(current.statusReports()).toEqual([{ ready: false, reason: "sign_in_required" }]);
		state = "unknown";
		current.wire.clock.advance(60_000);
		await until(() => current.readies() === 1);
		expect(current.statusReports().at(-1)).toEqual({ ready: true });
	});

	it("judges the start's sign-in by the settings about to start (#3972 review)", async () => {
		const seen: unknown[] = [];
		const current = await startWith({
			signInState: async (_instance, settings) => {
				seen.push(settings);
				return "unknown";
			},
		});
		await until(() => current.readies() === 1);
		expect(seen.length).toBeGreaterThan(0);
		// 🔴 The start checks pass the settings: a package whose method is a setting judges THAT one.
		expect(seen[0]).toBeTypeOf("object");
		expect(seen[0]).not.toBeNull();
	});

	it("is ready with `unknown` at start", async () => {
		const current = await startWith({ signInState: async () => "unknown" });
		await until(() => current.readies() === 1);
	});

	it("opens no session while the sandbox cannot start", async () => {
		const current = await startWith({ sandboxCheck: async () => "cannot_start" });
		expect(current.statusReports()).toEqual([{ ready: false, reason: "confinement_unavailable" }]);
		await current.brief("r1");
		await current.closed("r1");
		expect(current.closedLine("r1")).toMatchObject({ row: "confinement_unavailable" });
		expect(current.agent.calls("session/new")).toHaveLength(0);
	});

	it("refuses the next session open once confinement is lost after the start (#3261 requirement 7)", async () => {
		let verdict: "ok" | "cannot_start" = "ok";
		let checks = 0;
		const current = await startWith({
			sandboxCheck: async () => {
				checks += 1;
				return verdict;
			},
		});
		await current.brief("r1", { conversationId: "c1" });
		await current.closed("r1");
		expect(current.agent.calls("session/new")).toHaveLength(1);
		const before = checks;
		verdict = "cannot_start";
		await current.brief("r2", { conversationId: "c2" });
		await current.closed("r2");
		expect(checks).toBeGreaterThan(before);
		expect(current.closedLine("r2")).toMatchObject({ row: "confinement_unavailable" });
		expect(current.agent.calls("session/new")).toHaveLength(1);
		await until(() =>
			current.statusReports().some((report) => report.reason === "confinement_unavailable"),
		);
	});

	it("reports nothing for a start that fails with no reason, and tries again every 60 seconds", async () => {
		let fail = true;
		const current = await startWith({
			start: async () => {
				if (fail) throw new Error("no binary");
				return current.agent.command();
			},
		});
		expect(current.statusReports()).toEqual([]);
		expect(current.readies()).toBe(0);
		fail = false;
		current.wire.clock.advance(60_000);
		await until(() => current.readies() === 1);
	});

	it("hands the package the adapter's agentInfo at every start (#3261 requirement 18)", async () => {
		const seen: unknown[] = [];
		const current = await startWith({ adapterStarted: (agent) => void seen.push(agent) });
		await current.brief("r1");
		await current.closed("r1");
		expect(seen[0]).toEqual({ name: "scripted-agent", version: "1.0.0" });
	});

	it("opens no session for an adapter the package refuses, and reports its drift kind", async () => {
		const current = await startWith({
			adapterStarted: () => {
				throw new InstanceNotReady("drift", "changed", "adapter_version");
			},
		});
		await current.brief("r1");
		await current.closed("r1");
		await until(() =>
			current
				.statusReports()
				.some((report) => report.reason === "drift" && report.detail === "adapter_version"),
		);
		expect(current.agent.calls("session/new")).toHaveLength(0);
		expect(current.readies()).toBe(0);
	});

	it("🔴 gives a hello no instance drift before a start, then what the start read with what is found since (#3421)", async () => {
		let found: readonly string[] = ["config_hash"];
		rig = await AcpRig.start({ pkg: { detectDrift: async () => found }, noBoot: true });
		const current = rig;
		// Before the first start: no reading — never a home not yet laid out reported as drift.
		expect(await current.client.instanceDrift()).toBeUndefined();
		await current.client.boot();
		found = ["permission_request"];
		expect(await current.client.instanceDrift()).toEqual(["config_hash", "permission_request"]);
		found = [];
		expect(await current.client.instanceDrift()).toEqual(["config_hash"]);
	});

	it("reports every NotReadyReason on some path", async () => {
		const paths: Record<NotReadyReason, NonNullable<AcpRigOptions["pkg"]>> = {
			sign_in_required: { signInState: async () => "not_signed_in" },
			machine_policy: {
				detectDrift: async () => {
					throw new InstanceNotReady("machine_policy");
				},
			},
			mode_refused: { confirmMode: async () => ({ confirmed: false }) },
			confinement_unavailable: { sandboxCheck: async () => "does_not_confine" },
			drift: {
				layoutHome: async () => {
					throw new Error("home");
				},
			},
		};
		for (const reason of NOT_READY_REASONS) {
			const current = await startWith(paths[reason]);
			await current.brief("r1");
			await current.closed("r1");
			await until(() => current.statusReports().some((report) => report.reason === reason));
			await current.stop();
			rig = undefined;
		}
	});

	it("posts a sign-in failure's sentence first, then reports, and opens nothing for a later brief", async () => {
		const current = await startWith({
			classifyFailure: (turn) => ("error" in turn ? "sign_in_expired" : null),
		});
		await current.agent.behave(
			"session/new",
			{ error: { code: -32000, message: "Authentication required" } },
			true,
		);
		await current.brief("r1");
		await current.closed("r1");
		const frames = current.wire.standIn.frames();
		const post = frames.findIndex((frame) => frame.type === "post");
		const report = frames.findIndex(
			(frame) =>
				frame.type === "call" &&
				(frame.payload as { reason?: string }).reason === "sign_in_required",
		);
		expect(post).toBeGreaterThanOrEqual(0);
		expect(report).toBeGreaterThan(post);
		await current.brief("r2");
		await current.closed("r2");
		expect(current.agent.calls("session/new")).toHaveLength(1);
	});
});

describe("a stop that asks for the session's close (#3388)", () => {
	it("closes the cancelled session once its prompt ends, and the next brief opens it again", async () => {
		rig = await AcpRig.start({ pkg: { stopTurn: async () => "close" as const } });
		const current = rig;
		await current.agent.behave("session/prompt", { steps: [{ waitCancel: {} }] }, true);
		await current.brief("r1", { conversationId: "c1" });
		await until(() => current.agent.calls("session/prompt").length === 1);
		const sid = current.agent.promptSession(0);
		current.wire.standIn.send({ v: 1, type: "cancel", requestId: "r1", reason: "stopped" });
		await until(() => current.agent.calls("session/close").length === 1);
		expect(current.agent.calls("session/close")[0]?.params).toEqual({ sessionId: sid });
		// The close came after the cancel, never before it.
		const methods = current.agent.received.map((record) => String(record.message.method));
		expect(methods.lastIndexOf("session/cancel")).toBeLessThan(methods.indexOf("session/close"));
		await until(() => current.closedLine("r1") !== undefined);
		await current.agent.behave("session/prompt", { steps: [chunk("back")] });
		await current.brief("r2", { conversationId: "c1" });
		expect(await current.closed("r2")).toMatchObject({ outcome: "answered" });
		expect(current.agent.calls("session/resume").at(-1)?.params).toMatchObject({ sessionId: sid });
		expect(current.ack("r2")[0]).toMatchObject({ session: "resumed" });
	});

	it("closes nothing for a package whose stop asks for nothing", async () => {
		rig = await AcpRig.start();
		const current = rig;
		await current.agent.behave("session/prompt", { steps: [{ waitCancel: {} }] }, true);
		await current.brief("r1", { conversationId: "c1" });
		await until(() => current.agent.calls("session/prompt").length === 1);
		current.wire.standIn.send({ v: 1, type: "cancel", requestId: "r1", reason: "stopped" });
		await until(() => current.closedLine("r1") !== undefined);
		expect(current.agent.calls("session/close")).toHaveLength(0);
	});
});
