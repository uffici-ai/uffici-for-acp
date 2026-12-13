/**
 * The first conversation, judged on the mock (#3263's core row, reduced for the
 * real-Codex trial): the assembled plugin, the REAL Codex package, the stub adapter
 * standing in for the pinned one, and the model mock as the model — no model key, no
 * sign-in. A plain turn posts the model's answer and closes `answered`; a turn the
 * model fails posts nothing and closes `error` with its class.
 */

import { EventEmitter } from "node:events";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { AI_IDENTITY_LINES, createPlugin, OUTCOMES, type Plugin } from "@uffici-for-acp/core";
import { afterEach, describe, expect, it } from "vitest";

import { until } from "../../core/test/support/acp-rig.ts";
import { ALL_FEATURES } from "../../core/test/support/client-rig.ts";
import { CompanionStandIn, golden } from "../../core/test/support/companion-stand-in.ts";
import { STUB_ADAPTER_PATH } from "../dev/contract.ts";
import { configFromEnv, ERROR_CANARY, PLAIN_ANSWER } from "../dev/model-mock/core.ts";
import { type RunningMock, startMock, TOOL_SHAPES_PATH } from "../dev/model-mock/server.ts";
import { FIXED_MODE } from "../src/config.ts";
import { ADAPTER_ENV_NAMES } from "../src/env.ts";
import { homePaths } from "../src/home.ts";
import { createCodexPackage } from "../src/index.ts";
import { adapterEntry } from "../src/program.ts";
import { CONFINING_PROGRAM, makeRig, type Rig, rigOptions } from "./support/plugin-dir.ts";

/** Names the operating system or Node sets in every process, whatever its parent passed. */
const NODE_OWN_NAMES: readonly string[] = ["__CF_USER_TEXT_ENCODING", "PWD", "SHLVL", "_"];

let rig: Rig | undefined;
let mock: RunningMock | undefined;
let standIn: CompanionStandIn | undefined;
let plugin: Plugin | undefined;
const openers = new Map<string, unknown[]>();
/** Every model request the stub made, its body parsed: what a provider would cache. */
let modelRequests: Record<string, unknown>[] = [];
/** The `memory.recall` answer by request id; nothing matched by default. */
const recalls = new Map<string, Record<string, unknown>>();
let workspaceDir = "";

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
	recalls.clear();
	modelRequests = [];
});

async function firstConversation(
	options: {
		/** Added to the plugin's own environment. */
		readonly pluginEnv?: Readonly<Record<string, string>>;
		/** Where the adapter's entry writes the environment it was started with. */
		readonly envRecord?: string;
	} = {},
): Promise<CompanionStandIn> {
	// A development plugin directory: the only place the mock's seam is honoured.
	rig = await makeRig({ version: "0.0.0", program: CONFINING_PROGRAM });
	const record =
		options.envRecord === undefined
			? ""
			: `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(options.envRecord)}, JSON.stringify(process.env));\n`;
	writeFileSync(
		adapterEntry(rig.pluginDir),
		`${record}import ${JSON.stringify(pathToFileURL(STUB_ADAPTER_PATH).href)};\n`,
	);
	const workspace = join(rig.root, "workspace");
	workspaceDir = workspace;
	mock = await startMock({
		config: configFromEnv({}, TOOL_SHAPES_PATH),
		log: () => {},
		onRequest: (_method, path, body) => {
			if (path.endsWith("/responses"))
				modelRequests.push(JSON.parse(body) as Record<string, unknown>);
		},
	});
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
			if (frame.op === "memory.recall") {
				const id = String((frame.payload as { requestId?: unknown }).requestId);
				payload = recalls.get(id) ?? { hits: [], degraded: false };
			}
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
			...options.pluginEnv,
		},
		stderr: () => {},
		signals: new EventEmitter() as unknown as Pick<NodeJS.Process, "on" | "off">,
	});
	void plugin.run();
	const companion = standIn;
	await until(() => companion.framesOf("ready").length === 1, 20_000);
	return companion;
}

