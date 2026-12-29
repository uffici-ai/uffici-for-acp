/** The wire client against a scripted companion: every acceptance criterion of #3257. */

import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Ajv2020 } from "ajv/dist/2020.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import { INSTRUCTIONS } from "../src/call-instructions.ts";
import { EXIT } from "../src/wire/address.ts";
import {
	FORCED_ACK_MS,
	MAX_CALLS_IN_FLIGHT,
	MAX_POST_TEXT_CHARS,
	MAX_POSTS_PER_REQUEST,
	OUTDATED_COMPANION_SENTENCE,
	reconnectDelayMs,
	WIRE_LOST_MS,
	WireClient,
} from "../src/wire/client.ts";
import { LEDGER_FILE } from "../src/wire/ledger.ts";
import { ALL_FEATURES, Rig, until } from "./support/client-rig.ts";
import { CompanionStandIn, FIXTURE_TOKEN, golden } from "./support/companion-stand-in.ts";
import { testPackage } from "./support/test-package.ts";
import { WIRE_DIR } from "./support/wire-contract.ts";

let rigs: Rig[] = [];
async function rig(options: Parameters<typeof Rig.start>[0] = {}): Promise<Rig> {
	const made = await Rig.start(options);
	rigs.push(made);
	return made;
}
afterEach(async () => {
	const stopping = rigs;
	rigs = [];
	for (const made of stopping) await made.stop();
});

/** Lets the stand-in reconnect: moves the fake clock past the next reconnect delay and waits. */
async function reconnect(r: Rig, connections: number): Promise<void> {
	await until(() => !r.client.connected);
	r.clock.advance(reconnectDelayMs(1, () => 0.5));
	await until(() => r.standIn.connections >= connections && r.client.connected);
}

describe("WireClient — acks", () => {
	it("sends the core's ack with its session and refuses a second; forces one at 25 s and tells the core once", async () => {
		const r = await rig();
		await r.deliver(r.brief("r-1"), () => r.briefs.length === 1);
		expect(r.client.ack("r-1", "accepted", "fresh")).toEqual({ sent: true });
		expect(r.client.ack("r-1", "accepted", "resumed")).toEqual({
			sent: false,
			refusal: "already_acknowledged",
		});
		await r.standIn.until(() => r.sent("ack").length === 1);
		expect(r.sent("ack")[0]).toEqual({
			v: 1,
			type: "ack",
			requestId: "r-1",
			outcome: "accepted",
			session: "fresh",
		});

		const forced: string[] = [];
		r.client.onAckForced((requestId) => forced.push(requestId));
		await r.deliver(r.brief("r-2"), () => r.briefs.length === 2);
		r.clock.advance(FORCED_ACK_MS - 1);
		expect(forced).toEqual([]);
		r.clock.advance(1);
		r.clock.advance(FORCED_ACK_MS * 2);
		expect(forced).toEqual(["r-2"]);
		await r.standIn.until(() => r.sent("ack").length === 2);
		expect(r.sent("ack")[1]).toMatchObject({ requestId: "r-2", session: "fresh" });
		expect(r.client.ack("r-2", "accepted", "fresh")).toMatchObject({
			refusal: "already_acknowledged",
		});
		expect(r.client.ack("nope", "accepted", "fresh")).toMatchObject({ refusal: "unknown_request" });
	});

	it("forgets a rejected request, so its brief comes again as new", async () => {
		const r = await rig();
		await r.deliver(r.brief("r-1"), () => r.briefs.length === 1);
		expect(r.client.ack("r-1", "rejected", "fresh").sent).toBe(true);
		expect(r.client.ledger.get("r-1")).toBeUndefined();
		await r.deliver(r.brief("r-1"), () => r.briefs.length === 2);
	});
});

