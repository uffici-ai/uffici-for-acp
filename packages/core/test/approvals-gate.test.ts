/**
 * The permission gate (#3418): a harness's request to run a command outside its
 * sandbox becomes a platform approval under `approvals: ask`. The scripted agent asks;
 * a stand-in for the companion's approvals host answers `approvals.open|read|claim`.
 */

import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it, type Mock, vi } from "vitest";

import { JsonRpcConnection } from "../src/acp/jsonrpc.ts";
import {
	ACTION_MAX_CODE_POINTS,
	approvalsLine,
	PERMISSION_REQUESTS_EVENT,
	PermissionGate,
} from "../src/approvals/gate.ts";
import {
	OPEN_APPROVALS_FILE,
	OPEN_APPROVALS_MAX,
	OpenApprovals,
	readAvailability,
} from "../src/approvals/open-list.ts";
import { CORE_DOCTOR_LINES } from "../src/doctor/lines.ts";
import type {
	ClassifiedPermission,
	HarnessPackage,
	PermissionContext,
	PermissionRequest,
} from "../src/harness-package.ts";
import { ENDED_REQUEST_SENTENCES } from "../src/outcomes.ts";
import type { HarnessRequestPolicy } from "../src/permissions.ts";
import { AcpRig, type Message, until } from "./support/acp-rig.ts";
import { ALL_FEATURES } from "./support/client-rig.ts";
import { DECLARATION } from "./support/test-package.ts";

const FOLDER = "/work/conv";
const OPENED = "A person who manages agents was asked. End your turn and say so.";

/** The companion's approvals host, played by the stand-in. */
class Host {
	readonly calls: { op: string; payload: Message }[] = [];
	readonly approvals = new Map<
		string,
		{ action: string; state: "pending" | "usable" | "consumed" | "expired" | "denied" }
	>();
	refuseNextOpen: string | undefined;
	refuseNextClaim: string | undefined;
	unsupported = false;

	/** The test's `AnswerApproval`. */
	answer(id: string, verdict: "allow_once" | "deny_once"): void {
		const approval = this.approvals.get(id);
		if (approval !== undefined) approval.state = verdict === "allow_once" ? "usable" : "denied";
	}

	/** The test's `ExpireApproval`. */
	expire(id: string): void {
		const approval = this.approvals.get(id);
		if (approval !== undefined) approval.state = "expired";
	}

	ids(): string[] {
		return [...this.approvals.keys()];
	}

	ops(op?: string): string[] {
		return this.calls.map((call) => call.op).filter((name) => op === undefined || name === op);
	}

	error(op: string): { class: string; instruction: string } | undefined {
		if (!op.startsWith("approvals.") || !this.unsupported) return undefined;
		this.calls.push({ op, payload: {} });
		return {
			class: "upstream_failed",
			instruction: "Approvals are not available.",
			upstream: { class: "unsupported" },
		} as { class: string; instruction: string };
	}

	handle(op: string, payload: unknown): Record<string, unknown> | undefined {
		if (!op.startsWith("approvals.")) return undefined;
		const body = payload as Message;
		this.calls.push({ op, payload: body });
		if (op === "approvals.open") {
			if (this.refuseNextOpen !== undefined) {
				const refused = this.refuseNextOpen;
				this.refuseNextOpen = undefined;
				return { state: "refused", class: refused, instruction: `Refused: ${refused}.` };
			}
			for (const [approvalId, approval] of this.approvals) {
				if (approval.state === "pending") {
					return {
						state: "already_open",
						approvalId,
						sameAction: approval.action === body.action,
						instruction: "One is already open. End your turn.",
					};
				}
			}
			const approvalId = randomUUID();
			this.approvals.set(approvalId, { action: body.action as string, state: "pending" });
			return { state: "opened", approvalId, instruction: OPENED };
		}
		const approval = this.approvals.get(body.approvalId as string);
		if (approval === undefined) return { state: "not_found" };
		if (op === "approvals.read") {
			return approval.state === "usable"
				? { state: "usable", action: approval.action }
				: { state: approval.state };
		}
		if (this.refuseNextClaim !== undefined) {
			const refused = this.refuseNextClaim;
			this.refuseNextClaim = undefined;
			return { state: "refused", class: refused, instruction: `Refused: ${refused}.` };
		}
		if (approval.state !== "usable") return { state: approval.state };
		approval.state = "consumed";
		return { state: "granted", action: approval.action };
	}
}

