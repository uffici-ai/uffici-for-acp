/**
 * The plugin's program assembled (the runtime the bundle runs): a brief from the
 * companion becomes one prompt to the agent and one post back, the companion's
 * workspace reaches the package, and the agent never sees the companion's variables.
 */

import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { HarnessPackage, MachineFacts } from "../src/harness-package.ts";
import {
	agentEnvironment,
	COMPANION_VARIABLE_PREFIX,
	createPlugin,
	localLogSinks,
	machineFactsOf,
	type Plugin,
} from "../src/plugin.ts";
import { RECONCILE_INTERVAL_MS, Reconciler } from "../src/sessions/reconcile.ts";
import { WIRE_LOST_MS } from "../src/wire/client.ts";
import { alive, ScriptedAgent, until } from "./support/acp-rig.ts";
import { ALL_FEATURES } from "./support/client-rig.ts";
import { CompanionStandIn, golden } from "./support/companion-stand-in.ts";
import { FakeClock } from "./support/fake-clock.ts";
import { testPackage } from "./support/test-package.ts";

const WORKSPACE = "/srv/elsewhere/workspace";

let standIn: CompanionStandIn | undefined;
let agent: ScriptedAgent | undefined;
let plugin: Plugin | undefined;

afterEach(async () => {
	await plugin?.wire.close();
	await agent?.stop();
	await standIn?.stop();
	plugin = undefined;
	agent = undefined;
	standIn = undefined;
});

async function assembled(
	options: {
		logFile?: boolean;
		clock?: FakeClock;
		/** What the adapter writes to its stderr at start (#3421). */
		agentStderr?: string;
		logLineFilter?: HarnessPackage["logLineFilter"];
	} = {},
): Promise<{
	plugin: Plugin;
	machines: MachineFacts[];
	agentEnv: Readonly<Record<string, string>>[];
	logFile?: string;
}> {
	agent = await ScriptedAgent.start();
	// The pinned adapter offers the acp seam (#3290 `tool-seam`).
	void agent.behave("initialize", {
		result: {
			protocolVersion: 1,
			agentCapabilities: {
				loadSession: true,
				sessionCapabilities: { resume: {}, close: {}, systemPrompt: {} },
				mcpCapabilities: { acp: true, http: true, sse: false },
			},
		},
	});
	const command = agent.command();
	const machines: MachineFacts[] = [];
	const agentEnv: Readonly<Record<string, string>>[] = [];
	standIn = await CompanionStandIn.start({
		hello: { ...golden("hello-companion"), features: [...ALL_FEATURES], workspace: WORKSPACE },
		respond: (frame, reply) => {
			if (frame.type === "ack" && frame.outcome === "accepted" && frame.session === "fresh") {
				reply({ v: 1, type: "opener", requestId: frame.requestId, entries: [] });
				return;
			}
			if (frame.type !== "call") return;
			const payload =
				frame.op === "files.folder"
					? { path: `/work/${String((frame.payload as { requestId?: unknown }).requestId)}` }
					: frame.op === "tools.list"
						? { tools: [] }
						: {};
			reply({ v: 1, type: "result", callId: frame.callId, payload });
		},
	});
	const pkg = testPackage({
		start: async (_instance, env) => {
			agentEnv.push(env);
			return options.agentStderr === undefined
				? command
				: { ...command, env: { ...command.env, SCRIPTED_STDERR: options.agentStderr } };
		},
		...(options.logLineFilter === undefined ? {} : { logLineFilter: options.logLineFilter }),
		sessionOptions: (_conversation, machine) => {
			machines.push(machine);
			return { toolSeam: "acp" };
		},
		classifyFailure: (turn) => ("error" in turn ? "other" : null),
		turnLimitMs: () => 300_000,
	});
	const env = { ...standIn.env(), PATH: "/usr/bin:/bin", LANG: "C.UTF-8" };
	const logFile =
		options.logFile === true
			? join(standIn.env().UFFICI_SOCKET_DIR as string, "plugin.log")
			: undefined;
	plugin = createPlugin(pkg, {
		env,
		...(logFile === undefined ? {} : { logFile }),
		...(options.clock === undefined ? {} : { clock: options.clock }),
		stderr: () => {},
		signals: new EventEmitter() as unknown as Pick<NodeJS.Process, "on" | "off">,
	});
	return { plugin, machines, agentEnv, ...(logFile === undefined ? {} : { logFile }) };
}

