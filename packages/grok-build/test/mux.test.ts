/**
 * The multiplexer, against in-process stand-ins for the program: one per process it
 * starts, each answering ACP the way the case names. The real program behind it is the
 * first conversation's.
 */

import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";

import { afterEach, describe, expect, it } from "vitest";
import {
	AGENT_PROFILE_KEY,
	ALWAYS_APPROVE_MODE,
	ASK_MODE,
	ASK_USER_QUESTION_KEY,
	type ChildHandle,
	EXIT_DRAIN_MS,
	instructionsText,
	Mux,
	rawTemplateText,
	SDK_CALL_METHOD,
	SERVERS_META_KEY,
	SESSIONS_CHANGED,
	sessionsNotYolo,
	spawnProgram,
	translateInitialize,
	translateOpen,
	translateOpenParams,
} from "../src/mux.ts";
import { HOME_KEY_META, homeKey, sessionOptions } from "../src/session-options.ts";

type Json = Record<string, unknown>;

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("the home key (#3952)", () => {
	it("🔴 is the folder for a conversation in its own folder, and the folder and the task otherwise", () => {
		const own = { conversationId: "c-1", folder: "/w/conversations/c-1" };
		const task = { conversationId: "t-1", folder: "/w/conversations/c-1" };
		expect(homeKey(own)).toBe("/w/conversations/c-1");
		expect(homeKey(task)).toBe("/w/conversations/c-1#t-1");
		expect(sessionOptions(task, {})._meta).toEqual({ [HOME_KEY_META]: "/w/conversations/c-1#t-1" });
	});
});

describe("the dialect's translation", () => {
	it("moves the core's tool servers into the program's key and carries the instructions as the agent's body", () => {
		const params = translateOpenParams(
			{
				cwd: "/w",
				mcpServers: [
					{ type: "acp", name: "uffici", serverId: "s1", extra: 1 },
					{ type: "http", name: "other", url: "https://example.invalid" },
				],
				// biome-ignore lint/suspicious/noTemplateCurlyInString: the program's template syntax, not JavaScript's
				systemPrompt: { content: [{ type: "text", text: "Be ${% raw %} brief." }] },
				_meta: { kept: true },
			},
			{ tools: ["read_file"] },
		);
		expect(params).toEqual({
			cwd: "/w",
			mcpServers: [{ type: "http", name: "other", url: "https://example.invalid" }],
			_meta: {
				kept: true,
				[SERVERS_META_KEY]: [{ name: "uffici", serverId: "s1" }],
				[AGENT_PROFILE_KEY]: {
					tools: ["read_file"],
					// biome-ignore lint/suspicious/noTemplateCurlyInString: the program's template syntax, not JavaScript's
					promptBody: rawTemplateText("Be ${% raw %} brief."),
				},
				[ASK_USER_QUESTION_KEY]: false,
			},
		});
		expect(translateOpenParams({}, {})).toEqual({
			mcpServers: [],
			_meta: { [AGENT_PROFILE_KEY]: {}, [ASK_USER_QUESTION_KEY]: false },
		});
	});

	it("keeps instructions as written through the program's template renderer", () => {
		expect(rawTemplateText("a ${% b")).toBe(
			// biome-ignore lint/suspicious/noTemplateCurlyInString: the program's template syntax, not JavaScript's
			"${% raw %}a ${% endraw %}${{ '${%' }}${% raw %} b${% endraw %}",
		);
		expect(
			instructionsText({
				content: [{ type: "text", text: "a" }, { type: "image" }, { type: "text", text: "b" }],
			}),
		).toBe("a\n\nb");
		expect(instructionsText({ content: [{ type: "text" }] })).toBeUndefined();
		expect(instructionsText("x")).toBeUndefined();
	});

	it("adds the core's capabilities and the program's version to its initialize", () => {
		expect(
			translateInitialize({ _meta: { agentVersion: "1.0.122" }, agentCapabilities: {} }),
		).toEqual({
			_meta: { agentVersion: "1.0.122" },
			agentInfo: { name: "grok", version: "1.0.122" },
			agentCapabilities: {
				mcpCapabilities: { acp: true },
				sessionCapabilities: { systemPrompt: {}, close: {} },
			},
		});
		expect(
			(translateInitialize({ agentInfo: { name: "x", version: "2" } }) as Json).agentInfo,
		).toEqual({ name: "x", version: "2" });
		expect(translateInitialize({})).not.toHaveProperty("agentInfo");
		expect(translateInitialize("x")).toBe("x");
	});

	it("reports the always-approve mode on every open, and the sessions that stopped approving", () => {
		expect((translateOpen({ sessionId: "s" }) as Json).modes).toMatchObject({
			currentModeId: ALWAYS_APPROVE_MODE,
		});
		expect((translateOpen({ sessionId: "s" }, true) as Json).modes).toMatchObject({
			currentModeId: ASK_MODE,
		});
		expect(translateOpen(null)).toBeNull();
		expect(
			sessionsNotYolo({
				upserted: [
					{ sessionId: "a", yolo: false },
					{ id: "b", yolo: false },
					{ sessionId: "c", yolo: true },
					{ yolo: false },
					"x",
				],
			}),
		).toEqual(["a", "b"]);
		expect(sessionsNotYolo({})).toEqual([]);
	});
});