const OPTIONS = [
	{ optionId: "allow_once", name: "Allow", kind: "allow_once" },
	{ optionId: "accept_execpolicy_amendment", name: "Always", kind: "allow_always" },
	{ optionId: "cancel", name: "Cancel", kind: "reject_once" },
];

const chunk = (text: string) => ({
	update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
});

/** The scripted agent's escalated command, as the pinned adapter sends one. */
const escalate = (command: string, kind = "execute") => ({
	request: {
		method: "session/request_permission",
		params: {
			sessionId: "$SID",
			toolCall: {
				toolCallId: randomUUID(),
				kind,
				status: "pending",
				title: "TITLE-NEVER-USED",
				rawInput: { command, cwd: FOLDER },
			},
			options: OPTIONS,
		},
	},
});

/** A package that classifies like the Codex one, by the working folder and rawInput.command. */
function classify(request: PermissionRequest, context?: PermissionContext): ClassifiedPermission {
	const call = request.toolCall as {
		kind?: string;
		rawInput?: { command?: unknown; cwd?: unknown };
	};
	if (call.kind === "edit") return { kind: "edit_outside" };
	const command = call.rawInput?.command;
	if (
		call.kind === "execute" &&
		typeof command === "string" &&
		context !== undefined &&
		call.rawInput?.cwd === context.folder
	) {
		return { kind: "command", action: command, onceOptionId: "allow_once" };
	}
	return { kind: "other" };
}

let rig: AcpRig | undefined;
afterEach(async () => {
	await rig?.stop();
	rig = undefined;
});

interface GateRig {
	readonly current: AcpRig;
	readonly host: Host;
	readonly gate: () => PermissionGate;
	readonly ask: Mock<NonNullable<HarnessRequestPolicy["ask"]>>;
}

async function gateRig(
	options: {
		features?: readonly string[];
		approvals?: "never" | "ask";
		pkg?: Partial<HarnessPackage>;
		host?: Host;
		sessionMap?: string;
	} = {},
): Promise<GateRig> {
	const host = options.host ?? new Host();
	const holder: { gate?: PermissionGate } = {};
	const ask = vi.fn((...args: Parameters<NonNullable<HarnessRequestPolicy["ask"]>>) =>
		(holder.gate as PermissionGate).ask(...args),
	);
	const policy: HarnessRequestPolicy = {
		approvals: () => options.approvals ?? "ask",
		ask,
		flushCounts: () => holder.gate?.flushCounts(),
	};
	const current = await AcpRig.start({
		features: options.features ?? [...ALL_FEATURES, "approvals"],
		folderFor: () => FOLDER,
		payloadFor: (op, payload) => host.handle(op, payload),
		errorFor: (op) => host.error(op),
		pkg: {
			classifyPermissionRequest: classify,
			answerUnexpectedRequest: () => ({ endTurn: false, declineOptionId: "cancel" }),
			...options.pkg,
		},
		client: { permissionPolicy: policy },
	});
	rig = current;
	holder.gate = new PermissionGate({
		wire: current.wire.client,
		dataDir: current.wire.standIn.env().UFFICI_PLUGIN_DATA as string,
		approvals: () => options.approvals ?? "ask",
		log: current.wire.client.log,
	});
	const gate = holder.gate;
	current.wire.client.onBrief((frame) => gate.noteBrief(frame));
	return { current, host, gate: () => holder.gate as PermissionGate, ask };
}

