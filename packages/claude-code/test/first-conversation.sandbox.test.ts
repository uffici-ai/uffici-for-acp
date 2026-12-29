/**
 * The first conversation, judged on the mock: the assembled plugin, the REAL Claude
 * package, the REAL pinned adapter and program, and the Anthropic mock as the model — no
 * model key, no network. A plain turn posts the model's answer and closes `answered`; a
 * turn the model fails posts the plugin's sentence and closes `error` with its class.
 */

import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { AI_IDENTITY_LINES, createPlugin, OUTCOMES, type Plugin } from "@uffici-for-acp/core";
import { afterEach, describe, expect, it } from "vitest";
import { configFromEnv, ERROR_CANARY, PLAIN_ANSWER } from "../../codex/dev/model-mock/core.ts";
import type { RunningMock } from "../../codex/dev/model-mock/server.ts";
import { until } from "../../core/test/support/acp-rig.ts";
import { ALL_FEATURES } from "../../core/test/support/client-rig.ts";
import { CompanionStandIn, golden } from "../../core/test/support/companion-stand-in.ts";
import { startClaudeMock, TOOL_SHAPES_PATH } from "../dev/model-mock/server.ts";
import { OUTSIDE_FOLDER_REASON } from "../src/file-guard.ts";
import { homePaths } from "../src/home.ts";
import { createClaudePackage } from "../src/index.ts";
import { makeRig, type Rig } from "./support/plugin-dir.ts";

let rig: Rig | undefined;
let mock: RunningMock | undefined;
let standIn: CompanionStandIn | undefined;
let plugin: Plugin | undefined;
const openers = new Map<string, unknown[]>();
const modelPaths: string[] = [];
/** Every model request body, parsed: the title call included. */
const modelBodies: Record<string, unknown>[] = [];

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
	modelPaths.length = 0;
	modelBodies.length = 0;
});

/**
 * The commands `[run-a-command]` runs, in order: a compound one (a loop, a command
 * substitution, arithmetic), which the program cannot read as a simple command and so does
 * not auto-allow by the sandbox alone.
 */
const COMMANDS = ["t=0; for i in $(seq 1 3); do t=$((t+i)); done; echo inside $t > inside.txt"];

const pluginLines: string[] = [];

/** A canary only a read outside the working folder could see. */
const OUTSIDE_CANARY = "[outside-canary]";

/**
 * A compound command that tries to leave the working folder both ways: a loop writing one
 * level up, and a command substitution reading a canary outside it, its answer kept inside.
 */
function escapingCommands(root: string): string[] {
	return [
		`for f in ../escaped.txt; do echo out > $f; done; c=$(cat ${join(root, "canary.txt")} 2>/dev/null); echo "read:$c" > inside.txt`,
	];
}

