/**
 * The `acp` seam (#3260): Uffici's tool server carried over the ACP connection the
 * plugin and the adapter already share. Each session's server is declared as
 * `{type: "acp", name, serverId}`; the adapter sends every MCP message for it back as
 * an `mcp/message` request naming that `serverId`, and the answer goes back on the
 * same request. The plugin opens no socket, no port, no extra process and writes no
 * file (requirement 2).
 *
 * The shapes are the ones the contract probe recorded on the pinned adapter (#3290,
 * rows `tool-seam` and `tool-call`): `server/discover` must carry each of its six
 * fields or the adapter refuses the handshake; a result travels as `{result}`, an MCP
 * error as `{error}`. A call is routed by `serverId` alone — a server holds one
 * conversation and nothing a message carries can name another (requirement 8).
 */

import { randomUUID } from "node:crypto";
import { INSTRUCTIONS } from "../call-instructions.ts";
import type { AcpValue } from "../harness-package.ts";
import { refusalAnswer } from "./plugin-tools.ts";
import type { ServedTools, ToolEndpoint, ToolTransport } from "./transport.ts";

/** The MCP protocol version the pinned adapter speaks on this seam. */
export const ACP_MCP_VERSION = "2026-07-28";

/** JSON-RPC's code for a method nobody answers. */
const METHOD_NOT_FOUND = -32601;
/** JSON-RPC's code for malformed params. */
const INVALID_PARAMS = -32602;

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mcpError(code: number, message: string): AcpValue {
	return { error: { code, message } };
}

export class AcpTransport implements ToolTransport {
	readonly seam = "acp" as const;
	/** The attached servers by the id their entry named; a closed one is gone. */
	private readonly servers = new Map<string, ToolEndpoint>();

	constructor(private readonly serverVersion: string) {}

	async serve(endpoint: ToolEndpoint): Promise<ServedTools> {
		const serverId = randomUUID();
		this.servers.set(serverId, endpoint);
		return {
			entry: { type: "acp", name: endpoint.name, serverId },
			// The pinned adapter never re-reads an open session's list: the core closes
			// and reopens the session instead (requirement 3), so there is nothing to send.
			listChanged: () => undefined,
			close: async () => {
				this.servers.delete(serverId);
			},
		};
	}

	/** How many servers are attached now. */
	get attached(): number {
		return this.servers.size;
	}

	/** Whether this transport answers `method` when the adapter sends it. */
	handles(method: string): boolean {
		return method === "mcp/message";
	}

	/** One `mcp/message`: the MCP request inside it answered by its server. */
	async incoming(params: unknown): Promise<AcpValue> {
		const record = isObject(params) ? params : {};
		const serverId = typeof record.serverId === "string" ? record.serverId : "";
		const endpoint = this.servers.get(serverId);
		if (endpoint === undefined) return mcpError(INVALID_PARAMS, "unknown server");
		const inner = isObject(record.params) ? record.params : {};
		switch (record.method) {
			case "server/discover":
				return {
					result: {
						supportedVersions: [ACP_MCP_VERSION],
						capabilities: { tools: { listChanged: true } },
						serverInfo: { name: endpoint.name, version: this.serverVersion },
						resultType: "complete",
						ttlMs: 0,
						cacheScope: "private",
					},
				};
			case "tools/list":
				return {
					result: {
						tools: endpoint.tools().map((tool) => ({
							name: tool.name,
							description: tool.description,
							inputSchema: tool.inputSchema as AcpValue,
						})),
						resultType: "complete",
					},
				};
			case "tools/call": {
				if (typeof inner.name !== "string") return mcpError(INVALID_PARAMS, "no tool name");
				// A failure on the way to the platform is the copied sentence, never its text.
				const answer = await endpoint
					.call(inner.name, inner.arguments ?? {})
					.catch(() => refusalAnswer(INSTRUCTIONS.upstream_failed, "upstream_failed"));
				return {
					result: {
						content: [{ type: "text", text: answer.text }],
						isError: answer.isError,
						resultType: "complete",
					},
				};
			}
			default:
				return mcpError(METHOD_NOT_FOUND, "Method not found");
		}
	}
}