/** A brief for the conversation, naming approvals among the platform's features unless told not to. */
function brief(current: AcpRig, requestId: string, offers = true): Promise<void> {
	return current.brief(requestId, {
		conversationId: "c1",
		extra: { platformFeatures: offers ? ["approvals"] : ["other"] },
	});
}

function selected(current: AcpRig): string[] {
	return current.agent
		.answers()
		.filter((answer) => (answer.result as { outcome?: unknown } | undefined)?.outcome !== undefined)
		.map((answer) => {
			const outcome = (answer.result as { outcome: { outcome: string; optionId?: string } })
				.outcome;
			return outcome.outcome === "selected" ? (outcome.optionId as string) : "cancelled";
		});
}

function promptTexts(current: AcpRig): string[] {
	return current.agent.calls("session/prompt").map((call) => JSON.stringify(call.params));
}

describe("asking (requirements 4–7)", () => {
	it("opens, ends the turn cancel-first, then relays the instruction verbatim in one approval part", async () => {
		const { current, host } = await gateRig();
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
		await current.agent.behave(
			"session/prompt",
			{ steps: [chunk("first"), escalate("touch /outside"), { waitCancel: {} }] },
			true,
		);
		await current.agent.behave("session/prompt", { steps: [chunk("I asked a person.")] });
		await brief(current, "r1");
		expect(await current.closed("r1")).toMatchObject({ outcome: "answered" });
		notify.mockRestore();
		answer.mockRestore();
		expect(acts.filter((act) => act === "session/cancel" || act.startsWith("answer:"))).toEqual([
			"session/cancel",
			"answer:cancelled",
		]);
		expect(host.ops()).toEqual(["approvals.open"]);
		expect(host.calls[0]?.payload).toMatchObject({
			requestId: "r1",
			kind: "harness_command",
			action: "touch /outside",
		});
		const prompts = promptTexts(current);
		expect(prompts).toHaveLength(2);
		expect(prompts[1]).toContain("uffici-part:approval:");
		expect(prompts[1]).toContain(OPENED);
		expect(current.posts("r1").map((post) => post.text)).toEqual(["first\n\nI asked a person."]);
	});

	it("ends the turn the same way, with its instruction, for each refusal", async () => {
		for (const refused of ["ask_unavailable", "terms_overdue", "approvals_off"]) {
			const { current, host } = await gateRig();
			host.refuseNextOpen = refused;
			await current.agent.behave(
				"session/prompt",
				{ steps: [escalate("touch /outside"), { waitCancel: {} }] },
				true,
			);
			await current.agent.behave("session/prompt", { steps: [chunk("relayed")] });
			await brief(current, "r1");
			await current.closed("r1");
			expect(selected(current)).toEqual(["cancelled"]);
			const prompts = promptTexts(current);
			expect(prompts).toHaveLength(2);
			expect(prompts[1]).toContain(`Refused: ${refused}.`);
			expect(current.posts("r1").map((post) => post.text)).toEqual(["relayed"]);
			await current.stop();
			rig = undefined;
		}
	});

	it("sends no action over 8,192 code points: no open, the kind's sentence", async () => {
		const { current, host } = await gateRig();
		// Code points, not UTF-16 units: an astral character is one.
		const long = "😀".repeat(ACTION_MAX_CODE_POINTS + 1);
		await current.agent.behave("session/prompt", {
			steps: [escalate(long), { waitCancel: {} }],
		});
		await brief(current, "r1");
		await current.closed("r1");
		expect(host.ops()).toEqual([]);
		expect(current.posts("r1").map((post) => post.text)).toEqual([ENDED_REQUEST_SENTENCES.command]);
		expect(current.agent.calls("session/prompt")).toHaveLength(1);
		// At the bound exactly, it is sent.
		await current.agent.behave(
			"session/prompt",
			{ steps: [escalate("😀".repeat(ACTION_MAX_CODE_POINTS)), { waitCancel: {} }] },
			true,
		);
		await current.agent.behave("session/prompt", { steps: [chunk("ok")] });
		await brief(current, "r2");
		await current.closed("r2");
		expect(host.ops()).toEqual(["approvals.open"]);
	});

	it("ends a second command in the follow-up through endTurn, opening nothing: one follow-up per request", async () => {
		const { current, host } = await gateRig();
		await current.agent.behave(
			"session/prompt",
			{ steps: [escalate("touch /a"), { waitCancel: {} }] },
			true,
		);
		await current.agent.behave(
			"session/prompt",
			{ steps: [chunk("asked; "), escalate("touch /b"), { waitCancel: {} }] },
			true,
		);
		await current.agent.behave("session/prompt", { steps: [chunk("never")] });
		await brief(current, "r1");
		await current.closed("r1");
		expect(host.ops()).toEqual(["approvals.open"]);
		expect(current.agent.calls("session/prompt")).toHaveLength(2);
		expect(current.agent.calls("session/cancel")).toHaveLength(2);
		expect(selected(current)).toEqual(["cancelled", "cancelled"]);
	});

	it("prompts the relay at most once per request, whatever the policy answers", async () => {
		const current = await AcpRig.start({
			folderFor: () => FOLDER,
			pkg: { classifyPermissionRequest: classify },
			client: {
				permissionPolicy: {
					approvals: () => "ask",
					ask: async () => ({ answer: "end_turn", relay: "Relay me." }),
				},
			},
		});
		rig = current;
		await current.agent.behave(
			"session/prompt",
			{ steps: [escalate("touch /a"), { waitCancel: {} }] },
			true,
		);
		await current.agent.behave("session/prompt", {
			steps: [escalate("touch /b"), { waitCancel: {} }],
		});
		await brief(current, "r1");
		await current.closed("r1");
		expect(current.agent.calls("session/prompt")).toHaveLength(2);
	});

	it("declines every other kind with cancel, sending nothing to the platform", async () => {
		const { current, host } = await gateRig();
		await current.agent.behave("session/prompt", {
			steps: [escalate("edit", "edit"), chunk("went on")],
		});
		await brief(current, "r1");
		await current.closed("r1");
		expect(selected(current)).toEqual(["cancel"]);
		expect(host.ops()).toEqual([]);
		expect(current.statusReports().some((report) => report.ready === false)).toBe(false);
	});
});

