/**
 * Applying a settings block on a running instance (#3431 requirements 6, 9 and 30),
 * against the scripted agent and the core's ONE restart: an answer in flight is never
 * cut, blocks arriving during the wait coalesce into one restart, every start is built
 * from `forStart()` whatever `settings.json` holds, and the rebuild after an approved
 * command writes the kept block again.
 */

import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { ClassifiedPermission } from "../src/harness-package.ts";
import {
	approvalsOf,
	HarnessSettingsState,
	SETTINGS_FILE,
	SettingsApplier,
	type SettingsBlock,
} from "../src/settings.ts";
import { AcpRig, until } from "./support/acp-rig.ts";
import { DECLARATION } from "./support/test-package.ts";

let rig: AcpRig | undefined;
afterEach(async () => {
	vi.restoreAllMocks();
	await rig?.stop();
	rig = undefined;
});

const chunk = (text: string) => ({
	update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
});

function block(revision: number, settings: Record<string, unknown>): SettingsBlock {
	return { agentId: "ag1", organizationId: "org1", revision, settings };
}

/** A rig whose client holds the real settings state, the starts recorded. */
async function settingsRig(options: { ask?: boolean } = {}) {
	const started: Record<string, unknown>[] = [];
	let state!: HarnessSettingsState;
	let agentRef!: AcpRig["agent"];
	const current = await AcpRig.start({
		noBoot: true,
		agentSetup: (agent) => {
			agentRef = agent;
		},
		pkg: {
			settingsDeclaration: DECLARATION,
			start: async (_instance, _env, values) => {
				started.push({ ...values });
				return agentRef.command();
			},
			...(options.ask === true
				? {
						classifyPermissionRequest: (): ClassifiedPermission => ({
							kind: "command",
							onceOptionId: "a1",
						}),
					}
				: {}),
		},
		client: {
			// The state needs the rig's data directory: the holder reaches it once made.
			settings: { forStart: () => state.forStart(), persistKept: () => state.persistKept() },
			permissionPolicy: {
				approvals: () => approvalsOf(state),
				ask: async () => ({ answer: "allow_once", optionId: "a1" }),
			},
		},
	});
	const dataDir = current.wire.standIn.env().UFFICI_PLUGIN_DATA as string;
	state = new HarnessSettingsState(DECLARATION, dataDir);
	state.boot({
		block: block(1, options.ask === true ? { approvals: "ask" } : {}),
		source: "companion",
	});
	await current.client.boot();
	await state.persistKept();
	const applier = new SettingsApplier({
		state,
		pkg: current.pkg,
		instance: () => ({ home: "/home/agent", dataDir, machine: {} }),
		client: current.client,
		clock: current.wire.clock,
		log: current.wire.client.log,
		report: () => {},
	});
	return { current, started, state, applier, dataDir };
}

describe("a block applied on a running instance", () => {
	it("restarts only after the answer in flight ends, once, on the newest of two blocks", async () => {
		const made = await settingsRig();
		rig = made.current;
		const current = made.current;
		await current.agent.behave(
			"session/prompt",
			{ steps: [{ waitGo: true }, chunk("first")] },
			true,
		);
		await current.brief("r1", { conversationId: "c1" });
		await until(() => current.agent.calls("session/prompt").length === 1);
		made.applier.receive({ v: 1, type: "settings", ...block(2, { model: "b" }) });
		await new Promise((resolve) => setTimeout(resolve, 30));
		made.applier.receive({ v: 1, type: "settings", ...block(3, { model: "c" }) });
		await new Promise((resolve) => setTimeout(resolve, 30));
		// Still the one start: the answer in flight holds the restart.
		expect(made.started).toHaveLength(1);
		expect(made.state.compose(undefined, current.client.promptsInFlight())).toMatchObject({
			openAnswers: 1,
			keys: { model: { state: "waiting" } },
		});
		current.agent.go();
		await current.closed("r1");
		await until(() => made.started.length === 2);
		await made.applier.idle;
		expect(made.started).toEqual([
			{ model: "a", folders: [], approvals: "never" },
			{ model: "c", folders: [], approvals: "never" },
		]);
		expect(current.posts("r1").map((post) => post.text)).toEqual(["first"]);
		expect(JSON.parse(readFileSync(join(made.dataDir, SETTINGS_FILE), "utf8")).revision).toBe(3);
	});

	it("builds every start from forStart(), whatever settings.json holds", async () => {
		const made = await settingsRig();
		rig = made.current;
		rmSync(join(made.dataDir, SETTINGS_FILE));
		made.applier.receive({ v: 1, type: "settings", ...block(2, { model: "b" }) });
		await until(() => made.started.length === 2);
		await made.applier.idle;
		expect(made.started[1]).toEqual({ model: "b", folders: [], approvals: "never" });
		expect(existsSync(join(made.dataDir, SETTINGS_FILE))).toBe(true);
	});

	it("rebuilds after an approved command from forStart(), writing the kept block again", async () => {
		const made = await settingsRig({ ask: true });
		rig = made.current;
		const current = made.current;
		expect(approvalsOf(made.state)).toBe("ask");
		await current.agent.behave(
			"session/prompt",
			{
				steps: [
					{
						request: {
							method: "session/request_permission",
							params: {
								sessionId: "$SID",
								toolCall: { toolCallId: "p1", title: "run" },
								options: [
									{ optionId: "a1", name: "Allow", kind: "allow_once" },
									{ optionId: "r1", name: "Reject", kind: "reject_once" },
								],
							},
						},
					},
					chunk("ran it"),
				],
			},
			true,
		);
		rmSync(join(made.dataDir, SETTINGS_FILE));
		await current.brief("r1", { conversationId: "c1" });
		await current.closed("r1");
		await until(() => made.started.length === 2);
		expect(made.started[1]).toEqual(made.started[0]);
		expect(JSON.parse(readFileSync(join(made.dataDir, SETTINGS_FILE), "utf8"))).toMatchObject({
			revision: 1,
			settings: { approvals: "ask" },
		});
	});
});