describe("WireClient — ready and the not-ready report", () => {
	it("sends ready only after ready(), and again after a reconnect", async () => {
		const r = await rig();
		await r.deliver(r.brief("probe"), () => r.briefs.length === 1);
		expect(r.sent("ready")).toEqual([]);
		r.client.ready();
		r.client.ready();
		await r.standIn.until(() => r.sent("ready").length === 1);
		expect(r.sent("ready")[0]).toEqual({ v: 1, type: "ready", harnessVersion: "1.2.3" });
		r.standIn.drop();
		await reconnect(r, 2);
		await r.standIn.until(() => r.sent("ready").length === 2);
	});

	it("reports status once per change, again after a reconnect, and stops ready until ready() again", async () => {
		const r = await rig();
		const reports = () => r.sent("call").filter((frame) => frame.op === "status.report");
		await r.client.reportStatus({ ready: false, reason: "sign_in_required" });
		await r.client.reportStatus({ ready: false, reason: "sign_in_required" });
		expect(reports().map((frame) => frame.payload)).toEqual([
			{ ready: false, reason: "sign_in_required" },
		]);
		r.standIn.drop();
		await reconnect(r, 2);
		await r.standIn.until(() => reports().length === 2);
		expect(r.sent("ready")).toEqual([]);
		await r.client.reportStatus({ ready: true });
		expect(reports().at(-1)?.payload).toEqual({ ready: true });
		r.client.ready();
		await r.standIn.until(() => r.sent("ready").length === 1);
	});

	it("sends a not-ready report's detail, and a changed detail again (#3515)", async () => {
		const r = await rig();
		const reports = () => r.sent("call").filter((frame) => frame.op === "status.report");
		await r.client.reportStatus({ ready: false, reason: "drift", detail: "unknown_file" });
		await r.client.reportStatus({ ready: false, reason: "drift", detail: "config_hash" });
		expect(reports().map((frame) => frame.payload)).toEqual([
			{ ready: false, reason: "drift", detail: "unknown_file" },
			{ ready: false, reason: "drift", detail: "config_hash" },
		]);
	});

	it("never sends detail to a companion without statusDetail: an older one refuses the report (#3515 review)", async () => {
		const r = await rig({ features: ALL_FEATURES.filter((feature) => feature !== "statusDetail") });
		const reports = () => r.sent("call").filter((frame) => frame.op === "status.report");
		await r.client.reportStatus({ ready: false, reason: "drift", detail: "unknown_file" });
		expect(reports().map((frame) => frame.payload)).toEqual([{ ready: false, reason: "drift" }]);
		// An older companion's schema is this one without `detail`: the report as sent is
		// accepted there, where the same report with `detail` is refused.
		const schema = JSON.parse(
			readFileSync(join(WIRE_DIR, "ops", "status.report.request.schema.json"), "utf8"),
		) as { properties: Record<string, unknown>; else: unknown };
		delete schema.properties.detail;
		schema.else = { not: { required: ["reason"] } };
		const older = new Ajv2020({ strict: false }).compile(schema);
		expect(older(reports()[0]?.payload)).toBe(true);
		expect(older({ ready: false, reason: "drift", detail: "unknown_file" })).toBe(false);
	});

	it("never sends status.report to a companion without statusReport", async () => {
		const r = await rig({ features: ["redelivery", "tools", "files", "conversationFolders"] });
		await r.client.reportStatus({ ready: false, reason: "drift" });
		expect(await r.client.call("status.report", { ready: true })).toEqual({
			ok: false,
			error: { class: "unknown_op", instruction: INSTRUCTIONS.unknown_op },
		});
		r.client.ready();
		await r.standIn.until(() => r.sent("ready").length === 1);
		expect(r.sent("call")).toEqual([]);
	});
});

describe("WireClient — the hello's drift (#3421)", () => {
	it("🔴 asks the drift reader again for every hello, and sends none when it throws", async () => {
		let answer: () => Promise<{ instance: string[] }> = async () => ({ instance: ["config_hash"] });
		const r = await rig({ client: { drift: () => answer() } });
		await until(() => r.standIn.framesOf("hello").length === 1);
		expect(r.standIn.framesOf("hello")[0]?.drift).toEqual({ instance: ["config_hash"] });
		answer = async () => {
			throw new Error("unreadable");
		};
		r.standIn.drop();
		await reconnect(r, 2);
		await until(() => r.standIn.framesOf("hello").length === 2);
		expect(r.standIn.framesOf("hello")[1]?.drift).toBeUndefined();
	});
});