/** One stand-in process: answers as `behave` says, records what it was sent. */
interface FakeChild {
	readonly cwd: string;
	readonly homeKey: string;
	readonly received: Json[];
	send(message: Json): void;
	exit(): void;
	killed: NodeJS.Signals | undefined;
	/** Whether its input was closed: the multiplexer stopped it. */
	ended: boolean;
}

type Behave = (child: FakeChild, message: Json) => void;

function rig(
	behave: Behave,
	options: {
		graceMs?: number;
		/** On its input closing, the process says one more update and lingers this long. */
		lingerMs?: number;
		/** What each plant and removal of a process's credential saw, in order. */
		credential?: string[];
	} = {},
) {
	const lobbyDir = join(mkdtempSync(join(tmpdir(), "grok-mux-")), "lobby");
	dirs.push(join(lobbyDir, ".."));
	const children: FakeChild[] = [];
	/** The folders whose lingering process has exited, in order. */
	const exits: string[] = [];
	const input = new PassThrough();
	const output = new PassThrough();
	const errorOutput = new PassThrough();
	const fromMux: Json[] = [];
	const waiters: { test: (m: Json) => boolean; resolve: (m: Json) => void }[] = [];
	createInterface({ input: output }).on("line", (line) => {
		const message = JSON.parse(line) as Json;
		fromMux.push(message);
		for (const waiter of [...waiters]) {
			if (waiter.test(message)) {
				waiters.splice(waiters.indexOf(waiter), 1);
				waiter.resolve(message);
			}
		}
	});
	const spawnChild = (cwd: string, homeKey: string): ChildHandle => {
		const stdin = new PassThrough();
		const stdout = new PassThrough();
		const stderr = new PassThrough();
		let done: () => void = () => {};
		const exited = new Promise<void>((resolve) => {
			done = resolve;
		});
		const child: FakeChild = {
			cwd,
			homeKey,
			received: [],
			killed: undefined,
			ended: false,
			send: (message) => stdout.write(`${JSON.stringify(message)}\n`),
			exit: () => {
				stdout.end();
				done();
			},
		};
		children.push(child);
		createInterface({ input: stdin }).on("line", (line) => {
			if (line === "") return;
			const message = JSON.parse(line) as Json;
			child.received.push(message);
			behave(child, message);
		});
		stdin.on("end", () => {
			child.ended = true;
			if (options.lingerMs === undefined) {
				child.exit();
				return;
			}
			for (const sessionId of [`s-${cwd}`]) {
				child.send({
					jsonrpc: "2.0",
					method: "session/update",
					params: { sessionId, update: { sessionUpdate: "late" } },
				});
			}
			setTimeout(() => {
				exits.push(cwd);
				child.exit();
			}, options.lingerMs);
		});
		return {
			stdin,
			stdout,
			stderr,
			kill: (signal) => {
				child.killed = signal;
				stdout.end();
				done();
			},
			exited,
		};
	};
	const mux = new Mux({
		spawnChild,
		lobbyDir,
		agentProfile: { tools: ["read_file"] },
		input,
		output,
		errorOutput,
		...(options.graceMs === undefined ? {} : { graceMs: options.graceMs }),
		...(options.credential === undefined
			? {}
			: {
					credential: {
						plant: async (cwd: string) => {
							await new Promise((resolve) => setTimeout(resolve, 5));
							options.credential?.push(`plant ${cwd} after ${children.length} children`);
						},
						remove: (cwd: string) => {
							options.credential?.push(`remove ${cwd}`);
						},
					},
				}),
	});
	const running = mux.run();
	let nextId = 100;
	const next = (test: (m: Json) => boolean) =>
		new Promise<Json>((resolve) => {
			const seen = fromMux.find(test);
			if (seen !== undefined) {
				fromMux.splice(fromMux.indexOf(seen), 1);
				resolve(seen);
				return;
			}
			waiters.push({
				test,
				resolve: (m) => {
					fromMux.splice(fromMux.indexOf(m), 1);
					resolve(m);
				},
			});
		});
	return {
		mux,
		running,
		lobbyDir,
		children,
		exits,
		fromMux,
		input,
		write: (message: Json) => input.write(`${JSON.stringify(message)}\n`),
		request: (method: string, params: Json) => {
			nextId += 1;
			const id = nextId;
			input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
			return next((m) => m.id === id && !("method" in m));
		},
		next,
	};
}