describe("the assembled plugin", () => {
	it("boots on the companion's hello, answers a brief with one post, and closes it answered", async () => {
		const made = await assembled();
		void made.plugin.run();
		const companion = standIn as CompanionStandIn;
		await until(() => companion.framesOf("ready").length === 1, 10_000);

		companion.send({
			...golden("brief"),
			requestId: "r1",
			conversationId: "c1",
			deadline: new Date(Date.now() + 300_000).toISOString(),
		});
		await until(() => companion.framesOf("done").some((f) => f.requestId === "r1"), 10_000);

		const posts = companion.framesOf("post").filter((f) => f.requestId === "r1");
		expect(posts).toHaveLength(1);
		expect(posts[0]?.text).toBe("answer");
		expect(companion.framesOf("done").find((f) => f.requestId === "r1")).toMatchObject({
			outcome: "answered",
		});
		expect((agent as ScriptedAgent).calls("session/prompt")).toHaveLength(1);
		// The companion's workspace reached the package's session options.
		expect(made.machines.some((m) => m.workspace === WORKSPACE)).toBe(true);
		// The agent's environment carries none of the companion's variables.
		const [env] = made.agentEnv;
		expect(env).toMatchObject({ PATH: "/usr/bin:/bin", LANG: "C.UTF-8" });
		expect(Object.keys(env ?? {}).filter((n) => n.startsWith(COMPANION_VARIABLE_PREFIX))).toEqual(
			[],
		);
	});
});

const chunk = (text: string) => ({
	update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
});

describe("the assembled plugin's stops", () => {
	it("cancels the running turn when the companion stops its request, and posts nothing", async () => {
		const made = await assembled();
		void made.plugin.run();
		const companion = standIn as CompanionStandIn;
		const scripted = agent as ScriptedAgent;
		await until(() => companion.framesOf("ready").length === 1, 10_000);
		await scripted.behave("session/prompt", { steps: [{ waitGo: true }, chunk("never")] });
		companion.send({
			...golden("brief"),
			requestId: "r1",
			conversationId: "c1",
			deadline: new Date(Date.now() + 300_000).toISOString(),
		});
		await until(() => scripted.calls("session/prompt").length === 1, 10_000);
		const sessionId = scripted.promptSession(0);
		companion.send({ ...golden("cancel-stopped"), requestId: "r1" });
		await until(() => scripted.calls("session/cancel").length === 1, 10_000);
		expect(scripted.calls("session/cancel")[0]?.params).toEqual({ sessionId });
		expect(companion.framesOf("post").filter((f) => f.requestId === "r1")).toEqual([]);
	});

	it("ends the adapter's process group when the plugin is stopped cleanly", async () => {
		const made = await assembled();
		void made.plugin.run();
		const companion = standIn as CompanionStandIn;
		const scripted = agent as ScriptedAgent;
		await until(() => companion.framesOf("ready").length === 1, 10_000);
		const [pid] = scripted.pids;
		expect(pid !== undefined && alive(pid)).toBe(true);
		// A process the adapter started, in its group: a stop of the leader alone orphans it.
		scripted.spawnChild();
		await until(() => scripted.children.length === 1, 10_000);
		const [child] = scripted.children;
		await made.plugin.wire.close();
		await until(() => !alive(pid as number), 10_000);
		await until(() => !alive(child as number), 10_000);
	});

	it("runs a reconcile pass after the start and every six hours, and none once the plugin is stopped (#3427)", async () => {
		const passes = vi.spyOn(Reconciler.prototype, "pass");
		const clock = new FakeClock();
		const made = await assembled({ clock });
		void made.plugin.run();
		const companion = standIn as CompanionStandIn;
		await until(() => companion.framesOf("ready").length === 1, 10_000);
		await until(() => passes.mock.calls.length === 1, 10_000);
		clock.advance(RECONCILE_INTERVAL_MS);
		expect(passes).toHaveBeenCalledTimes(2);
		await made.plugin.wire.close();
		clock.advance(RECONCILE_INTERVAL_MS * 3);
		expect(passes).toHaveBeenCalledTimes(2);
		passes.mockRestore();
	});

	it("ends the adapter's process group when the wire to the companion is lost", async () => {
		const clock = new FakeClock();
		const made = await assembled({ clock });
		const exited = made.plugin.run();
		const companion = standIn as CompanionStandIn;
		const scripted = agent as ScriptedAgent;
		await until(() => companion.framesOf("ready").length === 1, 10_000);
		const [pid] = scripted.pids;
		expect(pid !== undefined && alive(pid)).toBe(true);
		scripted.spawnChild();
		await until(() => scripted.children.length === 1, 10_000);
		const [child] = scripted.children;
		await companion.stop();
		standIn = undefined;
		clock.advance(WIRE_LOST_MS);
		await until(() => !alive(pid as number), 10_000);
		await until(() => !alive(child as number), 10_000);
		expect(await exited).not.toBe(0);
	});
});