describe("WireClient — calls", () => {
	it("holds at most 24 calls unanswered at once and resolves all 40", async () => {
		const r = await rig({ hold: ["tools.list"] });
		const payload = { conversationId: "a1b2c3d4-e5f6-4789-8abc-def012345678" };
		const answers = Array.from({ length: 40 }, () => r.client.call("tools.list", payload));
		await r.standIn.until(() => r.held.length === MAX_CALLS_IN_FLIGHT);
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(r.held).toHaveLength(MAX_CALLS_IN_FLIGHT);
		expect(r.client.callCounts).toEqual({ inFlight: 24, queued: 16 });
		while (r.held.length < 40) {
			const before = r.held.length;
			r.release();
			await r.standIn.until(() => r.held.length > before || r.held.length === 40);
		}
		r.release();
		const resolved = await Promise.all(answers);
		expect(resolved.every((answer) => answer.ok)).toBe(true);
		expect(r.client.callCounts).toEqual({ inFlight: 0, queued: 0 });
	});

	it("answers a queued call whose deadline passed with the timed_out sentence, and never sends it", async () => {
		const r = await rig({ hold: ["tools.list"] });
		const payload = { conversationId: "a1b2c3d4-e5f6-4789-8abc-def012345678" };
		const busy = Array.from({ length: MAX_CALLS_IN_FLIGHT }, () =>
			r.client.call("tools.list", payload),
		);
		await r.standIn.until(() => r.held.length === MAX_CALLS_IN_FLIGHT);
		const late = r.client.call(
			"tools.list",
			{ ...payload, marker: undefined },
			{ deadlineMs: 1_000 },
		);
		r.clock.advance(1_000);
		expect(await late).toEqual({
			ok: false,
			error: { class: "timed_out", instruction: INSTRUCTIONS.timed_out },
		});
		r.release();
		await Promise.all(busy);
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(r.sent("call")).toHaveLength(MAX_CALLS_IN_FLIGHT);
	});

	it("sends no op the companion's features do not name — tools.rerun without rerun, files.folder without conversationFolders", async () => {
		const r = await rig({ features: ["redelivery", "tools", "files"] });
		const rerun = await r.client.call("tools.rerun", {
			requestId: "r",
			call: "urn:uffici:tool_call:42",
		});
		const folder = await r.client.call("files.folder", { requestId: "r" });
		for (const answer of [rerun, folder]) {
			expect(answer).toEqual({
				ok: false,
				error: { class: "unknown_op", instruction: INSTRUCTIONS.unknown_op },
			});
		}
		expect(await r.client.call("tools.list", { conversationId: "c" })).toMatchObject({ ok: true });
		expect(r.sent("call").map((frame) => frame.op)).toEqual(["tools.list"]);
	});

	it("sends files.folder to a companion with conversationFolders and adds the request id", async () => {
		const r = await rig();
		expect(await r.client.call("files.folder", {}, { requestId: "r-9" })).toMatchObject({
			ok: true,
			payload: { path: expect.any(String) },
		});
		expect(r.sent("call")[0]).toMatchObject({
			op: "files.folder",
			payload: { requestId: "r-9" },
			deadlineMs: 30_000,
		});
	});

	it("refuses a malformed op, an over-bound call and a payload out of its schema locally", async () => {
		const r = await rig();
		const malformed = {
			ok: false,
			error: { class: "malformed_payload", instruction: INSTRUCTIONS.malformed_payload },
		};
		expect(await r.client.call("Bad Op")).toEqual(malformed);
		expect(await r.client.call("tools.list", { conversationId: "x".repeat(262_144) })).toEqual(
			malformed,
		);
		expect(await r.client.call("status.report", { ready: true, reason: "drift" })).toEqual(
			malformed,
		);
		expect(r.sent("call")).toEqual([]);
	});

	it("fails a call whose result is out of its schema or over its bound, and keeps the connection", async () => {
		const standIn = await CompanionStandIn.start({
			hello: { ...golden("hello-companion"), features: [...ALL_FEATURES] },
			respond: (frame, reply) => {
				if (frame.op === "tools.list") {
					reply({ v: 1, type: "result", callId: frame.callId, payload: { tools: 7 } });
				} else if (frame.op === "files.folder") {
					reply({
						v: 1,
						type: "result",
						callId: frame.callId,
						payload: { path: "x".repeat(262_144) },
					});
				} else if (frame.op === "memory.recall") {
					reply({ ...golden("result-timed-out"), callId: frame.callId });
				}
			},
		});
		const r = await rig({ standIn });
		const malformed = {
			ok: false,
			error: { class: "malformed_payload", instruction: INSTRUCTIONS.malformed_payload },
		};
		expect(await r.client.call("tools.list", { conversationId: "c" })).toEqual(malformed);
		expect(await r.client.call("files.folder", { requestId: "r" })).toEqual(malformed);
		expect(
			await r.client.call("memory.recall", { requestId: "r", query: "q" }, { deadlineMs: 400_000 }),
		).toEqual({ ok: false, error: { class: "timed_out", instruction: INSTRUCTIONS.timed_out } });
		expect(r.sent("call").at(-1)?.deadlineMs).toBe(300_000);
		expect(r.client.connected).toBe(true);
	});

	it("discards a result for a call it never sent (the unknown_call golden) and stays up", async () => {
		const r = await rig();
		r.standIn.send(
			JSON.parse(
				readFileSync(
					join(
						import.meta.dirname,
						"../src/wire/v1/golden/invalid/unknown_call--result-echoes-nothing-sent.json",
					),
					"utf8",
				),
			),
		);
		await until(() => r.client.stats.unknownResults === 1);
		expect(r.client.connected).toBe(true);
	});

	it("fails a sent call as upstream_failed when the connection drops, and sends it never twice", async () => {
		const r = await rig({ hold: ["tools.list"] });
		const answer = r.client.call("tools.list", { conversationId: "c" });
		await r.standIn.until(() => r.held.length === 1);
		r.standIn.drop();
		expect(await answer).toEqual({
			ok: false,
			error: { class: "upstream_failed", instruction: INSTRUCTIONS.upstream_failed },
		});
		await reconnect(r, 2);
		expect(r.sent("call")).toHaveLength(1);
	});
});