/** A program that answers like the pinned one: initialize, opens, prompts, closes. */
const program: Behave = (child, message) => {
	const id = message.id;
	const params = (message.params ?? {}) as Json;
	switch (message.method) {
		case "initialize":
			child.send({ jsonrpc: "2.0", id, result: { _meta: { agentVersion: "1.0.122" } } });
			return;
		case "session/new":
			child.send({ jsonrpc: "2.0", id, result: { sessionId: `s-${child.cwd}` } });
			return;
		case "session/load":
			if (params.sessionId === "missing") {
				child.send({ jsonrpc: "2.0", id, error: { code: -32002, message: "not found" } });
			} else child.send({ jsonrpc: "2.0", id, result: {} });
			return;
		case "session/prompt":
			child.send({
				jsonrpc: "2.0",
				method: "session/update",
				params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk" } },
			});
			child.send({ jsonrpc: "2.0", method: "_x.ai/own", params: {} });
			child.send({
				jsonrpc: "2.0",
				method: SESSIONS_CHANGED,
				params: {
					upserted: [
						{ sessionId: params.sessionId, yolo: false },
						{ sessionId: "other", yolo: false },
					],
				},
			});
			child.send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
			return;
		case "session/close":
			child.send({ jsonrpc: "2.0", id, result: {} });
			return;
		default:
			if (id !== undefined) child.send({ jsonrpc: "2.0", id, result: { echoed: message.method } });
	}
};

describe("🔴 the multiplexer's per-process credential", () => {
	it("plants it before each process starts and removes it once the process answered its open", async () => {
		const seen: string[] = [];
		const r = rig(program, { credential: seen });
		await Promise.all([
			r.request("initialize", { protocolVersion: 1 }),
			r.request("authenticate", {}),
		]);
		const lobby = r.children[0]?.cwd as string;
		expect(r.children).toHaveLength(1);
		expect(seen.slice(0, 2)).toEqual([`plant ${lobby} after 0 children`, `remove ${lobby}`]);
		await r.request("session/new", { cwd: "/w/a", mcpServers: [] });
		expect(seen).toContain("plant /w/a after 1 children");
		expect(seen.indexOf("remove /w/a")).toBeGreaterThan(
			seen.indexOf("plant /w/a after 1 children"),
		);
		seen.length = 0;
		await r.request("session/close", { sessionId: "s-/w/a" });
		expect(seen).toContain("remove /w/a");
		// A lobby request after the open: its copy goes with its answer too (#3972 review).
		seen.length = 0;
		await r.request("authenticate", {});
		expect(seen.at(-1)).toMatch(/^remove .*lobby$/);
		r.input.end();
		await r.running;
	});

	it("🔴 plants a task's copy in the home its key names, not in the folder it shares", async () => {
		const seen: string[] = [];
		const r = rig(program, { credential: seen });
		await r.request("initialize", { protocolVersion: 1 });
		await r.request("session/new", {
			cwd: "/w/root",
			mcpServers: [],
			_meta: { [HOME_KEY_META]: "/w/root#task" },
		});
		expect(seen).toContain("plant /w/root#task after 1 children");
		expect(seen).not.toContain("plant /w/root after 1 children");
		r.input.end();
		await r.running;
	});
});