/** Opens an approval for `command` on r1 and answers it; returns its id. */
async function openAndAnswer(
	gateRigged: GateRig,
	command: string,
	verdict: "allow_once" | "deny_once" = "allow_once",
): Promise<string> {
	const { current, host } = gateRigged;
	await current.agent.behave(
		"session/prompt",
		{ steps: [escalate(command), { waitCancel: {} }] },
		true,
	);
	await current.agent.behave("session/prompt", { steps: [chunk("asked")] }, true);
	await brief(current, "r1");
	await current.closed("r1");
	const id = host.ids().at(-1) as string;
	host.answer(id, verdict);
	host.calls.length = 0;
	return id;
}

describe("the claim (requirements 8–10)", () => {
	it("claims at the moment of use, once, byte for byte; a second identical ask opens anew", async () => {
		const rigged = await gateRig();
		const { current, host } = rigged;
		const id = await openAndAnswer(rigged, "touch /outside");
		// The answer's own request: the agent does not repeat it — nothing is read or claimed.
		await current.agent.behave("session/prompt", { steps: [chunk("ok, waiting")] }, true);
		await brief(current, "r2");
		await current.closed("r2");
		expect(host.ops()).toEqual([]);
		// A later request (an unrelated message): the harness asks for exactly that command.
		await current.agent.behave(
			"session/prompt",
			{
				steps: [
					escalate("touch /outside"),
					chunk("ran it"),
					escalate("touch /outside"),
					{ waitCancel: {} },
				],
			},
			true,
		);
		await current.agent.behave("session/prompt", { steps: [chunk("asked again")] });
		await brief(current, "r3");
		await current.closed("r3");
		expect(host.ops()).toEqual(["approvals.read", "approvals.claim", "approvals.open"]);
		expect(host.calls[0]?.payload).toMatchObject({ approvalId: id, requestId: "r3" });
		expect(selected(current).slice(-2)).toEqual(["allow_once", "cancelled"]);
		// No brief and no prompt part carried the command.
		for (const text of promptTexts(current)) expect(text).not.toContain("touch /outside");
	});

	it("opens anew and claims nothing for another command, or the same bytes with a trailing space", async () => {
		for (const other of ["touch /elsewhere", "touch /outside "]) {
			const rigged = await gateRig();
			const { current, host } = rigged;
			const id = await openAndAnswer(rigged, "touch /outside");
			await current.agent.behave(
				"session/prompt",
				{ steps: [escalate(other), { waitCancel: {} }] },
				true,
			);
			await current.agent.behave("session/prompt", { steps: [chunk("asked")] });
			await brief(current, "r2");
			await current.closed("r2");
			expect(host.ops()).toEqual(["approvals.read", "approvals.open"]);
			expect(host.approvals.get(id)?.state).toBe("usable");
			expect(selected(current).at(-1)).toBe("cancelled");
			await current.stop();
			rig = undefined;
		}
	});

	it("opens anew on a claim answering consumed; ends with the instruction on a refused claim", async () => {
		const rigged = await gateRig();
		const { current, host } = rigged;
		const id = await openAndAnswer(rigged, "touch /outside");
		// Consumed between the read and the claim.
		const handle = host.handle.bind(host);
		const consumeOnRead = vi.spyOn(host, "handle").mockImplementation((op, payload) => {
			const answer = handle(op, payload);
			if (op === "approvals.read") (host.approvals.get(id) as { state: string }).state = "consumed";
			return answer;
		});
		await current.agent.behave(
			"session/prompt",
			{ steps: [escalate("touch /outside"), { waitCancel: {} }] },
			true,
		);
		await current.agent.behave("session/prompt", { steps: [chunk("asked")] }, true);
		await brief(current, "r2");
		await current.closed("r2");
		consumeOnRead.mockRestore();
		expect(host.ops()).toEqual(["approvals.read", "approvals.claim", "approvals.open"]);
		for (const refused of ["terms_overdue", "approvals_off"]) {
			const latest = host.ids().at(-1) as string;
			host.answer(latest, "allow_once");
			host.calls.length = 0;
			host.refuseNextClaim = refused;
			await current.agent.behave(
				"session/prompt",
				{ steps: [escalate("touch /outside"), { waitCancel: {} }] },
				true,
			);
			await current.agent.behave("session/prompt", { steps: [chunk("relayed")] }, true);
			await brief(current, `r-${refused}`);
			await current.closed(`r-${refused}`);
			expect(host.ops()).toEqual(["approvals.read", "approvals.claim"]);
			expect(promptTexts(current).at(-1)).toContain(`Refused: ${refused}.`);
		}
	});

	it("drops the id and opens anew when the granted action's bytes differ from the request's", async () => {
		const rigged = await gateRig();
		const { current, host } = rigged;
		const id = await openAndAnswer(rigged, "touch /outside");
		const handle = host.handle.bind(host);
		vi.spyOn(host, "handle").mockImplementation((op, payload) => {
			const answer = handle(op, payload);
			return op === "approvals.claim" && answer?.state === "granted"
				? { ...answer, action: "touch /OUTSIDE" }
				: answer;
		});
		await current.agent.behave(
			"session/prompt",
			{ steps: [escalate("touch /outside"), { waitCancel: {} }] },
			true,
		);
		await current.agent.behave("session/prompt", { steps: [chunk("asked")] });
		await brief(current, "r2");
		await current.closed("r2");
		expect(host.ops()).toEqual(["approvals.read", "approvals.claim", "approvals.open"]);
		expect(selected(current).at(-1)).toBe("cancelled");
		const dataDir = current.wire.standIn.env().UFFICI_PLUGIN_DATA as string;
		expect(new OpenApprovals(dataDir).newestFirst("c1")).not.toContain(id);
	});

	it("drops an expired or denied id at the next read, and keeps a pending one", async () => {
		for (const fate of ["expire", "deny_once", "pending"] as const) {
			const rigged = await gateRig();
			const { current, host } = rigged;
			const id = await openAndAnswer(rigged, "touch /outside", "deny_once");
			if (fate === "expire") host.expire(id);
			if (fate === "pending") (host.approvals.get(id) as { state: string }).state = "pending";
			const list = () => new OpenApprovals(current.wire.standIn.env().UFFICI_PLUGIN_DATA as string);
			expect(list().newestFirst("c1")).toEqual([id]);
			await current.agent.behave(
				"session/prompt",
				{ steps: [escalate("touch /other"), { waitCancel: {} }] },
				true,
			);
			await current.agent.behave("session/prompt", { steps: [chunk("asked")] });
			await brief(current, "r2");
			await current.closed("r2");
			expect(host.ops()[0]).toBe("approvals.read");
			expect(list().newestFirst("c1").includes(id)).toBe(fate === "pending");
			await current.stop();
			rig = undefined;
		}
	});

	it("survives a restart: the persisted list's id is read and claimed once", async () => {
		const host = new Host();
		const first = await gateRig({ host });
		await openAndAnswer(first, "touch /outside");
		const dataDir = first.current.wire.standIn.env().UFFICI_PLUGIN_DATA as string;
		const persisted = readFileSync(join(dataDir, OPEN_APPROVALS_FILE), "utf8");
		await first.current.stop();
		rig = undefined;
		const second = await gateRig({ host });
		const secondDir = second.current.wire.standIn.env().UFFICI_PLUGIN_DATA as string;
		writeFileSync(join(secondDir, OPEN_APPROVALS_FILE), persisted);
		// A new gate over the file, as a restarted plugin builds.
		const restarted = new PermissionGate({
			wire: second.current.wire.client,
			dataDir: secondDir,
			approvals: () => "ask",
			log: second.current.wire.client.log,
		});
		second.current.wire.client.onBrief((frame) => restarted.noteBrief(frame));
		second.ask.mockImplementation((...args: Parameters<NonNullable<HarnessRequestPolicy["ask"]>>) =>
			restarted.ask(...args),
		);
		await second.current.agent.behave("session/prompt", {
			steps: [escalate("touch /outside"), chunk("ran")],
		});
		await brief(second.current, "r9");
		await second.current.closed("r9");
		expect(host.ops()).toEqual(["approvals.read", "approvals.claim"]);
		expect(selected(second.current)).toEqual(["allow_once"]);
	});
});