describe("WireClient — briefs, posts and redelivery", () => {
	it("runs the whole request; a forced disconnect after the post gives exactly one post; a restart sends no second", async () => {
		const r = await rig();
		const brief = r.brief("r-1");
		await r.deliver(brief, () => r.briefs.length === 1);
		expect(r.client.ack("r-1", "accepted", "fresh").sent).toBe(true);
		expect(r.client.post("r-1", { text: "The invoice is with finance." }).sent).toBe(true);
		await r.standIn.until(() => r.sent("post").length === 1);
		expect(
			JSON.parse(
				readFileSync(join(r.standIn.env().UFFICI_PLUGIN_DATA as string, LEDGER_FILE), "utf8"),
			).records,
		).toEqual([{ requestId: "r-1", conversationId: "conv-r-1", state: "open", posts: 1 }]);

		r.standIn.drop();
		await reconnect(r, 2);
		r.standIn.send(brief);
		await r.standIn.until(() => r.sent("done").length === 1);
		expect(r.briefs).toHaveLength(1);
		expect(r.sent("post")).toHaveLength(1);
		expect(
			r.standIn.received
				.filter((frame) => frame.connection === 2)
				.map((frame) => JSON.parse(frame.raw).type),
		).toEqual(["hello", "ack", "done"]);
		expect(r.sent("ack").at(-1)).toMatchObject({
			requestId: "r-1",
			outcome: "accepted",
			session: "resumed",
		});
		expect(r.sent("done")[0]).toMatchObject({ requestId: "r-1", outcome: "answered" });

		await r.client.close();
		const again = r.newClient();
		const exit = again.connect();
		await until(() => again.connected);
		r.standIn.send(brief);
		await r.standIn.until(() => r.sent("done").length === 2);
		expect(r.sent("post")).toHaveLength(1);
		expect(r.briefs).toHaveLength(1);
		await again.close();
		expect(await exit).toBe(EXIT.clean);
	});

	it("answers a redelivered closed request with its recorded outcome, and a redelivery while held is not handed over twice", async () => {
		const r = await rig();
		await r.deliver(r.brief("r-1"), () => r.briefs.length === 1);
		r.client.ack("r-1", "accepted", "fresh");
		r.client.done("r-1", "empty");
		r.standIn.send(r.brief("r-1"));
		await r.standIn.until(() => r.sent("done").length === 2);
		expect(r.sent("done")[1]).toMatchObject({ outcome: "empty" });
		expect(r.briefs).toHaveLength(1);

		await r.deliver(r.brief("r-2"), () => r.briefs.length === 2);
		r.standIn.send(r.brief("r-2"));
		await new Promise((resolve) => setTimeout(resolve, 20));
		r.client.ack("r-2", "deferred", "resumed");
		r.standIn.send(r.brief("r-2"));
		await r.standIn.until(
			() => r.sent("ack").filter((frame) => frame.requestId === "r-2").length === 2,
		);
		expect(r.briefs).toHaveLength(2);
		expect(r.client.done("r-1", "answered")).toMatchObject({ refusal: "closed" });
		expect(r.client.post("r-1", { text: "x" })).toMatchObject({ refusal: "closed" });
	});

	it("runs again a redelivered request it closed with an error, after a restart", async () => {
		const r = await rig();
		const brief = r.brief("r-1");
		await r.deliver(brief, () => r.briefs.length === 1);
		r.client.ack("r-1", "accepted", "fresh");
		// The companion went away under the turn: the error's sentence and the done were
		// handed over, and never reached the platform, which offers the request again.
		expect(r.client.post("r-1", { text: "This agent's model did not answer." }).sent).toBe(true);
		r.client.done("r-1", "error", "model_error");
		await r.standIn.until(() => r.sent("done").length === 1);
		await r.client.close();

		const again = r.newClient();
		const exit = again.connect();
		await until(() => again.connected);
		r.standIn.send(brief);
		await until(() => r.briefs.length === 2);
		expect(r.sent("done")).toHaveLength(1);
		expect(again.ack("r-1", "accepted", "fresh").sent).toBe(true);
		expect(again.post("r-1", { text: "The invoice is with finance." }).sent).toBe(true);
		expect(again.done("r-1", "answered").sent).toBe(true);
		await r.standIn.until(() => r.sent("done").length === 2);
		expect(r.sent("done")[1]).toMatchObject({ requestId: "r-1", outcome: "answered" });
		expect(
			JSON.parse(
				readFileSync(join(r.standIn.env().UFFICI_PLUGIN_DATA as string, LEDGER_FILE), "utf8"),
			).records,
		).toEqual([
			expect.objectContaining({ requestId: "r-1", state: "closed", posts: 1, outcome: "answered" }),
		]);
		await again.close();
		expect(await exit).toBe(EXIT.clean);
	});

	it("tells every brief to upgrade a companion without a required feature, and sends the same hello whatever the features", async () => {
		const old = await rig({ features: ["redelivery", "tools", "files"] });
		await old.deliver(old.brief("r-1"), () => old.sent("done").length === 1);
		expect(old.briefs).toEqual([]);
		expect(old.sent("ack")[0]).toMatchObject({ outcome: "accepted", session: "fresh" });
		expect(old.sent("post")[0]).toMatchObject({ text: OUTDATED_COMPANION_SENTENCE });
		expect(old.sent("done")[0]).toMatchObject({ outcome: "error", errorClass: "internal" });
		const current = await rig();
		const helloOf = (made: Rig) => made.standIn.received[0]?.raw;
		expect(helloOf(old)).toBe(helloOf(current));
		expect(JSON.parse(helloOf(current) as string)).toMatchObject({
			capabilities: { conversationFolders: true, prefetchAttachments: { maxBytes: 26_214_400 } },
			processId: "0123456789abcdef0123456789abcdef",
		});
	});

	it("refuses a post over 100,000 characters and sends one of exactly 100,000", async () => {
		const r = await rig();
		await r.deliver(r.brief("r-1"), () => r.briefs.length === 1);
		expect(r.client.post("r-1", { text: "x" })).toMatchObject({ refusal: "not_acknowledged" });
		r.client.ack("r-1", "accepted", "fresh");
		const over = r.client.post("r-1", { text: "x".repeat(MAX_POST_TEXT_CHARS + 1) });
		expect(over).toMatchObject({
			sent: false,
			refusal: "text_too_long",
			sentence: expect.stringContaining("100,000"),
		});
		expect(r.client.post("r-1", { text: "x".repeat(MAX_POST_TEXT_CHARS) })).toEqual({ sent: true });
		await r.standIn.until(() => r.sent("post").length === 1);
		expect(r.sent("post")[0]?.text).toHaveLength(MAX_POST_TEXT_CHARS);
	});

	it("bounds posts to 64 a request, refuses a field the companion cannot carry, and ends a request whose post would not validate", async () => {
		const r = await rig({ features: ["redelivery", "tools", "files", "conversationFolders"] });
		await r.deliver(r.brief("r-1"), () => r.briefs.length === 1);
		r.client.ack("r-1", "accepted", "fresh");
		expect(
			r.client.post("r-1", {
				text: "pick",
				question: { id: "q", choices: ["a", "b"], multiSelect: false },
			}),
		).toMatchObject({ refusal: "feature_missing" });
		for (let index = 0; index < MAX_POSTS_PER_REQUEST; index += 1) {
			expect(r.client.post("r-1", { text: `part ${index}` }).sent).toBe(true);
		}
		expect(r.client.post("r-1", { text: "one more" })).toMatchObject({ refusal: "too_many_posts" });

		await r.deliver(r.brief("r-2"), () => r.briefs.length === 2);
		r.client.ack("r-2", "accepted", "fresh");
		expect(r.client.post("r-2", { text: "" })).toMatchObject({ refusal: "invalid_frame" });
		await r.standIn.until(() => r.sent("done").some((frame) => frame.requestId === "r-2"));
		expect(r.sent("done").find((frame) => frame.requestId === "r-2")).toMatchObject({
			outcome: "error",
			errorClass: "internal",
		});
	});

	it("never ends a request early on a skewed wall clock: the deadline runs on the monotonic clock", async () => {
		const r = await rig();
		await r.deliver(r.brief("r-1", 60_000), () => r.briefs.length === 1);
		r.client.ack("r-1", "accepted", "fresh");
		r.wall.now += 3_600_000;
		r.clock.advance(59_000);
		expect(r.client.remainingMs("r-1")).toBe(1_000);
		expect(r.client.post("r-1", { text: "still in time" }).sent).toBe(true);
		r.clock.advance(1_000);
		expect(r.client.post("r-1", { text: "too late" })).toMatchObject({
			refusal: "deadline_passed",
		});
	});

	it("hands the core openers, cancels and releases, and drops a released conversation's records", async () => {
		const r = await rig();
		const seen: string[] = [];
		r.client.onOpener((frame) => seen.push(`opener:${frame.requestId}`));
		r.client.onCancel((frame) => seen.push(`cancel:${frame.requestId}`));
		r.client.onRelease((frame) => seen.push(`release:${frame.conversationId}`));
		r.client.onBrief(() => {
			throw new Error("a handler that throws harms nothing");
		});
		await r.deliver(r.brief("r-1", 60_000, "conv-a"), () => r.briefs.length === 1);
		r.standIn.send({ ...golden("opener"), requestId: "r-1" });
		r.standIn.send({ ...golden("opener"), requestId: "not-held" });
		r.standIn.send({ ...golden("cancel-stopped"), requestId: "r-1" });
		r.standIn.send({ ...golden("release-archived"), conversationId: "conv-a" });
		r.standIn.send({ ...golden("ready") });
		await until(() => seen.length === 3 && r.client.stats.ignoredFrames === 1);
		expect(seen).toEqual(["opener:r-1", "cancel:r-1", "release:conv-a"]);
		expect(r.client.ledger.get("r-1")).toBeUndefined();
		expect(r.client.companionHello?.companionVersion).toBe("0.1.0");
		expect(Object.isFrozen(r.client.companionHello)).toBe(true);
		expect(r.client.features.has("tools")).toBe(true);
	});

	it("closes the connection on an invalid frame, then reconnects", async () => {
		const r = await rig();
		r.standIn.send("not json");
		await until(() => r.client.stats.invalidInbound === 1);
		await reconnect(r, 2);
		expect(r.standIn.received.filter((frame) => frame.connection === 2)[0]?.disposition).toBe(
			"valid",
		);
	});
});

