/**
 * The `acp` seam (#3260): each session's server declared as `{type: "acp", name,
 * serverId}` and every `mcp/message` answered by the server that id names, in the
 * shapes the contract probe recorded on the pinned adapter.
 */

import { describe, expect, it } from "vitest";

import { INSTRUCTIONS } from "../src/call-instructions.ts";
import { ACP_MCP_VERSION, AcpTransport } from "../src/tools/acp-transport.ts";
import type { ToolEndpoint } from "../src/tools/transport.ts";

function endpoint(label: string, calls: { name: string; args: unknown }[] = []): ToolEndpoint {
	return {
		name: "uffici",
		tools: () => [
			{ name: "fetch", description: `${label} fetch`, inputSchema: { type: "object" } },
		],
		call: async (name, args) => {
			calls.push({ name, args });
			return { text: `${label}:${name}`, isError: false };
		},
	};
}

async function served(transport: AcpTransport, target: ToolEndpoint) {
	const attached = await transport.serve(target);
	return { attached, serverId: (attached.entry as { serverId: string }).serverId };
}

describe("the acp transport", () => {
	it("declares each session's server as type acp, named as the endpoint, with an id of its own", async () => {
		const transport = new AcpTransport("1.2.3");
		const a = await served(transport, endpoint("a"));
		const b = await served(transport, endpoint("b"));
		expect(a.attached.entry).toEqual({ type: "acp", name: "uffici", serverId: a.serverId });
		expect(a.serverId).not.toEqual(b.serverId);
		expect(transport.seam).toBe("acp");
		expect(transport.handles("mcp/message")).toBe(true);
		expect(transport.handles("session/request_permission")).toBe(false);
	});

	it("answers server/discover with every field the pinned adapter requires", async () => {
		const transport = new AcpTransport("1.2.3");
		const { serverId } = await served(transport, endpoint("a"));
		expect(await transport.incoming({ serverId, method: "server/discover", params: {} })).toEqual({
			result: {
				supportedVersions: [ACP_MCP_VERSION],
				capabilities: { tools: { listChanged: true } },
				serverInfo: { name: "uffici", version: "1.2.3" },
				resultType: "complete",
				ttlMs: 0,
				cacheScope: "private",
			},
		});
	});

	it("lists the endpoint's tools in the MCP Tool shape", async () => {
		const transport = new AcpTransport("1.2.3");
		const { serverId } = await served(transport, endpoint("a"));
		expect(await transport.incoming({ serverId, method: "tools/list" })).toEqual({
			result: {
				tools: [{ name: "fetch", description: "a fetch", inputSchema: { type: "object" } }],
				resultType: "complete",
			},
		});
	});

	it("routes a call by serverId alone: a sessionId naming another session reaches nothing else", async () => {
		const transport = new AcpTransport("1.2.3");
		const callsA: { name: string; args: unknown }[] = [];
		const callsB: { name: string; args: unknown }[] = [];
		const a = await served(transport, endpoint("a", callsA));
		const b = await served(transport, endpoint("b", callsB));
		// The second server's call, its sessionId naming the first: only the id routes it.
		const answer = await transport.incoming({
			serverId: b.serverId,
			sessionId: "the-other-session",
			method: "tools/call",
			params: { name: "fetch", arguments: { url: "x" } },
		});
		expect(answer).toEqual({
			result: {
				content: [{ type: "text", text: "b:fetch" }],
				isError: false,
				resultType: "complete",
			},
		});
		expect(callsB).toEqual([{ name: "fetch", args: { url: "x" } }]);
		expect(callsA).toEqual([]);
		// An id no server holds reaches neither, while both are attached.
		expect(
			await transport.incoming({
				serverId: "nobody",
				method: "tools/call",
				params: { name: "fetch" },
			}),
		).toEqual({ error: { code: -32602, message: "unknown server" } });
		expect(callsA).toEqual([]);
		expect(a.serverId).not.toEqual(b.serverId);
	});

	it("calls with empty arguments when the message carries none", async () => {
		const transport = new AcpTransport("1.2.3");
		const calls: { name: string; args: unknown }[] = [];
		const { serverId } = await served(transport, endpoint("a", calls));
		await transport.incoming({ serverId, method: "tools/call", params: { name: "fetch" } });
		expect(calls).toEqual([{ name: "fetch", args: {} }]);
	});

	it("answers the copied sentence, never the error's text, when a call fails on its way", async () => {
		const transport = new AcpTransport("1.2.3");
		const { serverId } = await served(transport, {
			...endpoint("a"),
			call: async () => {
				throw new Error("secret detail");
			},
		});
		const answer = (await transport.incoming({
			serverId,
			method: "tools/call",
			params: { name: "fetch" },
		})) as { result: { content: { text: string }[]; isError: boolean } };
		expect(answer.result.isError).toBe(true);
		expect(answer.result.content[0]?.text).toContain(INSTRUCTIONS.upstream_failed);
		expect(JSON.stringify(answer)).not.toContain("secret detail");
	});

	it("refuses a closed server, an unknown one, a nameless call and an unknown method", async () => {
		const transport = new AcpTransport("1.2.3");
		const calls: { name: string; args: unknown }[] = [];
		const { attached, serverId } = await served(transport, endpoint("a", calls));
		expect(await transport.incoming({ serverId, method: "tools/call", params: {} })).toEqual({
			error: { code: -32602, message: "no tool name" },
		});
		expect(await transport.incoming({ serverId, method: "resources/list" })).toEqual({
			error: { code: -32601, message: "Method not found" },
		});
		expect(transport.attached).toBe(1);
		attached.listChanged();
		await attached.close();
		expect(transport.attached).toBe(0);
		for (const params of [
			{ serverId, method: "tools/call", params: { name: "fetch" } },
			{ serverId: "nobody", method: "tools/list" },
			null,
		]) {
			expect(await transport.incoming(params)).toEqual({
				error: { code: -32602, message: "unknown server" },
			});
		}
		expect(calls).toEqual([]);
	});
});