describe("after an allowed command (requirement 17)", () => {
	it("stops with the process group, rewrites the kept settings while stopped, then layoutHome, detectDrift, start — a repairable drift skips nothing", async () => {
		const order: string[] = [];
		let revision = 0;
		const persistKept = vi.fn(async () => {
			order.push("persistKept");
		});
		const settings = { current: () => ({ model: `m${++revision}` }), persistKept };
		const started: unknown[] = [];
		const host = new Host();
		let agent!: AcpRig["agent"];
		const holder: { gate?: PermissionGate } = {};
		const current = await AcpRig.start({
			agentSetup: (scripted) => {
				agent = scripted;
			},
			features: [...ALL_FEATURES, "approvals"],
			folderFor: () => FOLDER,
			payloadFor: (op, payload) => host.handle(op, payload),
			pkg: {
				classifyPermissionRequest: classify,
				layoutHome: async () => {
					order.push("layoutHome");
				},
				// A repairable drift (the configuration's hash) answers; it never throws.
				detectDrift: async () => {
					order.push("detectDrift");
					return ["config_hash"];
				},
				start: async (_instance, _env, values) => {
					order.push("start");
					started.push(values);
					return agent.command();
				},
			},
			client: {
				settings,
				permissionPolicy: {
					approvals: () => "ask",
					ask: (...args) => (holder.gate as PermissionGate).ask(...args),
				},
			},
		});
		rig = current;
		const gate = new PermissionGate({
			wire: current.wire.client,
			dataDir: current.wire.standIn.env().UFFICI_PLUGIN_DATA as string,
			approvals: () => "ask",
			log: current.wire.client.log,
		});
		holder.gate = gate;
		current.wire.client.onBrief((frame) => gate.noteBrief(frame));
		const approval = randomUUID();
		host.approvals.set(approval, { action: "touch /outside", state: "usable" });
		new OpenApprovals(current.wire.standIn.env().UFFICI_PLUGIN_DATA as string).add("c1", approval);
		// The gate read the list at its construction: a fresh one reads the id.
		const fresh = new PermissionGate({
			wire: current.wire.client,
			dataDir: current.wire.standIn.env().UFFICI_PLUGIN_DATA as string,
			approvals: () => "ask",
			log: current.wire.client.log,
		});
		current.wire.client.onBrief((frame) => fresh.noteBrief(frame));
		holder.gate = fresh;
		const stop = vi.spyOn(current.client, "restartAdapter");
		const kill = vi.spyOn(process, "kill");
		order.length = 0;
		await current.agent.behave("session/prompt", {
			steps: [escalate("touch /outside"), chunk("ran it")],
		});
		await brief(current, "r1");
		await current.closed("r1");
		await until(() => started.length === 2);
		expect(stop).toHaveBeenCalledTimes(1);
		expect(stop.mock.calls[0]?.[0]).toMatchObject({ killProcessGroup: true });
		expect(kill.mock.calls.some((call) => (call[0] as number) < 0)).toBe(true);
		kill.mockRestore();
		expect(order).toEqual(["persistKept", "layoutHome", "detectDrift", "start"]);
		// The start is built from the settings in memory at that start, never a file.
		expect(started).toEqual([{ model: "m1" }, { model: "m2" }]);
		expect(selected(current)).toEqual(["allow_once"]);
	});
});