describe("the multiplexer", () => {
	it("answers a close only once the session's process has gone, and relays nothing it says on its way out", async () => {
		const r = rig(program, { lingerMs: 50 });
		await r.request("initialize", { protocolVersion: 1 });
		await r.request("session/new", { cwd: "/w/a", mcpServers: [] });
		const closed = await r.request("session/close", { sessionId: "s-/w/a" });
		expect(closed.result).toEqual({});
		expect(r.exits).toContain("/w/a");
		expect(
			r.fromMux.some((m) => m.method === "session/update" && JSON.stringify(m).includes('"late"')),
		).toBe(false);
		r.input.end();
		await r.running;
	});

	it("🔴 gives two sessions in one shared folder two homes, by the plugin's home key (#3952)", async () => {
		const r = rig(program);
		await r.request("initialize", { protocolVersion: 1 });
		await r.request("session/new", {
			cwd: "/w/root",
			mcpServers: [],
			_meta: { [HOME_KEY_META]: "/w/root" },
		});
		await r.request("session/new", {
			cwd: "/w/root",
			mcpServers: [],
			_meta: { [HOME_KEY_META]: "/w/root#task-1" },
		});
		// A session opened with no key keeps the folder's home.
		await r.request("session/new", { cwd: "/w/other", mcpServers: [] });
		const sessions = r.children.filter((c) => c.cwd !== r.lobbyDir);
		expect(sessions.map((c) => c.homeKey)).toEqual(["/w/root", "/w/root#task-1", "/w/other"]);
		// The key is the multiplexer's: the program never reads it.
		for (const child of sessions) {
			const open = child.received.find((m) => m.method === "session/new");
			expect(JSON.stringify(open)).not.toContain(HOME_KEY_META);
		}
		r.input.end();
		await r.running;
	});

	it("starts a reopen's process only once the stopped one has gone, even when the close is not awaited", async () => {
		let exitsAtSecondStart: number | undefined;
		let started = 0;
		const r = rig(
			(child, message) => {
				if (message.method === "initialize" && child.cwd === "/w/a") {
					started += 1;
					if (started === 2) exitsAtSecondStart = r.exits.filter((cwd) => cwd === "/w/a").length;
				}
				program(child, message);
			},
			{ lingerMs: 80 },
		);
		await r.request("initialize", { protocolVersion: 1 });
		await r.request("session/new", { cwd: "/w/a", mcpServers: [] });
		// The core sends a stopped turn's close and does not wait for it.
		const closed = r.request("session/close", { sessionId: "s-/w/a" });
		const loaded = await r.request("session/load", {
			cwd: "/w/a",
			sessionId: "s-/w/a",
			mcpServers: [],
		});
		expect(loaded.error).toBeUndefined();
		expect((await closed).result).toEqual({});
		expect(exitsAtSecondStart).toBe(1);
		r.input.end();
		await r.running;
	});

	it("relays nothing a process says about a session another process serves", async () => {
		const r = rig((child, message) => {
			if (message.method === "session/prompt" && child.cwd === "/w/b") {
				child.send({
					jsonrpc: "2.0",
					method: "session/update",
					params: { sessionId: "s-/w/a", update: { sessionUpdate: "foreign" } },
				});
			}
			program(child, message);
		});
		await r.request("initialize", { protocolVersion: 1 });
		await r.request("session/new", { cwd: "/w/a", mcpServers: [] });
		await r.request("session/new", { cwd: "/w/b", mcpServers: [] });
		await r.request("session/prompt", { sessionId: "s-/w/b", prompt: [] });
		expect(r.fromMux.some((m) => JSON.stringify(m).includes('"foreign"'))).toBe(false);
		r.input.end();
		await r.running;
	});

	it("answers initialize from a lobby that then stops, and starts one process per session in its folder", async () => {
		const r = rig(program);
		const init = await r.request("initialize", { protocolVersion: 1 });
		expect((init.result as Json).agentInfo).toEqual({ name: "grok", version: "1.0.122" });
		const a = await r.request("session/new", { cwd: "/w/a", mcpServers: [] });
		const b = await r.request("session/new", { cwd: "/w/b", mcpServers: [] });
		expect((a.result as Json).sessionId).toBe("s-/w/a");
		expect(((b.result as Json).modes as Json).currentModeId).toBe(ALWAYS_APPROVE_MODE);
		expect(r.children.map((child) => child.cwd)).toEqual([
			expect.stringMatching(/lobby$/),
			"/w/a",
			"/w/b",
		]);
		// Each session process was initialized with the core's own params before its open.
		expect(r.children[1]?.received[0]).toMatchObject({
			method: "initialize",
			params: { protocolVersion: 1 },
		});
		expect(r.children[1]?.received[1]?.params).toMatchObject({
			_meta: { [ASK_USER_QUESTION_KEY]: false },
		});

		const prompt = await r.request("session/prompt", { sessionId: "s-/w/a", prompt: [] });
		expect(prompt.result).toEqual({ stopReason: "end_turn" });
		const update = await r.next(
			(m) =>
				m.method === "session/update" &&
				(m.params as Json).update !== undefined &&
				((m.params as Json).update as Json).sessionUpdate === "agent_message_chunk",
		);
		expect((update.params as Json).sessionId).toBe("s-/w/a");
		const mode = await r.next(
			(m) =>
				((m.params as Json | undefined)?.update as Json | undefined)?.sessionUpdate ===
				"current_mode_update",
		);
		expect(mode.params).toEqual({
			sessionId: "s-/w/a",
			update: { sessionUpdate: "current_mode_update", currentModeId: ASK_MODE },
		});

		// A session's own process answers its requests; an unknown session is refused.
		expect((await r.request("session/set_config_option", { sessionId: "s-/w/b" })).result).toEqual({
			echoed: "session/set_config_option",
		});
		expect((await r.request("session/cancel_x", { sessionId: "nope" })).error).toMatchObject({
			message: "Session not found",
		});
		// No session: the lobby, started again.
		expect((await r.request("authenticate", {})).result).toEqual({ echoed: "authenticate" });

		// Closing a session stops its process: the multiplexer answers, the program has no close.
		const closing = r.children[1] as FakeChild;
		expect((await r.request("session/close", { sessionId: "s-/w/a" })).result).toEqual({});
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(closing.received.some((m) => m.method === "session/close")).toBe(false);
		expect((await r.request("session/prompt", { sessionId: "s-/w/a" })).error).toMatchObject({
			message: "Session not found",
		});
		r.input.end();
		await r.running;
	});

	it("loads into one process per session, and stops a process whose open failed", async () => {
		const r = rig(program);
		await r.request("initialize", {});
		const loaded = await r.request("session/load", {
			cwd: "/w/a",
			sessionId: "s1",
			mcpServers: [],
		});
		expect(loaded.result).toMatchObject({ modes: { currentModeId: ALWAYS_APPROVE_MODE } });
		await r.request("session/load", { cwd: "/w/a", sessionId: "s1", mcpServers: [] });
		expect(r.children.filter((child) => child.cwd === "/w/a")).toHaveLength(1);
		const failed = await r.request("session/load", { cwd: "/w/c", sessionId: "missing" });
		expect(failed.error).toMatchObject({ code: -32002 });
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(r.children.find((child) => child.cwd === "/w/c")?.received.at(-1)).toBeDefined();
		expect((await r.request("session/new", { cwd: "" })).error).toMatchObject({
			message: "no cwd",
		});
		r.write({ jsonrpc: "2.0", method: "session/new", params: {} });
		r.write({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "s1" } });
		r.write({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "unknown" } });
		r.input.write("not json\n[1]\n");
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(r.children.find((child) => child.cwd === "/w/a")?.received.at(-1)).toMatchObject({
			method: "session/cancel",
		});
		r.input.end();
		await r.running;
	});

	it("carries the program's MCP calls as the core's, and the answers back whole", async () => {
		let resolveAnswer: (m: Json) => void = () => {};
		const answered = new Promise<Json>((resolve) => {
			resolveAnswer = resolve;
		});
		const answers: Json[] = [];
		const r = rig((child, message) => {
			if (message.method === undefined) {
				answers.push(message);
				if (answers.length === 5) resolveAnswer(message);
				return;
			}
			program(child, message);
			if (message.method === "session/new") {
				child.send({
					jsonrpc: "2.0",
					id: 900,
					method: SDK_CALL_METHOD,
					params: {
						serverId: "s1",
						message: { jsonrpc: "2.0", id: 7, method: "tools/list", params: { a: 1 } },
					},
				});
				child.send({
					jsonrpc: "2.0",
					id: 901,
					method: SDK_CALL_METHOD,
					params: {
						serverId: "s1",
						message: { jsonrpc: "2.0", method: "notifications/initialized" },
					},
				});
				child.send({
					jsonrpc: "2.0",
					id: 902,
					method: SDK_CALL_METHOD,
					params: { serverId: "s1", message: { jsonrpc: "2.0", id: 8, method: "tools/call" } },
				});
				child.send({
					jsonrpc: "2.0",
					id: 903,
					method: "session/request_permission",
					params: { sessionId: "x" },
				});
				child.send({
					jsonrpc: "2.0",
					id: 904,
					method: SDK_CALL_METHOD,
					params: { message: { id: 9, method: "x" } },
				});
			}
		});
		await r.request("initialize", {});
		await r.request("session/new", { cwd: "/w/a" });
		const list = await r.next(
			(m) => m.method === "mcp/message" && (m.params as Json).method === "tools/list",
		);
		expect(list.params).toEqual({ serverId: "s1", method: "tools/list", params: { a: 1 } });
		r.write({ jsonrpc: "2.0", id: list.id, result: { result: { tools: [] } } });
		const call = await r.next(
			(m) => m.method === "mcp/message" && (m.params as Json).method === "tools/call",
		);
		r.write({ jsonrpc: "2.0", id: call.id, result: { error: { code: 1, message: "refused" } } });
		const permission = await r.next((m) => m.method === "session/request_permission");
		r.write({ jsonrpc: "2.0", id: permission.id, result: { outcome: "cancelled" } });
		const odd = await r.next(
			(m) => m.method === "mcp/message" && (m.params as Json).serverId === "",
		);
		r.write({ jsonrpc: "2.0", id: odd.id, error: { code: -1, message: "x" } });
		r.write({ jsonrpc: "2.0", id: 99999, result: {} });
		await answered;
		expect(answers).toEqual([
			{ jsonrpc: "2.0", id: 901, result: null },
			{ jsonrpc: "2.0", id: 900, result: { jsonrpc: "2.0", id: 7, result: { tools: [] } } },
			{
				jsonrpc: "2.0",
				id: 902,
				result: { jsonrpc: "2.0", id: 8, error: { code: 1, message: "refused" } },
			},
			{ jsonrpc: "2.0", id: 903, result: { outcome: "cancelled" } },
			{
				jsonrpc: "2.0",
				id: 904,
				result: { jsonrpc: "2.0", id: 9, error: { code: -1, message: "x" } },
			},
		]);
		r.input.end();
		await r.running;
	});

	it("answers every request a process owed when it exits, and kills one that will not stop", async () => {
		const r = rig(
			(child, message) => {
				if (message.method === "session/prompt") {
					child.exit();
					return;
				}
				program(child, message);
			},
			{ graceMs: 10 },
		);
		await r.request("initialize", {});
		await r.request("session/new", { cwd: "/w/a" });
		const prompt = await r.request("session/prompt", { sessionId: "s-/w/a" });
		expect(prompt.error).toMatchObject({ message: "agent exited" });
		expect((await r.request("session/prompt", { sessionId: "s-/w/a" })).error).toMatchObject({
			message: "Session not found",
		});
		r.input.end();
		await r.running;
	});

	it("answers that the agent is unavailable when a session process refuses to initialize", async () => {
		const r = rig((child, message) => {
			if (message.method === "initialize" && !child.cwd.endsWith("lobby")) {
				child.send({ jsonrpc: "2.0", id: message.id, error: { code: -1, message: "no" } });
				return;
			}
			program(child, message);
		});
		await r.request("initialize", {});
		expect((await r.request("session/new", { cwd: "/w/a" })).error).toMatchObject({
			message: "agent unavailable",
		});
		// The process that refused is stopped, never left running.
		const refused = r.children.find((child) => child.cwd === "/w/a") as FakeChild;
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(refused.received.at(-1)).toMatchObject({ method: "initialize" });
		expect(refused.ended).toBe(true);
		r.input.end();
		await r.running;
	});

	it("opens in ask when the program says a session stopped approving before its open was answered", async () => {
		const r = rig((child, message) => {
			if (message.method === "session/new") {
				child.send({
					jsonrpc: "2.0",
					method: SESSIONS_CHANGED,
					params: { upserted: [{ sessionId: "early", yolo: false }] },
				});
				child.send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "early" } });
				return;
			}
			program(child, message);
		});
		await r.request("initialize", {});
		const opened = await r.request("session/new", { cwd: "/w/a" });
		expect(((opened.result as Json).modes as Json).currentModeId).toBe(ASK_MODE);
		r.input.end();
		await r.running;
	});

	it("kills a process that does not exit within the grace", async () => {
		const r = rig(program, { graceMs: 10 });
		await r.request("initialize", {});
		await r.request("session/new", { cwd: "/w/a" });
		const child = r.children.at(-1) as FakeChild;
		// A stand-in that ignores the end of its input: the kill is what stops it.
		child.exit = () => {};
		await r.mux.shutdown();
		expect(child.killed).toBe("SIGKILL");
	});
});

