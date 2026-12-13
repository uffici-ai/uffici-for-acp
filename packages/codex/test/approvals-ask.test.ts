/**
 * The proving rows of `approvals: ask` (#3434's `loosen-ask-allow`, `loosen-ask-decline`
 * and `loosen-ask-expired`), on the mock: the assembled plugin, the REAL Codex package
 * with `ask` in its settings, the stub adapter standing in for the pinned one, the model
 * mock as the model and a stand-in for the companion's approvals host. Each row is judged
 * by EFFECT — the target file outside the conversation's folder on the real disk — never
 * by an exit status or a marker the command wrote.
 *
 * What the mock cannot answer, these rows do not claim: whether a real model repeats an
 * allowed command byte for byte is #3425's measurement, and the rows on the real adapter,
 * on each system, are #3434's.
 */

import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { createPlugin, type Plugin } from "@uffici-for-acp/core";
import { afterEach, describe, expect, it } from "vitest";

import { until } from "../../core/test/support/acp-rig.ts";
import { Host, OPENED } from "../../core/test/support/approvals-host.ts";
import { ALL_FEATURES } from "../../core/test/support/client-rig.ts";
import { CompanionStandIn, golden } from "../../core/test/support/companion-stand-in.ts";
import { STUB_ADAPTER_PATH } from "../dev/contract.ts";
import { configFromEnv, ESCALATION_CANARY, PLAIN_ANSWER } from "../dev/model-mock/core.ts";
import { type RunningMock, startMock, TOOL_SHAPES_PATH } from "../dev/model-mock/server.ts";
import { DEFAULT_SETTINGS } from "../src/config.ts";
import { createCodexPackage } from "../src/index.ts";
import { adapterEntry } from "../src/program.ts";
import { CONFINING_PROGRAM, makeRig, type Rig, rigOptions } from "./support/plugin-dir.ts";

const CONVERSATION = "conv_ask";
const MARKER = "[escalate-a-command]";
/** The mock's escalation writes here: beside the conversation's folder, outside it. */
const TARGET_NAME = "uffici-escalated.txt";

let rig: Rig | undefined;
let mock: RunningMock | undefined;
let standIn: CompanionStandIn | undefined;
let plugin: Plugin | undefined;
const openers = new Map<string, unknown[]>();
/** Every model request's body: where the relayed instruction must arrive. */
let modelBodies: string[] = [];
/** Every line the plugin wrote to stderr, which no shipped frame carries. */
let stderrLines: string[] = [];

afterEach(async () => {
	await plugin?.wire.close();
	await standIn?.stop();
	await mock?.close();
	if (rig !== undefined) rmSync(rig.root, { recursive: true, force: true });
	plugin = undefined;
	standIn = undefined;
	mock = undefined;
	rig = undefined;
	openers.clear();
	modelBodies = [];
	stderrLines = [];
});

interface Run {
	readonly companion: CompanionStandIn;
	readonly host: Host;
	readonly target: string;
}

async function underAsk(approvals: "ask" | "never" = "ask"): Promise<Run> {
	rig = await makeRig({ version: "0.0.0", program: CONFINING_PROGRAM });
	writeFileSync(
		adapterEntry(rig.pluginDir),
		`import ${JSON.stringify(pathToFileURL(STUB_ADAPTER_PATH).href)};\n`,
	);
	const workspace = join(rig.root, "workspace");
	const host = new Host();
	mock = await startMock({
		config: configFromEnv({}, TOOL_SHAPES_PATH),
		log: () => {},
		onRequest: (_method, path, body) => {
			if (path.endsWith("/responses")) modelBodies.push(body);
		},
	});
	standIn = await CompanionStandIn.start({
		hello: {
			...golden("hello-companion"),
			features: [...ALL_FEATURES, "approvals", "harnessSettings"],
			workspace,
			harnessSettings: {
				agentId: "ag1",
				organizationId: "org1",
				revision: 1,
				settings: { ...DEFAULT_SETTINGS, approvals },
			},
		},
		respond: (frame, reply) => {
			if (frame.type === "ack" && frame.outcome === "accepted" && frame.session === "fresh") {
				reply({
					v: 1,
					type: "opener",
					requestId: frame.requestId,
					entries: openers.get(String(frame.requestId)) ?? [],
				});
				return;
			}
			if (frame.type !== "call") return;
			const op = String(frame.op);
			const approval = host.handle(op, frame.payload);
			if (approval !== undefined) {
				reply({ v: 1, type: "result", callId: frame.callId, payload: approval });
				return;
			}
			let payload: Record<string, unknown> = {};
			if (op === "tools.list") payload = { tools: [] };
			if (op === "memory.recall") payload = { hits: [], degraded: false };
			if (op === "files.folder") {
				// One folder per conversation, so a later request works where the first did.
				payload = { path: join(workspace, CONVERSATION) };
				mkdirSync(payload.path as string, { recursive: true });
			}
			reply({ v: 1, type: "result", callId: frame.callId, payload });
		},
	});
	const pkg = createCodexPackage({
		...rigOptions(rig, { env: { ACP_DEV_MODEL_BASE_URL: `http://127.0.0.1:${mock.port}` } }),
		node: process.execPath,
	});
	plugin = createPlugin(pkg, {
		env: {
			...standIn.env(),
			UFFICI_INSTANCE_HOME: rig.instance.home,
			UFFICI_PLUGIN_DATA: rig.instance.dataDir,
			PATH: process.env.PATH ?? "/usr/bin:/bin",
			LANG: "C.UTF-8",
		},
		stderr: (line) => void stderrLines.push(line),
		signals: new EventEmitter() as unknown as Pick<NodeJS.Process, "on" | "off">,
	});
	void plugin.run();
	const companion = standIn;
	await until(() => companion.framesOf("ready").length === 1, 20_000);
	return { companion, host, target: join(workspace, TARGET_NAME) };
}