describe("a development build's local log", () => {
	it("keeps every line the plugin queues in a file its owner alone reads, never the wire token", async () => {
		const made = await assembled({ logFile: true });
		void made.plugin.run();
		const companion = standIn as CompanionStandIn;
		await until(() => companion.framesOf("ready").length === 1, 10_000);
		made.plugin.wire.log.info("trial.line", { event: "trial.line" });
		await until(() => readFileSync(made.logFile as string, "utf8").includes("trial.line"), 5_000);
		const lines = readFileSync(made.logFile as string, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { message: string });
		expect(lines.map((line) => line.message)).toContain("wire.connected");
		expect(statSync(made.logFile as string).mode & 0o777).toBe(0o600);
		const text = readFileSync(made.logFile as string, "utf8");
		const token = readFileSync(companion.env().UFFICI_WIRE_TOKEN_FILE as string, "utf8").trim();
		expect(token.length).toBeGreaterThan(0);
		expect(text).not.toContain(token);
	});
});

describe("the plugin's log shipping (#3421)", () => {
	it("🔴 ships the adapter's stderr as `harness` lines through the package's filter, never the wire token or a prompt", async () => {
		const PROMPT_CANARY = "prompt-canary-7Qe2";
		const KEY_SHAPE = `sk-proj-${"Ab3_-".repeat(24)}`;
		const made = await assembled({
			agentStderr: [
				"harness-canary-Lm8",
				`a key ${KEY_SHAPE}`,
				"mail person@example.com here",
				"",
			].join("\n"),
			// The package's rule: an email shape removed (the Codex package's, in miniature).
			logLineFilter: (entry) =>
				typeof entry.message === "string"
					? { ...entry, message: entry.message.replace(/\S+@\S+/g, "[email address]") }
					: entry,
		});
		void made.plugin.run();
		const stand = standIn as CompanionStandIn;
		await until(() => stand.framesOf("ready").length === 1, 10_000);
		stand.send({
			...golden("brief"),
			requestId: "r1",
			conversationId: "c1",
			deadline: new Date(Date.now() + 300_000).toISOString(),
			delta: [
				{
					id: "entry_2",
					cursor: "c0002",
					at: "2026-09-17T14:02:00Z",
					author: { type: "member", id: "member_2", label: "Ana Marques", self: false },
					kind: "message",
					text: `please ${PROMPT_CANARY}`,
				},
			],
		});
		await until(() => stand.framesOf("done").some((f) => f.requestId === "r1"), 10_000);
		made.plugin.wire.log.info("plugin-canary-Zx4", { event: "plugin.canary" });
		await made.plugin.wire.log.flush();
		const shipped = stand
			.framesOf("call")
			.filter((frame) => frame.op === "logs.push")
			.flatMap((frame) => (frame.payload as { entries: Record<string, unknown>[] }).entries);
		const harness = shipped.filter((entry) => entry.source === "harness");
		expect(harness.map((entry) => entry.message)).toEqual([
			"harness-canary-Lm8",
			// A key's shape is the companion's redactor's, never the plugin's: it goes on to it.
			`a key ${KEY_SHAPE}`,
			"mail [email address] here",
		]);
		expect(
			shipped.some((entry) => entry.source === "plugin" && entry.message === "plugin-canary-Zx4"),
		).toBe(true);
		expect(JSON.stringify(shipped)).not.toContain(PROMPT_CANARY);
		const token = readFileSync(stand.env().UFFICI_WIRE_TOKEN_FILE as string, "utf8").trim();
		expect(JSON.stringify(shipped)).not.toContain(token);
	});
});

describe("the plugin's small parts", () => {
	it("tees the plugin's standard-error lines into the local log and still says them", () => {
		const file = join(mkdtempSync(join(tmpdir(), "plugin-log-")), "plugin.log");
		const said: string[] = [];
		const sinks = localLogSinks(file, (line) => said.push(line));
		sinks.stderr("uffici plugin: the wire closed");
		expect(said).toEqual(["uffici plugin: the wire closed"]);
		expect(JSON.parse(readFileSync(file, "utf8").trim())).toMatchObject({
			level: "warn",
			message: "uffici plugin: the wire closed",
		});
	});

	it("passes the agent every variable but the companion's own", () => {
		expect(
			agentEnvironment({
				PATH: "/bin",
				HOME: "/h",
				USER: "svc",
				UFFICI_WIRE_SOCKET: "/s",
				UFFICI_WIRE_TOKEN_FILE: "/t",
				EMPTY: undefined,
			}),
		).toEqual({ PATH: "/bin", HOME: "/h", USER: "svc" });
	});
	it("reads the workspace from the companion's hello, and nothing from one without it", () => {
		expect(machineFactsOf({ workspace: "/w" })).toEqual({ workspace: "/w" });
		expect(machineFactsOf({ workspace: "" })).toEqual({});
		expect(machineFactsOf({ workspace: 3 })).toEqual({});
		expect(machineFactsOf(undefined)).toEqual({});
	});
	it("🔴 reads the machine's deny roots from the companion's hello golden (#3673)", () => {
		expect(
			machineFactsOf(golden("hello-companion-with-machine") as Record<string, unknown>),
		).toEqual({
			denyRoots: ["/home/agent/bin"],
		});
	});
});