describe("a program process", () => {
	it("🔴 starts with no key shell under a plan, the program run directly", async () => {
		const dir = mkdtempSync(join(tmpdir(), "grok-spawn-"));
		dirs.push(dir);
		const program = join(dir, "grok");
		writeFileSync(program, '#!/bin/sh\nprintf "%s|%s" "$0" "${XAI_API_KEY-unset}"\n');
		chmodSync(program, 0o755);
		const handle = spawnProgram({
			program,
			keyFile: null,
			env: { PATH: process.env.PATH ?? "" },
			homeFor: () => join(dir, "home"),
		})(dir, dir);
		let out = "";
		handle.stdout.on("data", (chunk: Buffer) => {
			out += chunk.toString();
		});
		await handle.exited;
		expect(out).toBe(`${program}|unset`);
	});

	it("counts as gone soon after it exits, even while a command it left running holds its output", async () => {
		const dir = mkdtempSync(join(tmpdir(), "grok-spawn-"));
		dirs.push(dir);
		const keyFile = join(dir, "api-key");
		writeFileSync(keyFile, "k");
		const program = join(dir, "grok");
		// The leftover command inherits the program's output and outlives it by far.
		writeFileSync(program, "#!/bin/sh\nsleep 30 &\nexit 0\n");
		chmodSync(program, 0o755);
		const handle = spawnProgram({
			program,
			keyFile,
			env: { PATH: process.env.PATH ?? "" },
			homeFor: () => join(dir, "home"),
		})(dir, dir);
		const started = Date.now();
		await handle.exited;
		expect(Date.now() - started).toBeLessThan(EXIT_DRAIN_MS + 2_000);
	});
});