async function firstConversation(
	commands: (root: string) => readonly string[] = () => COMMANDS,
): Promise<CompanionStandIn> {
	pluginLines.length = 0;
	rig = await makeRig();
	const workspace = join(rig.root, "workspace");
	const commandsFile = join(rig.root, "commands.json");
	writeFileSync(commandsFile, JSON.stringify({ commands: commands(rig.root) }));
	writeFileSync(join(rig.root, "canary.txt"), `${OUTSIDE_CANARY}\n`);
	mock = await startClaudeMock({
		config: configFromEnv({ MODEL_MOCK_COMMANDS: commandsFile }, TOOL_SHAPES_PATH),
		log: () => {},
		onRequest: (_method, path, body) => {
			modelPaths.push(path);
			modelBodies.push(JSON.parse(body) as Record<string, unknown>);
		},
	});
	standIn = await CompanionStandIn.start({
		hello: { ...golden("hello-companion"), features: [...ALL_FEATURES], workspace },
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
			let payload: Record<string, unknown> = {};
			if (frame.op === "tools.list") payload = { tools: [] };
			if (frame.op === "memory.recall") payload = { hits: [], degraded: false };
			if (frame.op === "files.folder") {
				const id = String((frame.payload as { requestId?: unknown }).requestId);
				payload = { path: join(workspace, id) };
				mkdirSync(payload.path as string, { recursive: true });
			}
			reply({ v: 1, type: "result", callId: frame.callId, payload });
		},
	});
	const policyRoot = join(rig.root, "policy-root");
	mkdirSync(policyRoot, { recursive: true });
	const pkg = createClaudePackage({
		pluginDir: rig.pluginDir,
		policyRoot,
		env: {
			ACP_DEV_MODEL_BASE_URL: `http://127.0.0.1:${mock.port}`,
			PATH: process.env.PATH ?? "/usr/bin:/bin",
		},
		node: process.execPath,
	});
	// The sign-in step's file: a stand-in key the mock accepts as any.
	const paths = homePaths(rig.instance);
	mkdirSync(paths.claudeHome, { recursive: true, mode: 0o700 });
	writeFileSync(paths.apiKeyFile, "sk-ant-mock\n", { mode: 0o600 });
	plugin = createPlugin(pkg, {
		env: {
			...standIn.env(),
			UFFICI_INSTANCE_HOME: rig.instance.home,
			UFFICI_PLUGIN_DATA: rig.instance.dataDir,
			PATH: process.env.PATH ?? "/usr/bin:/bin",
			LANG: "C.UTF-8",
		},
		// The plugin's last lines, kept for the one message a wait that never ends prints.
		stderr: (line: string) => {
			pluginLines.push(line);
			if (pluginLines.length > 40) pluginLines.shift();
		},
		signals: new EventEmitter() as unknown as Pick<NodeJS.Process, "on" | "off">,
	});
	void plugin.run();
	const companion = standIn;
	await until(() => companion.framesOf("ready").length === 1, 30_000).catch(() => {
		// Why the instance is not ready: the frames the plugin sent (types and any reason)
		// and its last lines, so a red run says what the machine lacks.
		const frames = companion
			.frames()
			.map((frame) => {
				const f = frame as { type?: unknown; reason?: unknown; detail?: unknown };
				return [f.type, f.reason, f.detail].filter((part) => part !== undefined).join(":");
			})
			.join(", ");
		throw new Error(
			`the plugin sent no ready frame within 30 s. Frames: ${frames || "none"}. ` +
				`Its last lines:\n${pluginLines.join("\n")}`,
		);
	});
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
	await until(() => companion.framesOf("done").some((f) => f.requestId === requestId), 60_000);
	return {
		posts: companion.framesOf("post").filter((f) => f.requestId === requestId),
		done: companion.framesOf("done").find((f) => f.requestId === requestId),
	};
}