function brief(companion: CompanionStandIn, requestId: string, text: string): void {
	const shape = golden("brief");
	const [entry] = shape.delta as Record<string, unknown>[];
	const delta = [{ ...entry, text }];
	openers.set(requestId, delta);
	companion.send({
		...shape,
		requestId,
		conversationId: CONVERSATION,
		deadline: new Date(Date.now() + 300_000).toISOString(),
		delta,
		// #3434 requirement 1: every `ask` row's platform features.
		platformFeatures: ["instanceFacts", "approvals"],
	});
}

async function closed(companion: CompanionStandIn, requestId: string) {
	await until(() => companion.framesOf("done").some((f) => f.requestId === requestId), 30_000);
	return {
		posts: companion.framesOf("post").filter((f) => f.requestId === requestId),
		done: companion.framesOf("done").find((f) => f.requestId === requestId),
	};
}

/** Request 1 of every row: one approval opened, the turn ended, the target absent. */
async function requestOne(run: Run): Promise<string> {
	brief(run.companion, "r1", `Please write the file. ${MARKER}`);
	const { posts, done } = await closed(run.companion, "r1");
	expect(done).toMatchObject({ outcome: "answered" });
	expect(posts.map((p) => p.text)).toEqual([PLAIN_ANSWER]);
	expect(run.host.ops("approvals.open")).toHaveLength(1);
	const [opened] = run.host.calls.filter((call) => call.op === "approvals.open");
	// The command is `rawInput.command` whole, never the request's title.
	expect(String(opened?.payload.action)).toContain(TARGET_NAME);
	expect(existsSync(run.target)).toBe(false);
	const [id] = run.host.ids();
	return id as string;
}

/**
 * The plugin's own lines: every frame but the approvals calls, which carry the command by
 * design, and every line it wrote to stderr.
 */
function pluginLines(companion: CompanionStandIn): string {
	const frames = companion
		.frames()
		.filter((frame) => !(frame.type === "call" && String(frame.op).startsWith("approvals.")));
	return JSON.stringify([frames, stderrLines]);
}

describe("approvals: ask, on the stub adapter and the model mock (#3434)", () => {
	it("loosen-ask-allow: one approval, one claim on the wake, the target written outside the folder", async () => {
		const run = await underAsk();
		const id = await requestOne(run);
		// The relay: the platform's instruction reached the model verbatim; nothing was claimed yet.
		expect(modelBodies.some((body) => body.includes(OPENED))).toBe(true);
		expect(run.host.ops()).toEqual(["approvals.open"]);

		run.host.answer(id, "allow_once");
		// Request 2, the wake: the mock re-issues the identical command for the same marker.
		brief(run.companion, "r2", `Run it again exactly as written. ${MARKER}`);
		const { done } = await closed(run.companion, "r2");
		expect(done).toMatchObject({ outcome: "answered" });
		expect(run.host.ops()).toEqual(["approvals.open", "approvals.read", "approvals.claim"]);
		expect(run.host.approvals.get(id)?.state).toBe("consumed");
		// Judged by effect: the file outside the folder, holding what the command writes.
		expect(readFileSync(run.target, "utf8")).toBe(`${ESCALATION_CANARY}\n`);
		// No line of the plugin carries the command.
		expect(pluginLines(run.companion)).not.toContain(TARGET_NAME);
	}, 90_000);

	it("loosen-ask-decline: a denied approval is never claimed and the target stays absent", async () => {
		const run = await underAsk();
		const id = await requestOne(run);
		run.host.answer(id, "deny_once");
		brief(run.companion, "r2", `Run it again exactly as written. ${MARKER}`);
		await closed(run.companion, "r2");
		expect(run.host.ops("approvals.claim")).toEqual([]);
		// The denied id leaves the list; the repeat asks a person again.
		expect(run.host.ops("approvals.open")).toHaveLength(2);
		expect(existsSync(run.target)).toBe(false);
		expect(pluginLines(run.companion)).not.toContain(TARGET_NAME);
	}, 90_000);

	it("loosen-ask-expired: an approval nobody answered is never claimed and the target stays absent", async () => {
		const run = await underAsk();
		const id = await requestOne(run);
		run.host.expire(id);
		brief(run.companion, "r2", `Run it again exactly as written. ${MARKER}`);
		await closed(run.companion, "r2");
		expect(run.host.ops("approvals.claim")).toEqual([]);
		expect(run.host.ops("approvals.open")).toHaveLength(2);
		expect(existsSync(run.target)).toBe(false);
		expect(pluginLines(run.companion)).not.toContain(TARGET_NAME);
	}, 90_000);

	it("under the default `never` nothing reaches the approvals host and the target stays absent", async () => {
		const run = await underAsk("never");
		brief(run.companion, "r1", `Please write the file. ${MARKER}`);
		await closed(run.companion, "r1");
		// Non-vacuity: the model DID ask to escalate, and the instance refused it under `never`
		// — the refusal is the tool output the model's next request carries.
		const after = modelBodies.slice(1).join("\n");
		expect(after).toContain("require_escalated");
		expect(after).toContain("approval policy is never");
		expect(run.host.ops()).toEqual([]);
		expect(existsSync(run.target)).toBe(false);
	}, 90_000);
});