describe("fallbacks (requirement 11)", () => {
	it("answers unavailable with no approvals in the hello, the brief, or an unsupported answer", async () => {
		const cases: [string, Parameters<typeof gateRig>[0], boolean, string][] = [
			["hello", { features: [...ALL_FEATURES] }, true, "companion"],
			["brief", {}, false, "host"],
			["unsupported", {}, true, "platform"],
		];
		for (const [name, options, offers, availability] of cases) {
			const host = new Host();
			if (name === "unsupported") host.unsupported = true;
			const { current } = await gateRig({ ...options, host });
			await current.agent.behave("session/prompt", {
				steps: [escalate("touch /outside"), { waitCancel: {} }],
			});
			await brief(current, "r1", offers);
			await current.closed("r1");
			expect(current.closedLine("r1")).toMatchObject({ row: "approvals_unavailable" });
			const dataDir = current.wire.standIn.env().UFFICI_PLUGIN_DATA as string;
			expect(readAvailability(dataDir)).toBe(availability);
			await current.stop();
			rig = undefined;
		}
	});

	it("never calls ask under `never` (a spy)", async () => {
		const { current, ask, host } = await gateRig({ approvals: "never" });
		await current.agent.behave("session/prompt", {
			steps: [escalate("touch /outside"), chunk("on")],
		});
		await brief(current, "r1");
		await current.closed("r1");
		expect(ask).not.toHaveBeenCalled();
		expect(host.ops()).toEqual([]);
	});

	it("gives the doctor's approvals line, and reads `not offered by this host` as no failure", async () => {
		expect(CORE_DOCTOR_LINES.map((line) => line.id)).toContain("approvals");
		const { mkdtempSync, writeFileSync: write } = await import("node:fs");
		const { tmpdir } = await import("node:os");
		const dataDir = mkdtempSync(join(tmpdir(), "appr-"));
		const instance = { home: "/h", dataDir, machine: {} };
		const line = approvalsLine(DECLARATION);
		expect(await line.run(instance)).toEqual({
			ok: true,
			text: "approvals: never (nobody is asked)",
		});
		write(
			join(dataDir, "settings.json"),
			JSON.stringify({
				agentId: randomUUID(),
				orgId: randomUUID(),
				revision: 1,
				settings: { approvals: "ask" },
			}),
		);
		const texts: Record<string, { ok: boolean; text: string }> = {};
		for (const availability of [undefined, "available", "companion", "platform", "host"]) {
			if (availability !== undefined) {
				write(join(dataDir, OPEN_APPROVALS_FILE), JSON.stringify({ open: {}, availability }));
			}
			texts[availability ?? "none"] = await line.run(instance);
		}
		expect(texts.companion).toMatchObject({
			ok: false,
			text: expect.stringContaining("newer companion"),
		});
		expect(texts.platform).toMatchObject({
			ok: false,
			text: expect.stringContaining("newer platform"),
		});
		expect(texts.host).toEqual({ ok: true, text: "approvals: not offered by this host" });
		expect(texts.available?.ok).toBe(true);
		expect(texts.none?.ok).toBe(true);
	});
});

