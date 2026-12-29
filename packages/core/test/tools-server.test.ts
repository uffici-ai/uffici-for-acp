/**
 * Uffici's tool server (#3260): the closed tool set, the request binding, withheld
 * tools, `uffici_rerun`, and the list hash — against a fake wire and a real ledger.
 */

import { afterEach, describe, expect, it } from "vitest";

import { INSTRUCTIONS } from "../src/call-instructions.ts";
import {
	callAnswer,
	NOT_AVAILABLE,
	PLUGIN_TOOL_DESCRIPTION_MAX_CHARS,
	PLUGIN_TOOLS,
	pluginToolHandler,
	registerPluginTool,
	UPLOAD_PLACE_GUIDANCE,
} from "../src/tools/plugin-tools.ts";
import {
	CALL_DEADLINE_MS,
	createToolServer,
	LIST_DEADLINE_MS,
	TOOL_DENIED_INSTRUCTION,
	type ToolWire,
	UFFICI_TOOL_SERVER_NAME,
} from "../src/tools/server.ts";
import type { CallAnswer, CallOptions } from "../src/wire/client.ts";
import { RequestLedger } from "../src/wire/ledger.ts";

interface Sent {
	readonly op: string;
	readonly params: Readonly<Record<string, unknown>>;
	readonly options: CallOptions;
}

const NEEDS_APPROVAL = {
	callUrn: null,
	result: {
		ok: false,
		error: "needs_approval",
		message:
			"A person must approve this tool before it runs, and they have been asked in the conversation.",
	},
};

function tool(name: string, description = `${name} does a thing.`) {
	return {
		name,
		description,
		parameters: { type: "object", properties: { q: { type: "string" } } },
		permission: "allow",
	};
}

/** A wire that records every call and answers from a table. */
class FakeWire implements ToolWire {
	features: ReadonlySet<string> = new Set(["tools", "rerun"]);
	readonly sent: Sent[] = [];
	list: unknown[] = [];
	listAnswer: CallAnswer | undefined;
	answer: CallAnswer = {
		ok: true,
		payload: { callUrn: "urn:uffici:tool_call:7", result: { ok: true } },
	};

	async call(
		op: string,
		params: Readonly<Record<string, unknown>> = {},
		options: CallOptions = {},
	): Promise<CallAnswer> {
		this.sent.push({ op, params, options });
		if (op === "tools.list") return this.listAnswer ?? { ok: true, payload: { tools: this.list } };
		return this.answer;
	}

	ops(op: string): Sent[] {
		return this.sent.filter((sent) => sent.op === op);
	}
}

function ledger() {
	const at = { mono: 1_000, wall: Date.parse("2026-12-05T10:00:00Z") };
	const held = new RequestLedger({ now: () => at.mono, wallNow: () => at.wall });
	const open = (requestId: string, conversationId: string, ms = 60_000) =>
		held.receive(requestId, conversationId, new Date(at.wall + ms).toISOString());
	return { at, held, open };
}

const parsed = (text: string) => JSON.parse(text) as Record<string, unknown>;

afterEach(() => {
	// Every test restores what it registered; the defaults stand.
	expect(pluginToolHandler("uffici_recall")).toBeDefined();
});