describe("WireClient — the process", () => {
	it("sends no hello and exits non-zero with one line when the context window cannot be read", async () => {
		const r = await rig({
			connect: false,
			pkg: testPackage({ contextWindowTokens: () => Promise.reject(new Error("unreadable")) }),
		});
		expect(await r.client.connect()).toBe(EXIT.failed);
		expect(r.stderr).toEqual([
			"uffici plugin: no hello was sent: the context window cannot be read, and no budget is invented",
		]);
		expect(r.standIn.received).toEqual([]);
	});

	it("exits misconfigured with one line when no socket is named", async () => {
		const r = await rig({ connect: false });
		const client = r.newClient({ env: {} });
		expect(await client.connect()).toBe(EXIT.misconfigured);
		expect(r.stderr).toHaveLength(1);
		expect(
			await new WireClient({
				pkg: testPackage(),
				instance: { home: "", dataDir: "", machine: {} },
			}).close(),
		).toBe(EXIT.clean);
	});

	it("stops non-zero when no hello completes for 120 s, calling the hook once", async () => {
		const r = await rig({ connect: false });
		const env = {
			...r.standIn.env(),
			UFFICI_WIRE_SOCKET: join(mkdtempSync(join(tmpdir(), "nl-")), "absent.sock"),
		};
		const client = r.newClient({ env });
		let hooks = 0;
		client.onWireLost(() => {
			hooks += 1;
		});
		const exit = client.connect();
		await until(() => r.clock.pending >= 2);
		const start = r.clock.now();
		while (r.clock.now() - start < WIRE_LOST_MS - 1_000) {
			r.clock.advance(Math.min(5_000, WIRE_LOST_MS - 1_000 - (r.clock.now() - start)));
			await new Promise((resolve) => setTimeout(resolve, 1));
		}
		expect(hooks).toBe(0);
		r.clock.advance(1_000);
		expect(await exit).toBe(EXIT.failed);
		expect(hooks).toBe(1);
		expect(r.stderr.at(-1)).toContain("120 seconds");
		expect(await client.connect()).toBe(EXIT.failed);
	});

	it("on SIGTERM runs the hook, bounded to 5 s, closes and exits zero", async () => {
		const r = await rig();
		let hooks = 0;
		r.client.onWireLost(
			() =>
				new Promise<void>(() => {
					hooks += 1;
				}),
		);
		r.signals.emit("SIGTERM");
		await until(() => hooks === 1);
		r.clock.advance(5_000);
		r.clock.advance(2_000);
		expect(await r.exit).toBe(EXIT.clean);
		expect(await r.client.close()).toBe(EXIT.clean);
		expect(hooks).toBe(1);
	});
});