function brief(
	companion: CompanionStandIn,
	requestId: string,
	text: string,
	options: { conversationId?: string; attachments?: readonly Record<string, unknown>[] } = {},
): void {
	const shape = golden("brief");
	const [entry] = shape.delta as Record<string, unknown>[];
	const delta = [
		{
			...entry,
			text,
			...(options.attachments === undefined ? {} : { attachments: options.attachments }),
		},
	];
	openers.set(requestId, delta);
	companion.send({
		...shape,
		requestId,
		conversationId: options.conversationId ?? `conv_${requestId}`,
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

/** What a hostile or careless machine may carry into the plugin's environment. */
const HOSTILE_ENV: Readonly<Record<string, string>> = {
	OPENAI_API_KEY: "sk-hostile",
	OPENAI_BASE_URL: "http://127.0.0.1:1/v1",
	CODEX_HOME: "/tmp/someone-elses-codex",
	CODEX_API_KEY: "hostile",
	ANTHROPIC_API_KEY: "hostile",
	NODE_OPTIONS: "--require /tmp/hostile.js",
	LD_PRELOAD: "/tmp/hostile.so",
	DYLD_INSERT_LIBRARIES: "/tmp/hostile.dylib",
	npm_config_registry: "http://127.0.0.1:1/",
	HTTPS_PROXY: "http://127.0.0.1:1",
	INITIAL_AGENT_MODE: "full-access",
	DISABLE_MCP_CONFIG_FILTERING: "false",
	ACP_DEV_MODEL_BASE_URL: "http://127.0.0.1:1",
	SHELL: "/tmp/hostile-shell",
};

describe("the agent's environment under a hostile plugin environment (#3261 requirement 12)", () => {
	it("starts the agent with only the declared names, the instance's homes and the package's own values", async () => {
		const out = join(tmpdir(), `uffici-adapter-env-${process.pid}-${Date.now()}.json`);
		try {
			const companion = await firstConversation({ pluginEnv: HOSTILE_ENV, envRecord: out });
			brief(companion, "r1", "Can you check the Lisbon invoice?");
			const { done } = await closed(companion, "r1");
			expect(done).toMatchObject({ outcome: "answered" });
			const seen = JSON.parse(readFileSync(out, "utf8")) as Record<string, string>;
			const names = Object.keys(seen).filter((name) => !NODE_OWN_NAMES.includes(name));
			expect(names.length).toBeGreaterThan(3);
			for (const name of names) expect(ADAPTER_ENV_NAMES as readonly string[]).toContain(name);
			const homes = homePaths((rig as Rig).instance);
			expect(seen.CODEX_HOME).toBe(homes.codexHome);
			expect(seen.HOME).toBe(homes.osHome);
			expect(seen.INITIAL_AGENT_MODE).toBe(FIXED_MODE);
			expect(seen.DISABLE_MCP_CONFIG_FILTERING).toBe("true");
			for (const value of Object.values(seen)) expect(value).not.toContain("hostile");
		} finally {
			rmSync(out, { force: true });
		}
	}, 60_000);
});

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

describe("the provider's prompt cache (#3262)", () => {
	const FACT = "[fact-canary] The Lisbon invoice is due on Friday.";

	/** The model requests of the turns, never the title's. */
	const turns = () => modelRequests.filter((request) => request.text === undefined);

	it("keeps the session, its instructions and the first turn whole when a later brief brings recall and a file", async () => {
		const companion = await firstConversation();
		brief(companion, "c1", "Can you check the Lisbon invoice?", { conversationId: "conv_cache" });
		expect((await closed(companion, "c1")).done).toMatchObject({ outcome: "answered" });
		const first = turns();
		expect(first).toHaveLength(1);
		const [turn1] = first as [Record<string, unknown>];
		const turn1Bytes = JSON.stringify(turn1);

		// The second brief: memory recalls a fact, and the companion prefetched a file.
		recalls.set("c2", {
			hits: [
				{
					urn: "urn:uffici:fact:00000000-0000-4000-8000-000000000001",
					level: "conversation",
					distance: 0.1,
					text: FACT,
					at: "2026-12-09T10:00:00Z",
					source: { kind: "remembered" },
				},
			],
			degraded: false,
		});
		writeFileSync(join(workspaceDir, "c1", "att1-report.pdf"), "%PDF-1.7 the report");
		brief(companion, "c2", "And the report I attached?", {
			conversationId: "conv_cache",
			attachments: [{ id: "att1", name: "report.pdf", ref: "r1", localPath: "att1-report.pdf" }],
		});
		expect((await closed(companion, "c2")).done).toMatchObject({ outcome: "answered" });
		const all = turns();
		expect(all).toHaveLength(2);
		const [again, turn2] = all as [Record<string, unknown>, Record<string, unknown>];

		// The first request is what was sent: nothing rewrote it.
		expect(JSON.stringify(again)).toBe(turn1Bytes);
		// The session's instructions are the same bytes, and hold neither the fact nor the file.
		expect(turn2.instructions).toBe(turn1.instructions);
		expect(String(turn1.instructions)).toContain(AI_IDENTITY_LINES[0]);
		expect(String(turn2.instructions)).not.toContain("fact-canary");
		expect(String(turn2.instructions)).not.toContain("att1-report.pdf");
		// The same session: the second turn's input is the first's, with the new prompt after it.
		const input1 = turn1.input as unknown[];
		const input2 = turn2.input as unknown[];
		expect(input2.slice(0, input1.length)).toEqual(input1);
		expect(JSON.stringify(input1)).not.toContain("fact-canary");
		const added = JSON.stringify(input2.slice(input1.length));
		expect(added).toContain("fact-canary");
		expect(added).toContain("att1-report.pdf");
	}, 60_000);
});