describe("what the gate writes and says (requirements 7, 13, 14)", () => {
	it("never carries the command in a log line; the list holds ids only; the counts line is closed", async () => {
		const MARK = "MARK-3418-command";
		const rigged = await gateRig();
		const { current } = rigged;
		await openAndAnswer(rigged, `touch /${MARK}`);
		await current.agent.behave("session/prompt", {
			steps: [escalate(`touch /${MARK}`), chunk("ran")],
		});
		await brief(current, "r2");
		await current.closed("r2");
		current.client.flushCounts();
		for (const line of current.logs) expect(JSON.stringify(line)).not.toContain(MARK);
		const dataDir = current.wire.standIn.env().UFFICI_PLUGIN_DATA as string;
		const file = readFileSync(join(dataDir, OPEN_APPROVALS_FILE), "utf8");
		expect(file).not.toContain(MARK);
		const counts = current.logs.filter((line) => line[1] === PERMISSION_REQUESTS_EVENT);
		expect(counts.map((line) => line[2])).toEqual([
			{ event: PERMISSION_REQUESTS_EVENT, kind: "command", answer: "opened", count: 1 },
			{ event: PERMISSION_REQUESTS_EVENT, kind: "command", answer: "granted", count: 1 },
		]);
	});

	it("sends no option but allow_once on any path (the one sender)", async () => {
		const rigged = await gateRig();
		const { current } = rigged;
		await openAndAnswer(rigged, "touch /outside");
		await current.agent.behave("session/prompt", {
			steps: [escalate("touch /outside"), chunk("ran")],
		});
		await brief(current, "r2");
		await current.closed("r2");
		for (const option of selected(current)) expect(["allow_once", "cancelled"]).toContain(option);
	});
});