describe("PLUGIN_TOOLS", () => {
	it("is exactly the nine fixed tools, in order — a tenth is a deliberate edit", () => {
		expect(PLUGIN_TOOLS.map((t) => t.name)).toEqual([
			"uffici_rerun",
			"uffici_recall",
			"uffici_remember",
			"uffici_forget",
			"uffici_unfold",
			"uffici_download",
			"uffici_upload",
			"uffici_attach",
			"uffici_ask",
		]);
		expect(Object.isFrozen(PLUGIN_TOOLS)).toBe(true);
	});

	it("carries Uffici-authored descriptions of at most 1,024 characters and object schemas", () => {
		for (const t of PLUGIN_TOOLS) {
			expect(t.description.length).toBeGreaterThan(0);
			expect(t.description.length).toBeLessThanOrEqual(PLUGIN_TOOL_DESCRIPTION_MAX_CHARS);
			expect(t.description).toMatch(/Uffici/);
			expect(t.inputSchema.type).toBe("object");
		}
	});

	it("🔴 the upload says where people find what it saved: a folder in Files, or the conversation", () => {
		const upload = PLUGIN_TOOLS.find((t) => t.name === "uffici_upload");
		expect(upload?.description).toContain(UPLOAD_PLACE_GUIDANCE);
	});

	it("takes a handler only for one of its own names, and restores the one replaced", async () => {
		expect(() => registerPluginTool("uffici_other", async () => NOT_AVAILABLE)).toThrow(
			/not one of the plugin's tools/,
		);
		expect(pluginToolHandler("uffici_other")).toBeUndefined();
		const handler = async () => ({ text: "recalled", isError: false });
		const restore = registerPluginTool("uffici_recall", handler);
		expect(pluginToolHandler("uffici_recall")).toBe(handler);
		restore();
		expect(pluginToolHandler("uffici_recall")).not.toBe(handler);
		// A restore after another registration leaves the later one in place.
		const later = async () => ({ text: "later", isError: false });
		const undoFirst = registerPluginTool("uffici_recall", handler);
		const undoLater = registerPluginTool("uffici_recall", later);
		undoFirst();
		expect(pluginToolHandler("uffici_recall")).toBe(later);
		undoLater();
		undoFirst();
	});
});

describe("callAnswer", () => {
	it("keeps the platform's result whole, marks an ok:false result an error, and relays a call failure's sentence", () => {
		expect(
			callAnswer({ ok: true, payload: { callUrn: "urn:uffici:tool_call:1", result: [1] } }),
		).toEqual({
			text: JSON.stringify({ callUrn: "urn:uffici:tool_call:1", result: [1] }),
			isError: false,
		});
		expect(callAnswer({ ok: true, payload: { result: "x" } }).text).toBe(
			JSON.stringify({ callUrn: null, result: "x" }),
		);
		expect(callAnswer({ ok: true, payload: NEEDS_APPROVAL })).toEqual({
			text: JSON.stringify(NEEDS_APPROVAL),
			isError: true,
		});
		expect(
			parsed(
				callAnswer({
					ok: false,
					error: { class: "timed_out", instruction: INSTRUCTIONS.timed_out },
				}).text,
			),
		).toEqual({ error: INSTRUCTIONS.timed_out, errorClass: "timed_out" });
	});
});

