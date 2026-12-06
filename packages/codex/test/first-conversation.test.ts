/**
 * The first conversation, judged on the mock (#3263's core row, reduced for the
 * real-Codex trial): the assembled plugin, the REAL Codex package, the stub adapter
 * standing in for the pinned one, and the model mock as the model — no model key, no
 * sign-in. A plain turn posts the model's answer and closes `answered`; a turn the
 * model fails posts nothing and closes `error` with its class.
 */

import { EventEmitter } from "node:events";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { createPlugin, OUTCOMES, type Plugin } from "@uffici-for-acp/core";
import { afterEach, describe, expect, it } from "vitest";

import { until } from "../../core/test/support/acp-rig.ts";
import { ALL_FEATURES } from "../../core/test/support/client-rig.ts";
import { CompanionStandIn, golden } from "../../core/test/support/companion-stand-in.ts";
import { STUB_ADAPTER_PATH } from "../dev/contract.ts";
import { configFromEnv, ERROR_CANARY, PLAIN_ANSWER } from "../dev/model-mock/core.ts";
import { type RunningMock, startMock, TOOL_SHAPES_PATH } from "../dev/model-mock/server.ts";
import { createCodexPackage } from "../src/index.ts";
import { adapterEntry } from "../src/program.ts";
import { CONFINING_PROGRAM, makeRig, type Rig, rigOptions } from "./support/plugin-dir.ts";

let rig: Rig | undefined;
let mock: RunningMock | undefined;
let standIn: CompanionStandIn | undefined;
let plugin: Plugin | undefined;
const openers = new Map<string, unknown[]>();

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
});

async function firstConversation(): Promise<CompanionStandIn> {
	// A development plugin directory: the only place the mock's seam is honoured.
	rig = await makeRig({ version: "0.0.0", program: CONFINING_PROGRAM });
	writeFileSync(
		adapterEntry(rig.pluginDir),
		`import ${JSON.stringify(pathToFileURL(STUB_ADAPTER_PATH).href)};\n`,
	);
	const workspace = join(rig.root, "workspace");
	mock = await startMock({ config: configFromEnv({}, TOOL_SHAPES_PATH), log: () => {} });
	standIn = await CompanionStandIn.start({
		hello: { ...golden("hello-companion"), features: [...ALL_FEATURES], workspace },
		respond: (frame, reply) => {
			if (frame.type === "ack" && frame.outcome === "accepted" && frame.session === "fresh") {
				// A fresh session opens on the conversation so far: here, the brief's delta.
				reply({
					v: 1,
					type: "opener",
					requestId: frame.requestId,
					entries: openers.get(String(frame.requestId)) ?? [],
				});
				return;
			}
			if (frame.type !== "call") return;
			let payload: Record<string, unknown> = {};
			if (frame.op === "tools.list") payload = { tools: [] };
			if (frame.op === "files.folder") {
				// The companion's conversation folder: a real folder in the workspace.
				const id = String((frame.payload as { requestId?: unknown }).requestId);
				payload = { path: join(workspace, id) };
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
		stderr: () => {},
		signals: new EventEmitter() as unknown as Pick<NodeJS.Process, "on" | "off">,
	});
	void plugin.run();
	const companion = standIn;
	await until(() => companion.framesOf("ready").length === 1, 20_000);
	return companion;
}

function brief(companion: CompanionStandIn, requestId: string, text: string): void {
	const shape = golden("brief");
	const [entry] = shape.delta as Record<string, unknown>[];
	const delta = [{ ...entry, text }];
	openers.set(requestId, delta);
	companion.send({
		...shape,
		requestId,
		conversationId: `conv_${requestId}`,
		deadline: new Date(Date.now() + 300_000).toISOString(),
		delta,
	});
}

async function closed(companion: CompanionStandIn, requestId: string) {
	await until(() => companion.framesOf("done").some((f) => f.requestId === requestId), 30_000);
	return {
		posts: companion.framesOf("post").filter((f) => f.requestId === requestId),
		done: companion.framesOf("done").find((f) => f.requestId === requestId),
	};
}

describe("the first conversation, on the model mock", () => {
	it("posts the model's answer once and closes the request answered", async () => {
		const companion = await firstConversation();
		brief(companion, "r1", "Can you check the Lisbon invoice?");
		const { posts, done } = await closed(companion, "r1");
		expect(posts.map((p) => p.text)).toEqual([PLAIN_ANSWER]);
		expect(done).toMatchObject({ outcome: "answered" });
	}, 60_000);

	it("posts no word the model sent on a failed turn: the plugin's own sentence, closed error with its class", async () => {
		const companion = await firstConversation();
		brief(companion, "r2", `Please answer. [server-failure:f1] ${ERROR_CANARY}`);
		const { posts, done } = await closed(companion, "r2");
		expect(posts.map((p) => p.text)).toEqual([OUTCOMES.model_error.sentence]);
		expect(done).toMatchObject({ outcome: "error", errorClass: "model_error" });
		expect(JSON.stringify(companion.frames())).not.toContain(PLAIN_ANSWER);
	}, 60_000);

	it("tells the person the account reached its limit when the model refuses for usage", async () => {
		const companion = await firstConversation();
		brief(companion, "r3", "Please answer. [usage-limit:u1]");
		const { posts, done } = await closed(companion, "r3");
		expect(posts.map((p) => p.text)).toEqual([OUTCOMES.quota.sentence]);
		expect(done).toMatchObject({ outcome: "error", errorClass: "model_error" });
	}, 60_000);

	// Every other failure the mock serves, through the whole plugin: the person hears
	// the plugin's sentence for its class, never a word the model or the adapter sent.
	it.each([
		["[auth-failure:a1]", OUTCOMES.not_signed_in],
		["[quota-failure:q1]", OUTCOMES.quota],
		["[cut-stream:c1]", OUTCOMES.model_error],
		["[unknown-model:m1]", OUTCOMES.model_error],
	])(
		"answers %s with its own sentence and class",
		async (marker, outcome) => {
			const companion = await firstConversation();
			brief(companion, "r4", `Please answer. ${marker} ${ERROR_CANARY}`);
			const { posts, done } = await closed(companion, "r4");
			expect(posts.map((p) => p.text)).toEqual([outcome.sentence]);
			expect(done).toMatchObject({ outcome: "error", errorClass: outcome.errorClass });
			expect(JSON.stringify(companion.frames())).not.toContain(PLAIN_ANSWER);
		},
		60_000,
	);
});