describe("WireClient — logs", () => {
	it("never ships, logs or prints the token: a line holding it is absent from logs.push", async () => {
		const r = await rig();
		r.client.log.info("wire.test_line", { count: 1 });
		r.client.log.warn(`leak ${FIXTURE_TOKEN}`);
		r.client.log.error("x", { value: FIXTURE_TOKEN });
		r.clock.advance(10_000);
		await r.standIn.until(() => r.sent("call").some((frame) => frame.op === "logs.push"));
		const pushes = r.sent("call").filter((frame) => frame.op === "logs.push");
		const lines = pushes.flatMap(
			(frame) => (frame.payload as { entries: { message: string }[] }).entries,
		);
		expect(lines.map((line) => line.message)).toContain("wire.test_line");
		expect(JSON.stringify(pushes)).not.toContain(FIXTURE_TOKEN);
		expect(r.client.log.refused).toBe(2);
		expect(r.stderr.join("\n")).not.toContain(FIXTURE_TOKEN);
		const logged = r.standIn.received
			.filter((frame) => JSON.parse(frame.raw).type !== "hello")
			.map((frame) => frame.raw);
		expect(logged.join("\n")).not.toContain(FIXTURE_TOKEN);
	});
});

describe("WireClient — edges", () => {
	it("waits out an unreadable token, then connects when the file returns", async () => {
		const r = await rig({ connect: false });
		const tokenFile = r.standIn.tokenFile;
		const env = { ...r.standIn.env(), UFFICI_WIRE_TOKEN_FILE: `${tokenFile}.later` };
		const client = r.newClient({ env });
		const exit = client.connect();
		await until(() => r.clock.pending >= 3);
		writeFileSync(`${tokenFile}.later`, readFileSync(tokenFile));
		r.clock.advance(reconnectDelayMs(1, () => 0.5));
		await until(() => client.connected);
		await client.close();
		expect(await exit).toBe(EXIT.clean);
	});

	it("closes on a first frame that is not the companion's hello", async () => {
		const standIn = await CompanionStandIn.start({ hello: golden("ready"), script: [] });
		const r = await rig({ standIn, connect: false });
		void r.client.connect();
		await until(() => r.client.stats.invalidInbound === 1);
		expect(r.client.connected).toBe(false);
	});

	it("resends a status report whose call failed, re-arms an ack timer on a redelivery after a reconnect, and refuses calls once stopped", async () => {
		const r = await rig({ hold: ["status.report"] });
		const first = r.client.reportStatus({ ready: false, reason: "drift" });
		await r.standIn.until(() => r.held.length === 1);
		r.clock.advance(10_000);
		await first;
		const second = r.client.reportStatus({ ready: false, reason: "drift" });
		await r.standIn.until(() => r.held.length === 2);
		r.release();
		await second;

		await r.deliver(r.brief("r-1"), () => r.briefs.length === 1);
		r.standIn.drop();
		await reconnect(r, 2);
		r.standIn.send(r.brief("r-1"));
		const forced: string[] = [];
		r.client.onAckForced((id) => forced.push(id));
		await new Promise((resolve) => setTimeout(resolve, 20));
		r.clock.advance(FORCED_ACK_MS);
		expect(forced).toEqual(["r-1"]);
		expect(r.briefs).toHaveLength(1);

		let failing = 0;
		r.client.onWireLost(() => {
			failing += 1;
			throw new Error("the hook fails");
		});
		await r.stop();
		rigs = rigs.filter((made) => made !== r);
		expect(failing).toBe(1);
		expect(await r.client.call("tools.list", { conversationId: "c" })).toMatchObject({
			error: { class: "upstream_failed" },
		});
		expect(r.client.post("r-1", { text: "after the stop" })).toMatchObject({
			refusal: "not_connected",
		});
	});

	it("writes its one line to standard error by default", async () => {
		const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		try {
			const client = new WireClient({
				pkg: testPackage(),
				instance: { home: "", dataDir: "", machine: {} },
				env: {},
			});
			expect(await client.connect()).toBe(EXIT.misconfigured);
			expect(write).toHaveBeenCalledTimes(1);
		} finally {
			write.mockRestore();
		}
	});
});
