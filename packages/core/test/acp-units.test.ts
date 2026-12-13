/**
 * The ACP client's small modules on their own: the session map, the JSON-RPC
 * framing, the activity tracker, readiness, the one harness-request seam, the
 * restart coordinator, counters and the adapter's process.
 */

import { closeSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import { afterEach, describe, expect, it } from "vitest";

import { Counters, labelOf, newTurnStats } from "../src/acp/counters.ts";
import { ConnectionClosed, JsonRpcConnection, RpcError } from "../src/acp/jsonrpc.ts";
import { RestartCoordinator, type RestartHooks } from "../src/acp/lifecycle.ts";
import { AgentProcess, SHUTDOWN_GRACE_MS } from "../src/acp/process.ts";
import { ActivityTracker, activityFor } from "../src/activity.ts";
import {
	type ClassifiedPermission,
	type HarnessSession,
	InstanceNotReady,
	type PermissionRequest,
} from "../src/harness-package.ts";
import { LOCAL_LOG_MAX_BYTES, openLocalLog } from "../src/log/local-file.ts";
import { answerHarnessRequest } from "../src/permissions.ts";
import { RECHECK_MS, Readiness, reasonFor, runCheck, standingChecks } from "../src/readiness.ts";
import { DiskFull, SESSION_MAP_FILE, SessionStore } from "../src/sessions/store.ts";
import { until } from "./support/client-rig.ts";
import { FakeClock } from "./support/fake-clock.ts";
import { testPackage } from "./support/test-package.ts";

const dirs: string[] = [];
function dir(): string {
	const path = mkdtempSync(join(tmpdir(), "acp-unit-"));
	dirs.push(path);
	return path;
}
afterEach(() => {
	for (const path of dirs.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe("the session map", () => {
	it("round-trips ids and the owed list through its file", () => {
		const data = dir();
		const store = new SessionStore(data);
		expect(store.startedFresh).toBe(false);
		store.set("c1", "s-1");
		store.set("c2", "s-2");
		store.owe("s-1", "c1");
		store.owe("s-x");
		store.owe("s-x");
		store.owe("s-2", "other");
		store.delete("c2");
		const again = new SessionStore(data);
		expect(again.get("c1")).toBeUndefined();
		expect(again.all()).toEqual([]);
		expect(again.owed()).toEqual(["s-1", "s-x", "s-2"]);
		again.removed("s-x");
		expect(new SessionStore(data).owed()).toEqual(["s-1", "s-2"]);
	});

	it.each([
		["not json", "{"],
		["no sessions", "{}"],
		["a null sessions", '{"sessions":null}'],
		["a bad id", '{"sessions":{"c":{"sessionId":"a b"}}}'],
		["a null entry", '{"sessions":{"c":null}}'],
		["owed not an array", '{"sessions":{},"owed":"x"}'],
		["an owed id not a string", '{"sessions":{},"owed":[1]}'],
	])("starts fresh on %s", (_name, text) => {
		const data = dir();
		writeFileSync(join(data, SESSION_MAP_FILE), text);
		const store = new SessionStore(data);
		expect(store.startedFresh).toBe(true);
		expect(store.all()).toEqual([]);
	});

	it("reads a map with no owed list", () => {
		const data = dir();
		writeFileSync(join(data, SESSION_MAP_FILE), '{"sessions":{"c":{"sessionId":"s"}}}');
		const store = new SessionStore(data);
		expect(store.get("c")).toEqual({ sessionId: "s" });
		expect(store.owed()).toEqual([]);
	});

	it("throws DiskFull on a full disk, any other error as it is, and keeps the map", () => {
		let failure: string | undefined;
		const store = new SessionStore(join(dir(), "data"), {
			read: () => {
				throw new Error("absent");
			},
			write: () => {
				if (failure !== undefined) throw Object.assign(new Error("x"), { code: failure });
			},
			rename: () => undefined,
		});
		store.set("c", "s");
		failure = "EDQUOT";
		expect(() => store.set("d", "t")).toThrow(DiskFull);
		failure = "ENOSPC";
		expect(() => store.set("d", "t")).toThrow(DiskFull);
		failure = "EACCES";
		expect(() => store.set("d", "t")).not.toThrow(DiskFull);
		expect(() => store.set("d", "t")).toThrow("x");
		expect(store.get("d")).toBeUndefined();
		expect(store.get("c")).toEqual({ sessionId: "s" });
	});

	it("writes through a temporary file, then renames it", () => {
		const data = dir();
		const store = new SessionStore(data);
		store.set("c", "s");
		expect(JSON.parse(readFileSync(join(data, SESSION_MAP_FILE), "utf8"))).toEqual({
			sessions: { c: { sessionId: "s" } },
			owed: [],
		});
	});

	it("survives a data directory it cannot create", () => {
		const parent = dir();
		writeFileSync(join(parent, "file"), "");
		const store = new SessionStore(join(parent, "file", "below"));
		expect(store.startedFresh).toBe(false);
	});
});

function pair() {
	const toClient = new PassThrough();
	const fromClient = new PassThrough();
	const written: Record<string, unknown>[] = [];
	let buffer = "";
	fromClient.setEncoding("utf8");
	fromClient.on("data", (chunk: string) => {
		buffer += chunk;
		for (;;) {
			const newline = buffer.indexOf("\n");
			if (newline < 0) break;
			written.push(JSON.parse(buffer.slice(0, newline)) as Record<string, unknown>);
			buffer = buffer.slice(newline + 1);
		}
	});
	const notes: [string, unknown][] = [];
	const connection = new JsonRpcConnection(toClient, fromClient, {
		request: async (method, params) => {
			if (method === "fail") throw new RpcError(-32000, "refused");
			if (method === "crash") throw new Error("secret detail");
			if (method === "nothing") return undefined;
			return { echo: params };
		},
		notification: (method, params) => notes.push([method, params]),
	});
	const send = (value: unknown) => toClient.write(`${JSON.stringify(value)}\n`);
	return { toClient, fromClient, written, notes, connection, send };
}

describe("the JSON-RPC framing", () => {
	it("answers results and errors, keeping the error payload", async () => {
		const { connection, written, send } = pair();
		const ok = connection.request("a", {});
		const bad = connection.request("b", {});
		const odd = connection.request("c", {});
		await until(() => written.length === 3);
		send({ jsonrpc: "2.0", id: 1, result: { x: 1 } });
		send({ jsonrpc: "2.0", id: 2, error: { code: -1, message: "no", data: { d: 1 } } });
		send({ jsonrpc: "2.0", id: 3, error: { code: "x" } });
		send({ jsonrpc: "2.0", id: 99, result: {} });
		await expect(ok).resolves.toEqual({ x: 1 });
		const error = (await bad.catch((e: unknown) => e)) as RpcError;
		expect([error.code, error.message, error.data, error.payload]).toEqual([
			-1,
			"no",
			{ d: 1 },
			{ code: -1, message: "no", data: { d: 1 } },
		]);
		const other = (await odd.catch((e: unknown) => e)) as RpcError;
		expect([other.code, other.message]).toEqual([-32603, ""]);
	});

	it("serves the agent's requests and notifications, never echoing a thrown message", async () => {
		const { written, notes, send } = pair();
		send({ jsonrpc: "2.0", id: "r1", method: "echo", params: { p: 1 } });
		send({ jsonrpc: "2.0", id: "r2", method: "fail" });
		send({ jsonrpc: "2.0", id: "r3", method: "crash" });
		send({ jsonrpc: "2.0", id: "r4", method: "nothing" });
		send({ jsonrpc: "2.0", method: "note", params: 7 });
		send({ jsonrpc: "2.0", id: null, method: "note2" });
		await until(() => written.length === 4);
		expect(written).toEqual(
			expect.arrayContaining([
				{ jsonrpc: "2.0", id: "r1", result: { echo: { p: 1 } } },
				{ jsonrpc: "2.0", id: "r2", error: { code: -32000, message: "refused" } },
				{ jsonrpc: "2.0", id: "r3", error: { code: -32603, message: "internal error" } },
				{ jsonrpc: "2.0", id: "r4", result: null },
			]),
		);
		expect(notes).toEqual([
			["note", 7],
			["note2", undefined],
		]);
	});

	it("counts a malformed line and drops it", async () => {
		const { connection, toClient } = pair();
		toClient.write("not json\n[1]\n7\n\n{}\n");
		toClient.write('{"jsonrpc":"2.0"}');
		toClient.write("\n");
		await until(() => connection.malformedLines === 5);
	});

	it("rejects every open call on close and refuses calls after it", async () => {
		const { connection, toClient, written } = pair();
		const open = connection.request("a", {});
		toClient.end();
		await expect(open).rejects.toBeInstanceOf(ConnectionClosed);
		await connection.closed;
		expect(connection.isClosed).toBe(true);
		await expect(connection.request("b", {})).rejects.toBeInstanceOf(ConnectionClosed);
		connection.notify("n", {});
		connection.close();
		expect(written.filter((m) => m.method === "n")).toEqual([]);
	});

	it("closes when the output throws on write", () => {
		const input = new PassThrough();
		const output = new PassThrough();
		output.write = () => {
			throw new Error("broken pipe");
		};
		const connection = new JsonRpcConnection(input, output, {
			request: async () => null,
			notification: () => undefined,
		});
		connection.notify("n", {});
		expect(connection.isClosed).toBe(true);
	});

	it("builds an error's payload when none is given", () => {
		expect(new RpcError(1, "m").payload).toEqual({ code: 1, message: "m" });
	});
});

describe("activity", () => {
	it("keeps the first kind and the last outcome, skips null and unknown answers", () => {
		const tracker = new ActivityTracker();
		tracker.record("a", { kind: "command", outcome: null });
		tracker.record("a", { kind: "web", outcome: "ok" });
		tracker.record("a", { kind: "web", outcome: null });
		tracker.record("b", null);
		tracker.record("c", { kind: "nope" as "web", outcome: "ok" });
		tracker.record("d", { kind: "read", outcome: "bogus" as "ok" });
		tracker.record("e", { kind: "command", outcome: "refused" });
		expect(tracker.counts()).toEqual({ command: { ok: 1, refused: 1 }, read: { failed: 1 } });
	});

	it("writes every kind's sentence from counts alone", () => {
		expect(
			activityFor({
				command: { ok: 1 },
				web: { ok: 2 },
				read: { ok: 1 },
				edit: { ok: 1, failed: 1, refused: 1 },
				search: { refused: 2 },
				other: { failed: 1 },
			}),
		).toEqual([
			{ tool: "command", summary: "Ran 1 command." },
			{ tool: "web", summary: "Used the web 2 times." },
			{ tool: "read", summary: "Read files 1 time." },
			{
				tool: "edit",
				summary: "Changed files 3 times. 1 was stopped by this agent's confinement. 1 failed.",
			},
			{
				tool: "search",
				summary: "Searched 2 times. 2 were stopped by this agent's confinement.",
			},
			{ tool: "other", summary: "Used another of its own tools 1 time. 1 failed." },
		]);
		expect(activityFor({ command: { ok: 3 } })[0]?.summary).toBe("Ran 3 commands.");
	});
});

describe("counters", () => {
	it("keeps plain labels and counts positive amounts", () => {
		expect(labelOf("session/new")).toBe("session/new");
		expect(labelOf("has space")).toBe("other");
		expect(labelOf(3)).toBe("other");
		const counters = new Counters();
		expect(counters.empty).toBe(true);
		counters.add("a");
		counters.add("a", 2);
		counters.add("b", 0);
		expect(counters.get("a")).toBe(3);
		expect(counters.get("b")).toBe(0);
		expect(counters.attrs()).toEqual({ a: 3 });
		counters.clear();
		expect(counters.empty).toBe(true);
		expect(newTurnStats().opens).toBe(0);
	});
});

describe("readiness", () => {
	function wire() {
		const statuses: unknown[] = [];
		const warns: unknown[] = [];
		let readies = 0;
		return {
			statuses,
			warns,
			get readies() {
				return readies;
			},
			ready: () => {
				readies += 1;
			},
			reportStatus: async (status: unknown) => {
				statuses.push(status);
			},
			log: {
				info: () => undefined,
				warn: (_m: string, attrs: unknown) => {
					warns.push(attrs);
				},
			},
		};
	}

	it("reads each fault's reason", () => {
		expect(reasonFor({ reason: "quota_exhausted" } as never)).toBe("quota_exhausted");
		expect(reasonFor({ signIn: "not_signed_in" })).toBe("sign_in_required");
		expect(reasonFor({ sandbox: "cannot_start" })).toBe("confinement_unavailable");
		expect(reasonFor({ thrown: new InstanceNotReady("sign_in_required") })).toBe(
			"sign_in_required",
		);
		expect(reasonFor({ thrown: new Error("x") })).toBe("drift");
	});

	it("names a drift's cause, and only a drift's", async () => {
		await expect(runCheck(async () => 1, "home")).resolves.toEqual({ ok: true, value: 1 });
		await expect(
			runCheck(async () => {
				throw new Error("x");
			}, "folder"),
		).resolves.toEqual({ ok: false, reason: "drift", cause: "folder" });
		await expect(
			runCheck(async () => {
				throw new InstanceNotReady("sign_in_required");
			}, "folder"),
		).resolves.toEqual({ ok: false, reason: "sign_in_required" });
	});

	it("runs the standing checks in order and stops at the first fault", async () => {
		const instance = { home: "/h", dataDir: "/d", machine: {} };
		await expect(standingChecks(testPackage(), instance)).resolves.toEqual({ ok: true });
		await expect(
			standingChecks(testPackage({ signInState: async () => "not_signed_in" }), instance),
		).resolves.toEqual({ ok: false, reason: "sign_in_required" });
		await expect(
			standingChecks(
				testPackage({
					signInState: async () => {
						throw new Error("x");
					},
				}),
				instance,
			),
		).resolves.toEqual({ ok: false, reason: "drift", cause: "home" });
		await expect(
			standingChecks(
				testPackage({
					sandboxCheck: async () => {
						throw new Error("x");
					},
				}),
				instance,
			),
		).resolves.toEqual({ ok: false, reason: "drift", cause: "home" });
		await expect(
			standingChecks(testPackage({ sandboxCheck: async () => "does_not_confine" }), instance),
		).resolves.toEqual({ ok: false, reason: "confinement_unavailable" });
	});

	it("carries a fault's detail to the log line and the status report, and drops one that is not a word (#3515)", async () => {
		const instance = { home: "/h", dataDir: "/d", machine: {} };
		await expect(
			standingChecks(
				testPackage({
					detectDrift: async () => {
						throw new InstanceNotReady("drift", "x", "unknown_file");
					},
				}),
				instance,
			),
		).resolves.toEqual({ ok: false, reason: "drift", cause: "home", detail: "unknown_file" });
		expect(new InstanceNotReady("drift", "x", "/root/secret").detail).toBeUndefined();
		const w = wire();
		const readiness = new Readiness(w, new FakeClock(), async () => ({ ok: true }));
		readiness.report("drift", "home", false, "unknown_file");
		expect(w.warns).toEqual([
			{ event: "instance_not_ready", reason: "drift", cause: "home", kind: "unknown_file" },
		]);
		expect(w.statuses).toEqual([{ ready: false, reason: "drift", detail: "unknown_file" }]);
		readiness.stop();
	});

	it("re-reports a standing reason whose detail changed, and not one whose detail held (#3515 review)", async () => {
		const clock = new FakeClock();
		const w = wire();
		const answers: Awaited<ReturnType<typeof standingChecks>>[] = [
			{ ok: false, reason: "drift", cause: "home", detail: "unknown_file" },
			{ ok: false, reason: "drift", cause: "home", detail: "program_changed" },
		];
		const readiness = new Readiness(
			w,
			clock,
			async () =>
				answers.shift() ?? { ok: false, reason: "drift", cause: "home", detail: "program_changed" },
		);
		readiness.report("drift", "home", false, "unknown_file");
		clock.advance(RECHECK_MS);
		await until(() => clock.pending === 1);
		clock.advance(RECHECK_MS);
		await until(() => w.statuses.length === 2);
		clock.advance(RECHECK_MS);
		await until(() => clock.pending === 1);
		expect(w.statuses).toEqual([
			{ ready: false, reason: "drift", detail: "unknown_file" },
			{ ready: false, reason: "drift", detail: "program_changed" },
		]);
		readiness.stop();
	});

	it("re-checks every minute, reports a changed reason, clears only an unheld fault", async () => {
		const clock = new FakeClock();
		const w = wire();
		const answers: Awaited<ReturnType<typeof standingChecks>>[] = [
			{ ok: false, reason: "sign_in_required" },
			{ ok: false, reason: "sign_in_required" },
			{ ok: false },
			{ ok: true },
		];
		const readiness = new Readiness(w, clock, async () => answers.shift() ?? { ok: true });
		readiness.report("drift", "folder");
		readiness.report("drift");
		expect(w.warns).toEqual([
			{ event: "instance_not_ready", reason: "drift", cause: "folder" },
			{ event: "instance_not_ready", reason: "drift" },
		]);
		expect(clock.pending).toBe(1);
		clock.advance(RECHECK_MS);
		await until(() => readiness.reason === "sign_in_required");
		clock.advance(RECHECK_MS);
		await until(() => clock.pending === 1);
		clock.advance(RECHECK_MS);
		await until(() => clock.pending === 1);
		expect(readiness.reason).toBe("sign_in_required");
		clock.advance(RECHECK_MS);
		await until(() => readiness.reason === undefined);
		expect(w.readies).toBe(1);
		expect(w.statuses.at(-1)).toEqual({ ready: true });

		readiness.report("drift", undefined, true);
		expect(readiness.isHeld).toBe(true);
		clock.advance(RECHECK_MS);
		await until(() => clock.pending === 1);
		expect(readiness.reason).toBe("drift");
		readiness.stop();
		expect(clock.pending).toBe(0);
		readiness.notStarted();
		expect(clock.pending).toBe(0);
	});

	it("does nothing after a stop that lands during a re-check", async () => {
		const clock = new FakeClock();
		const w = wire();
		let release!: () => void;
		const readiness = new Readiness(
			w,
			clock,
			() =>
				new Promise((resolve) => {
					release = () => resolve({ ok: true });
				}),
		);
		readiness.notStarted();
		clock.advance(RECHECK_MS);
		await until(() => release !== undefined);
		readiness.stop();
		release();
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(w.readies).toBe(0);
	});
});

describe("the harness-request seam", () => {
	const request: PermissionRequest = {
		sessionId: "s",
		toolCall: {},
		options: [
			{ optionId: "once", name: "Once", kind: "allow_once" },
			{ optionId: "no", name: "No", kind: "reject_once" },
		],
	} as PermissionRequest;
	const classified: ClassifiedPermission = { kind: "command" };
	const session = {} as HarnessSession;
	const declining = testPackage({
		answerUnexpectedRequest: () => ({ endTurn: false, declineOptionId: "no" }),
	});

	it("takes the package's path under never, a throwing policy and a throwing package", async () => {
		await expect(
			answerHarnessRequest({ pkg: declining }, session, request, classified),
		).resolves.toEqual({ act: "decline", optionId: "no", driftReport: true });
		const throwing = {
			approvals: (): "ask" => {
				throw new Error("x");
			},
		};
		await expect(
			answerHarnessRequest({ pkg: declining, policy: throwing }, session, request, classified),
		).resolves.toEqual({ act: "decline", optionId: "no", driftReport: true });
		const broken = testPackage({
			answerUnexpectedRequest: () => {
				throw new Error("x");
			},
		});
		await expect(
			answerHarnessRequest({ pkg: broken }, session, request, classified),
		).resolves.toEqual({ act: "end_turn", driftReport: true });
		const wrongOption = testPackage({
			answerUnexpectedRequest: () => ({ endTurn: false, declineOptionId: "once" }),
		});
		await expect(
			answerHarnessRequest({ pkg: wrongOption }, session, request, classified),
		).resolves.toEqual({ act: "end_turn", driftReport: true });
	});

	it("follows the person's answer under ask", async () => {
		const ask = (answer: unknown) => ({
			pkg: declining,
			policy: { approvals: (): "ask" => "ask", ask: async () => answer as never },
		});
		const run = (deps: Parameters<typeof answerHarnessRequest>[0]) =>
			answerHarnessRequest(deps, session, request, classified);
		await expect(run(ask({ answer: "allow_once", optionId: "once" }))).resolves.toEqual({
			act: "allow_once",
			optionId: "once",
		});
		await expect(run(ask({ answer: "allow_once", optionId: "no" }))).resolves.toEqual({
			act: "decline",
			optionId: "no",
			driftReport: false,
		});
		await expect(run(ask({ answer: "decline" }))).resolves.toEqual({
			act: "decline",
			optionId: "no",
			driftReport: false,
		});
		await expect(run(ask({ answer: "end_turn" }))).resolves.toEqual({
			act: "end_turn",
			driftReport: false,
		});
		await expect(run(ask({ answer: "end_turn", relay: "r" }))).resolves.toEqual({
			act: "relay",
			relay: "r",
		});
		await expect(run(ask({ answer: "unavailable" }))).resolves.toEqual({ act: "unavailable" });
		await expect(
			run({
				pkg: declining,
				policy: {
					approvals: () => "ask",
					ask: async () => {
						throw new Error("x");
					},
				},
			}),
		).resolves.toEqual({ act: "unavailable" });
		await expect(run({ pkg: declining, policy: { approvals: () => "ask" } })).resolves.toEqual({
			act: "unavailable",
		});
	});
});

describe("the restart coordinator", () => {
	function hooks(overrides: Partial<RestartHooks> = {}) {
		const trace: string[] = [];
		const base: RestartHooks = {
			holdOpens: (reason) => {
				trace.push(`hold:${reason ?? "-"}`);
				return () => trace.push("release");
			},
			waitForPrompts: async (bound) => {
				trace.push(`wait:${bound}`);
				return false;
			},
			endOpenTurns: async () => {
				trace.push("end");
			},
			stop: async (group) => {
				trace.push(`stop:${group}`);
			},
			start: async () => {
				trace.push("start");
				return { started: true };
			},
			callbackFailed: (name) => {
				trace.push(`failed:${name}`);
			},
			...overrides,
		};
		return { trace, hooks: base };
	}

	it("joins concurrent calls into one restart, their callbacks in order", async () => {
		let releaseWait!: () => void;
		const { trace, hooks: h } = hooks({
			waitForPrompts: async (bound) => {
				trace.push(`wait:${bound}`);
				await new Promise<void>((resolve) => {
					releaseWait = resolve;
				});
				return true;
			},
		});
		const coordinator = new RestartCoordinator(h);
		const first = coordinator.restart({
			boundMs: 100,
			whileStopped: async () => {
				trace.push("cb1");
			},
		});
		await until(() => releaseWait !== undefined);
		expect(coordinator.active).toBe(true);
		const second = coordinator.restart({
			boundMs: 50,
			holdReason: "settings",
			killProcessGroup: true,
			whileStopped: async () => {
				throw new TypeError("x");
			},
		});
		const third = coordinator.restart({ boundMs: 200 });
		releaseWait();
		await expect(Promise.all([first, second, third])).resolves.toEqual([
			{ started: true },
			{ started: true },
			{ started: true },
		]);
		expect(trace).toEqual([
			"hold:-",
			"wait:100",
			"end",
			"stop:true",
			"cb1",
			"failed:TypeError",
			"start",
			"release",
		]);
		expect(coordinator.active).toBe(false);
	});

	it("answers not started when a step throws, still serves the next restart, and names a non-Error callback failure", async () => {
		const { trace, hooks: h } = hooks({
			stop: async () => {
				throw new Error("x");
			},
		});
		let throws = true;
		const coordinator = new RestartCoordinator({
			...h,
			stop: async (group) => {
				if (throws) throw new Error("x");
				trace.push(`stop:${group}`);
			},
		});
		await expect(coordinator.restart({ boundMs: 1 })).resolves.toEqual({ started: false });
		expect(trace.at(-1)).toBe("release");
		throws = false;
		// The next restart still runs: a thrown step never wedges the one restart path.
		await expect(coordinator.restart({ boundMs: 1 })).resolves.toEqual({ started: true });
		const named = hooks();
		await new RestartCoordinator(named.hooks).restart({
			boundMs: 1,
			whileStopped: () => Promise.reject("plain"),
		});
		expect(named.trace).toContain("failed:unknown");
	});
});

describe("the adapter's process", () => {
	it("refuses a command that cannot start", async () => {
		await expect(
			AgentProcess.spawn({ command: join(dir(), "absent"), args: [], env: {} }),
		).rejects.toThrow("did not start");
	});

	it("appends the adapter's stderr to the file its command names, readable by its owner alone", async () => {
		const file = join(dir(), "adapter-stderr.log");
		writeFileSync(file, "before\n", { mode: 0o644 });
		const agent = await AgentProcess.spawn({
			command: process.execPath,
			args: ["-e", "process.stderr.write('from the adapter\\n')"],
			env: {},
			stderrFile: file,
		});
		await agent.exited;
		expect(readFileSync(file, "utf8")).toBe("before\nfrom the adapter\n");
		expect(statSync(file).mode & 0o777).toBe(0o600);
	});

	it("🔴 hands every adapter stderr line to the shipper's hook, and still keeps a local copy (#3421)", async () => {
		const file = join(dir(), "adapter-stderr.log");
		const lines: string[] = [];
		const agent = await AgentProcess.spawn(
			{
				command: process.execPath,
				args: ["-e", "process.stderr.write('one\\ntwo\\n')"],
				env: {},
				stderrFile: file,
			},
			(line) => lines.push(line),
		);
		await agent.exited;
		await until(() => lines.length === 2);
		expect(lines).toEqual(["one", "two"]);
		await until(() => readFileSync(file, "utf8") === "one\ntwo\n");
	});

	it("moves a stderr file past its bound aside once and starts a fresh one", () => {
		const file = join(dir(), "adapter-stderr.log");
		writeFileSync(file, "x".repeat(LOCAL_LOG_MAX_BYTES + 1));
		closeSync(openLocalLog(file));
		expect(statSync(file).size).toBe(0);
		expect(statSync(`${file}.1`).size).toBe(LOCAL_LOG_MAX_BYTES + 1);
	});

	it("stops a process that ignores SIGTERM with SIGKILL after the grace", async () => {
		const clock = new FakeClock();
		const agent = await AgentProcess.spawn({
			command: process.execPath,
			args: ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"],
			env: {},
			cwd: dir(),
		});
		expect(agent.running).toBe(true);
		expect(agent.pid).toBeGreaterThan(0);
		await new Promise((resolve) => setTimeout(resolve, 200));
		const stopping = agent.stop(clock);
		await until(() => clock.pending === 1);
		clock.advance(SHUTDOWN_GRACE_MS);
		await stopping;
		expect(agent.running).toBe(false);
		await agent.stop(clock);
	});
});