describe("ToolServer", () => {
	it("is named uffici and presents the fixed set beside the platform's tools, as the platform wrote them", async () => {
		const wire = new FakeWire();
		wire.list = [tool("fetch"), tool("read_table", "Reads a table.")];
		const { held } = ledger();
		const server = createToolServer("c-1", wire, held);
		expect(server.name).toBe(UFFICI_TOOL_SERVER_NAME);
		expect(UFFICI_TOOL_SERVER_NAME).toBe("uffici");
		await server.refresh();
		expect(wire.ops("tools.list")).toEqual([
			{
				op: "tools.list",
				params: { conversationId: "c-1" },
				options: { deadlineMs: LIST_DEADLINE_MS },
			},
		]);
		expect(server.tools().map((t) => t.name)).toEqual([
			...PLUGIN_TOOLS.map((t) => t.name),
			"fetch",
			"read_table",
		]);
		expect(server.tools().at(-1)).toEqual({
			name: "read_table",
			description: "Reads a table.",
			inputSchema: wire.list[1] && (wire.list[1] as { parameters: unknown }).parameters,
		});
	});

	it("forwards a listed tool's call as tools.call on the conversation's open request, and returns the platform's result", async () => {
		const wire = new FakeWire();
		wire.list = [tool("fetch")];
		const { held, open } = ledger();
		open("r-1", "c-1");
		const server = createToolServer("c-1", wire, held);
		await server.refresh();
		const answer = await server.call("fetch", { q: "x" });
		expect(answer).toEqual({
			text: JSON.stringify({ callUrn: "urn:uffici:tool_call:7", result: { ok: true } }),
			isError: false,
		});
		expect(wire.ops("tools.call")).toEqual([
			{
				op: "tools.call",
				params: { name: "fetch", arguments: { q: "x" }, requestId: "r-1" },
				options: { requestId: "r-1", deadlineMs: CALL_DEADLINE_MS },
			},
		]);
	});

	it("binds a call to the ledger's request, never one the harness's arguments name", async () => {
		const wire = new FakeWire();
		wire.list = [tool("fetch")];
		const { held, open } = ledger();
		open("r-own", "c-1");
		open("r-other", "c-2");
		const server = createToolServer("c-1", wire, held);
		await server.refresh();
		await server.call("fetch", { requestId: "r-other", q: "x" });
		const [sent] = wire.ops("tools.call");
		expect(sent?.params.requestId).toBe("r-own");
		expect(sent?.options.requestId).toBe("r-own");
		// The harness's own field travels inside the tool's arguments, untouched.
		expect(sent?.params.arguments).toEqual({ requestId: "r-other", q: "x" });
	});

	it("answers a call with no open request here, with the copied sentence, and sends nothing", async () => {
		const wire = new FakeWire();
		wire.list = [tool("fetch")];
		const { held, open, at } = ledger();
		const server = createToolServer("c-1", wire, held);
		await server.refresh();
		const refused = { error: INSTRUCTIONS.not_permitted, errorClass: "not_permitted" };
		// None received.
		expect(parsed((await server.call("fetch", {})).text)).toEqual(refused);
		// Closed by done.
		open("r-1", "c-1");
		held.close("r-1", "answered");
		expect(parsed((await server.call("fetch", {})).text)).toEqual(refused);
		// Past its deadline.
		open("r-2", "c-1", 5_000);
		at.mono += 5_000;
		expect(parsed((await server.call("fetch", {})).text)).toEqual(refused);
		// Another conversation's open request is not this one's.
		open("r-3", "c-2");
		const answer = await server.call("uffici_rerun", { call: "urn:uffici:tool_call:1" });
		expect(answer.isError).toBe(true);
		expect(parsed(answer.text)).toEqual(refused);
		expect(wire.ops("tools.call")).toEqual([]);
		expect(wire.ops("tools.rerun")).toEqual([]);
	});

	it("takes the newest open request, and none read back from a previous process", () => {
		const { held, open } = ledger();
		open("r-1", "c-1");
		open("r-2", "c-1");
		expect(held.openRequestFor("c-1")).toBe("r-2");
		held.close("r-2", "answered");
		expect(held.openRequestFor("c-1")).toBe("r-1");
		expect(held.openRequestFor("c-9")).toBeUndefined();
	});

	it("relays a refusal the platform sent verbatim", async () => {
		const wire = new FakeWire();
		wire.list = [tool("update_card")];
		wire.answer = { ok: true, payload: NEEDS_APPROVAL };
		const { held, open } = ledger();
		open("r-1", "c-1");
		const server = createToolServer("c-1", wire, held);
		await server.refresh();
		expect(await server.call("update_card", {})).toEqual({
			text: JSON.stringify(NEEDS_APPROVAL),
			isError: true,
		});
		wire.answer = {
			ok: false,
			error: { class: "not_permitted", instruction: INSTRUCTIONS.not_permitted },
		};
		expect(parsed((await server.call("update_card", {})).text)).toEqual({
			error: INSTRUCTIONS.not_permitted,
			errorClass: "not_permitted",
		});
	});

	it("refuses a tool in neither list here, a uffici_ name outside the set included", async () => {
		const wire = new FakeWire();
		wire.list = [tool("fetch")];
		const { held, open } = ledger();
		open("r-1", "c-1");
		const server = createToolServer("c-1", wire, held);
		await server.refresh();
		for (const name of ["delete_everything", "uffici_shell", "uffici_"]) {
			expect(parsed((await server.call(name, {})).text)).toEqual({
				error: INSTRUCTIONS.unknown_op,
				errorClass: "unknown_op",
			});
		}
		expect(server.tools().map((t) => t.name)).not.toContain("uffici_shell");
		expect(wire.sent.filter((s) => s.op !== "tools.list")).toEqual([]);
	});

	it("refuses arguments that are not an object here; absent arguments are an empty object", async () => {
		const wire = new FakeWire();
		wire.list = [tool("fetch")];
		const { held, open } = ledger();
		open("r-1", "c-1");
		const server = createToolServer("c-1", wire, held);
		await server.refresh();
		expect(parsed((await server.call("fetch", [1])).text).errorClass).toBe("malformed_payload");
		expect(parsed((await server.call("fetch", "x")).text).errorClass).toBe("malformed_payload");
		await server.call("fetch", undefined);
		expect(wire.ops("tools.call").map((s) => s.params.arguments)).toEqual([{}]);
	});

	it("accepts uffici_rerun with an empty platform list and forwards it as tools.rerun on the open request", async () => {
		const wire = new FakeWire();
		wire.answer = { ok: true, payload: { callUrn: "urn:uffici:tool_call:9", result: { rows: 3 } } };
		const { held, open } = ledger();
		open("r-1", "c-1");
		const server = createToolServer("c-1", wire, held);
		await server.refresh();
		const answer = await server.call("uffici_rerun", {
			call: "urn:uffici:tool_call:4",
			requestId: "r-forged",
		});
		expect(answer).toEqual({
			text: JSON.stringify({ callUrn: "urn:uffici:tool_call:9", result: { rows: 3 } }),
			isError: false,
		});
		expect(wire.ops("tools.rerun")).toEqual([
			{
				op: "tools.rerun",
				params: { call: "urn:uffici:tool_call:4", requestId: "r-1" },
				options: { requestId: "r-1", deadlineMs: 120_000 },
			},
		]);
	});

	it("answers uffici_rerun's not-available sentence to a companion without rerun, and sends nothing", async () => {
		const wire = new FakeWire();
		wire.features = new Set(["tools"]);
		const { held, open } = ledger();
		open("r-1", "c-1");
		const server = createToolServer("c-1", wire, held);
		expect(await server.call("uffici_rerun", { call: "urn:uffici:tool_call:4" })).toEqual(
			NOT_AVAILABLE,
		);
		expect(parsed(NOT_AVAILABLE.text)).toEqual({
			error: INSTRUCTIONS.unknown_op,
			errorClass: "unknown_op",
		});
		expect(wire.ops("tools.rerun")).toEqual([]);
	});

	it("answers the eight unimplemented fixed tools not-available until a handler replaces theirs", async () => {
		const wire = new FakeWire();
		const { held, open } = ledger();
		open("r-1", "c-1");
		const server = createToolServer("c-1", wire, held);
		for (const t of PLUGIN_TOOLS.slice(1)) {
			expect(await server.call(t.name, {})).toEqual(NOT_AVAILABLE);
		}
		const seen: unknown[] = [];
		const restore = registerPluginTool("uffici_remember", async (args, context) => {
			seen.push(args, context.conversationId, context.requestId);
			await context.call("memory.remember", { text: args.text, requestId: "forged" }, 1_000);
			return { text: "kept", isError: false };
		});
		try {
			expect(await server.call("uffici_remember", { text: "t" })).toEqual({
				text: "kept",
				isError: false,
			});
		} finally {
			restore();
		}
		expect(seen).toEqual([{ text: "t" }, "c-1", "r-1"]);
		expect(wire.ops("memory.remember")[0]?.params).toEqual({ text: "t", requestId: "r-1" });
	});

	it("leaves a withheld tool out of the list and refuses its call with the platform's tool_denied, never forwarded", async () => {
		const wire = new FakeWire();
		wire.list = [tool("web_search"), tool("fetch")];
		let withheld: readonly string[] = ["web_search"];
		const { held, open } = ledger();
		open("r-1", "c-1");
		const server = createToolServer("c-1", wire, held, { withheld: () => withheld });
		await server.refresh();
		expect(server.tools().map((t) => t.name)).toContain("fetch");
		expect(server.tools().map((t) => t.name)).not.toContain("web_search");
		const answer = await server.call("web_search", { q: "x" });
		expect(answer.isError).toBe(true);
		expect(parsed(answer.text)).toEqual({
			callUrn: null,
			result: {
				ok: false,
				status: 403,
				error: "tool_denied",
				tool: "web_search",
				message: TOOL_DENIED_INSTRUCTION,
			},
		});
		expect(wire.ops("tools.call")).toEqual([]);
		// The member answers [] at the next fetch: the list changed, and both are shown.
		withheld = [];
		expect(await server.refresh()).toBe(true);
		expect(server.tools().map((t) => t.name)).toEqual(
			expect.arrayContaining(["web_search", "fetch"]),
		);
		await server.call("web_search", { q: "x" });
		expect(wire.ops("tools.call").map((s) => s.params.name)).toEqual(["web_search"]);
	});

	it("reports a change only when names, descriptions or schemas changed", async () => {
		const wire = new FakeWire();
		const { held } = ledger();
		const server = createToolServer("c-1", wire, held);
		const empty = server.listHash;
		expect(await server.refresh()).toBe(false);
		expect(server.listHash).toBe(empty);
		wire.list = [tool("fetch")];
		expect(await server.refresh()).toBe(true);
		expect(await server.refresh()).toBe(false);
		wire.list = [tool("fetch", "Fetches, differently.")];
		expect(await server.refresh()).toBe(true);
		wire.list = [{ ...tool("fetch", "Fetches, differently."), parameters: { type: "object" } }];
		expect(await server.refresh()).toBe(true);
		// The permission is not part of what the harness is shown.
		wire.list = [
			{
				...tool("fetch", "Fetches, differently."),
				parameters: { type: "object" },
				permission: "ask",
			},
		];
		expect(await server.refresh()).toBe(false);
	});

	it("keeps the list in hand when the read fails or the withheld names cannot be read", async () => {
		const wire = new FakeWire();
		wire.list = [tool("fetch")];
		const warnings: string[] = [];
		const log = { info: () => {}, warn: (message: string) => warnings.push(message) };
		let fail = false;
		const { held } = ledger();
		const server = createToolServer("c-1", wire, held, {
			log,
			withheld: () => {
				if (fail) throw new Error("unreadable");
				return [];
			},
		});
		await server.refresh();
		const hash = server.listHash;
		wire.listAnswer = {
			ok: false,
			error: { class: "timed_out", instruction: INSTRUCTIONS.timed_out },
		};
		expect(await server.refresh()).toBe(false);
		wire.listAnswer = { ok: true, payload: { tools: "nope" } };
		expect(await server.refresh()).toBe(false);
		wire.listAnswer = undefined;
		fail = true;
		expect(await server.refresh()).toBe(false);
		expect(server.listHash).toBe(hash);
		expect(server.tools().map((t) => t.name)).toContain("fetch");
		expect(warnings).toEqual([
			"tools.list_failed",
			"tools.list_failed",
			"tools.withheld_unreadable",
		]);
	});

	it("leaves out and counts a platform tool named like a fixed tool, and skips unreadable and repeated entries", async () => {
		const wire = new FakeWire();
		wire.list = [
			tool("uffici_recall"),
			tool("fetch"),
			tool("fetch", "A second fetch."),
			{ name: "bad name" },
			{ name: "x", description: 1, parameters: {} },
			"nope",
		];
		const warnings: unknown[] = [];
		const { held } = ledger();
		const server = createToolServer("c-1", wire, held, {
			log: { info: () => {}, warn: (_m: string, attrs?: unknown) => warnings.push(attrs) },
		});
		await server.refresh();
		expect(server.collisions).toBe(1);
		expect(warnings).toEqual([{ event: "tools.collision", count: 1 }]);
		const presented = server.tools().filter((t) => !t.name.startsWith("uffici_"));
		expect(presented).toEqual([
			{ name: "fetch", description: "fetch does a thing.", inputSchema: tool("fetch").parameters },
		]);
		expect(server.tools().filter((t) => t.name === "uffici_recall")).toHaveLength(1);
		expect(server.tools().find((t) => t.name === "uffici_recall")?.description).toMatch(
			/Uffici memory/,
		);
	});

	it("never logs a call's arguments or a result", async () => {
		const wire = new FakeWire();
		wire.list = [tool("fetch")];
		const lines: unknown[] = [];
		const log = {
			info: (...a: unknown[]) => lines.push(a),
			warn: (...a: unknown[]) => lines.push(a),
		};
		const { held, open } = ledger();
		const server = createToolServer("c-1", wire, held, { log });
		await server.refresh();
		await server.call("fetch", { q: "secret-argument" });
		open("r-1", "c-1");
		wire.answer = { ok: true, payload: { callUrn: null, result: "secret-result" } };
		await server.call("fetch", { q: "secret-argument" });
		expect(JSON.stringify(lines)).not.toMatch(/secret-/);
		expect(lines).toEqual([["tools.call_unbound", { event: "tools.call_unbound", tool: "fetch" }]]);
	});
});