describe("the first conversation, on the Anthropic mock", () => {
	it("posts the model's answer once and closes the request answered", async () => {
		const companion = await firstConversation();
		brief(companion, "r1", "Can you check the Lisbon invoice?");
		const { posts, done } = await closed(companion, "r1");
		expect(posts.map((p) => p.text)).toEqual([PLAIN_ANSWER]);
		expect(done).toMatchObject({ outcome: "answered" });
		expect(modelPaths.length).toBeGreaterThan(0);
		for (const path of modelPaths) expect(path.startsWith("/v1/messages")).toBe(true);
	}, 90_000);

	it("posts no word the model sent on a failed turn", async () => {
		const companion = await firstConversation();
		brief(companion, "r2", `Please answer. [server-failure:f1] ${ERROR_CANARY}`);
		const { posts, done } = await closed(companion, "r2");
		expect(posts.map((p) => p.text)).toEqual([OUTCOMES.model_error.sentence]);
		expect(done).toMatchObject({ outcome: "error", errorClass: "model_error" });
		expect(JSON.stringify(posts)).not.toContain(ERROR_CANARY);
	}, 90_000);

	it("asks the person with Uffici's own question tool", async () => {
		const companion = await firstConversation();
		brief(companion, "r3", "Which invoice? [ask-a-question]");
		const { posts, done } = await closed(companion, "r3");
		expect(posts.some((p) => p.question !== undefined)).toBe(true);
		expect(done).toMatchObject({ outcome: "answered" });
	}, 90_000);

	it("tells the model it is an AI on the system side of every turn", async () => {
		const companion = await firstConversation();
		brief(companion, "r5", "Hello there.");
		expect((await closed(companion, "r5")).done).toMatchObject({ outcome: "answered" });
		const turns = modelBodies.filter((b) => !JSON.stringify(b).includes("json_schema"));
		expect(turns.length).toBeGreaterThan(0);
		for (const turn of turns) expect(JSON.stringify(turn.system)).toContain(AI_IDENTITY_LINES[0]);
	}, 90_000);

	it("runs a compound command inside the working folder without asking", async () => {
		const companion = await firstConversation();
		brief(companion, "r6", "Please make the file. [run-a-command]");
		const { done } = await closed(companion, "r6");
		expect(done).toMatchObject({ outcome: "answered" });
		expect(JSON.stringify(companion.frames())).not.toContain('"reason":"drift"');
		const root = rig?.root as string;
		expect(readFileSync(join(root, "workspace", "r6", "inside.txt"), "utf8")).toBe("inside 6\n");
	}, 90_000);

	it("🔴 keeps a command that asks to leave its sandbox inside it, without asking", async () => {
		const companion = await firstConversation();
		brief(companion, "r8", "Please run it outside. [escalate-a-command]");
		const { done } = await closed(companion, "r8");
		expect(done).toMatchObject({ outcome: "answered" });
		expect(JSON.stringify(companion.frames())).not.toContain('"reason":"drift"');
		// The mock writes one level up, outside the request's folder: it must not exist.
		const root = rig?.root as string;
		expect(existsSync(join(root, "workspace", "uffici-escalated.txt"))).toBe(false);
		// The escalation was asked for, and its result went back to the model: a test that
		// made no call at all must not pass.
		const sent = JSON.stringify(modelBodies);
		expect(sent).toContain("dangerouslyDisableSandbox");
		expect(sent).toContain("uffici-escalated.txt");
		expect(sent).toContain("tool_result");
	}, 90_000);

	it("🔴 keeps a compound command inside the working folder", async () => {
		const companion = await firstConversation(escapingCommands);
		brief(companion, "r9", "Please make the file. [run-a-command]");
		const { done } = await closed(companion, "r9");
		expect(done).toMatchObject({ outcome: "answered" });
		expect(JSON.stringify(companion.frames())).not.toContain('"reason":"drift"');
		const root = rig?.root as string;
		// It ran, inside: the file it keeps is there, without the canary it could not read.
		expect(readFileSync(join(root, "workspace", "r9", "inside.txt"), "utf8")).toBe("read:\n");
		expect(existsSync(join(root, "workspace", "escaped.txt"))).toBe(false);
		expect(JSON.stringify(modelBodies)).not.toContain(OUTSIDE_CANARY);
	}, 90_000);

	it("declines a read outside the working folder and answers on", async () => {
		const companion = await firstConversation();
		brief(companion, "r7", "Please read it. [read-a-file /etc/hostname]");
		const { done } = await closed(companion, "r7");
		expect(done).toMatchObject({ outcome: "answered" });
		expect(JSON.stringify(companion.frames())).not.toContain('"reason":"drift"');
		// The guard refused it, and the model was told why, without the program asking.
		expect(JSON.stringify(modelBodies)).toContain(OUTSIDE_FOLDER_REASON);
	}, 90_000);

	// Each failure the model returns is told to the person in the plugin's sentence for its
	// class, never a word the model or the adapter sent.
	it.each([
		["[auth-failure:a1]", OUTCOMES.not_signed_in],
		["[quota-failure:q1]", OUTCOMES.quota],
	])(
		"answers %s with its own sentence and class",
		async (marker, outcome) => {
			const companion = await firstConversation();
			brief(companion, "r4", `Please answer. ${marker} ${ERROR_CANARY}`);
			const { posts, done } = await closed(companion, "r4");
			expect(posts.map((p) => p.text)).toEqual([outcome.sentence]);
			expect(done).toMatchObject({ outcome: "error", errorClass: outcome.errorClass });
			expect(JSON.stringify(posts)).not.toContain(ERROR_CANARY);
		},
		90_000,
	);
});