describe("the open list (requirement 8)", () => {
	it("keeps at most five ids per conversation, newest first, ids only, mode 0600", async () => {
		const { mkdtempSync, statSync } = await import("node:fs");
		const { tmpdir } = await import("node:os");
		const dataDir = mkdtempSync(join(tmpdir(), "list-"));
		const list = new OpenApprovals(dataDir);
		const ids = Array.from({ length: OPEN_APPROVALS_MAX + 1 }, () => randomUUID());
		for (const id of ids) list.add("c1", id);
		list.add("c1", "not-an-id");
		list.add("bad conversation id", randomUUID());
		const reread = new OpenApprovals(dataDir);
		expect(reread.newestFirst("c1")).toEqual(ids.slice(1).reverse());
		expect(reread.newestFirst("bad conversation id")).toEqual([]);
		expect(statSync(join(dataDir, OPEN_APPROVALS_FILE)).mode & 0o777).toBe(0o600);
		reread.remove("c1", ids[3] as string);
		expect(new OpenApprovals(dataDir).newestFirst("c1")).not.toContain(ids[3]);
		writeFileSync(join(dataDir, OPEN_APPROVALS_FILE), "{not json");
		expect(new OpenApprovals(dataDir).newestFirst("c1")).toEqual([]);
	});
});
