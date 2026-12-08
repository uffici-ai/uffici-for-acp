/**
 * Uffici's tool server for one session (#3260): the platform's tools for ONE
 * conversation, as `tools.list` gives them, plus the plugin's fixed set, and every
 * call forwarded to the companion on that conversation's open request.
 *
 * 🔴 The server holds one conversation id, fixed at creation, and no parameter of a
 * call names another (requirement 8). The request a call is made on is the ledger's
 * open request for that conversation — never anything the harness sent
 * (requirement 6) — and with none the call is answered here and nothing is sent
 * (requirement 7). Names, descriptions and schemas are the platform's, unchanged
 * (requirement 5); a result is the platform's, never clipped again (requirements 9,
 * 11). Arguments and results are never logged: names, counts and ids only.
 */

import { createHash } from "node:crypto";
import { INSTRUCTIONS } from "../call-instructions.ts";
import type { LogShipper } from "../log/shipper.ts";
import type { CallAnswer, CallOptions } from "../wire/client.ts";
import {
	callAnswer,
	PLUGIN_TOOL_NAMES,
	PLUGIN_TOOLS,
	type PluginToolContext,
	pluginToolHandler,
	refusalAnswer,
} from "./plugin-tools.ts";
import { UFFICI_TOOL_SERVER_NAME } from "./server-name.ts";
import type { PresentedTool, ToolAnswer, ToolEndpoint } from "./transport.ts";

/** The server's name, the same for every session (requirement 13). */
export { UFFICI_TOOL_SERVER_NAME };

/** How long the list read may take before the list in hand is kept. */
export const LIST_DEADLINE_MS = 15_000;
/** How long one platform tool call may take. */
export const CALL_DEADLINE_MS = 120_000;

/** The platform's sentence for a built-in turned off for the agent — a verbatim copy. */
export const TOOL_DENIED_INSTRUCTION = "Turned off for this agent; ask an admin to allow it.";

/** The platform's `tool_denied` result, for a tool the harness package withholds. */
export function toolDeniedResult(tool: string): Record<string, unknown> {
	return { ok: false, status: 403, error: "tool_denied", tool, message: TOOL_DENIED_INSTRUCTION };
}

/** What the server needs of the wire: a call through the companion, and its features. */
export interface ToolWire {
	readonly features: ReadonlySet<string>;
	call(
		op: string,
		params?: Readonly<Record<string, unknown>>,
		options?: CallOptions,
	): Promise<CallAnswer>;
}

/** What the server needs of the ledger: the conversation's open request. */
export interface OpenRequests {
	openRequestFor(conversationId: string): string | undefined;
}

export interface ToolServerOptions {
	/** The platform tools the harness package withholds, read at every list fetch. */
	readonly withheld?: () => readonly string[];
	readonly log?: Pick<LogShipper, "info" | "warn">;
}

const NAME_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** One tool of a `tools.list` result, as the platform wrote it; `undefined` if unreadable. */
function platformTool(item: unknown): PresentedTool | undefined {
	if (!isPlainObject(item)) return undefined;
	const { name, description, parameters } = item;
	if (typeof name !== "string" || !NAME_PATTERN.test(name)) return undefined;
	if (typeof description !== "string" || !isPlainObject(parameters)) return undefined;
	return { name, description, inputSchema: parameters };
}

function listHash(tools: readonly PresentedTool[]): string {
	return createHash("sha256")
		.update(JSON.stringify(tools.map((tool) => [tool.name, tool.description, tool.inputSchema])))
		.digest("hex");
}

export class ToolServer implements ToolEndpoint {
	readonly name = UFFICI_TOOL_SERVER_NAME;
	private platform: readonly PresentedTool[] = [];
	private platformNames: ReadonlySet<string> = new Set();
	private withheldNames: ReadonlySet<string> = new Set();
	private hash = listHash(PLUGIN_TOOLS);
	/** Platform tools left out because their name is a fixed tool's, at the last fetch. */
	collisions = 0;

	constructor(
		readonly conversationId: string,
		private readonly wire: ToolWire,
		private readonly ledger: OpenRequests,
		private readonly options: ToolServerOptions = {},
	) {}

	/** The hash of the list the harness is shown: names, descriptions and schemas. */
	get listHash(): string {
		return this.hash;
	}

	/**
	 * Reads the platform's list for this conversation and what the package withholds;
	 * answers whether the list the harness is shown changed. A failed read keeps the
	 * list in hand.
	 */
	async refresh(): Promise<boolean> {
		let withheld: ReadonlySet<string>;
		try {
			withheld = new Set(this.options.withheld?.() ?? []);
		} catch {
			this.options.log?.warn("tools.withheld_unreadable", { event: "tools.withheld_unreadable" });
			return false;
		}
		const answer = await this.wire.call(
			"tools.list",
			{ conversationId: this.conversationId },
			{ deadlineMs: LIST_DEADLINE_MS },
		);
		if (!answer.ok || !Array.isArray(answer.payload.tools)) {
			this.options.log?.warn("tools.list_failed", {
				event: "tools.list_failed",
				errorClass: answer.ok ? "malformed_payload" : answer.error.class,
			});
			return false;
		}
		const presented: PresentedTool[] = [];
		const names = new Set<string>();
		let collisions = 0;
		for (const item of answer.payload.tools) {
			const tool = platformTool(item);
			if (tool === undefined || names.has(tool.name) || withheld.has(tool.name)) continue;
			if (PLUGIN_TOOL_NAMES.has(tool.name)) {
				collisions += 1;
				continue;
			}
			names.add(tool.name);
			presented.push(tool);
		}
		if (collisions > 0) {
			this.options.log?.warn("tools.collision", { event: "tools.collision", count: collisions });
		}
		this.collisions = collisions;
		this.platform = presented;
		this.platformNames = names;
		this.withheldNames = withheld;
		const hash = listHash([...PLUGIN_TOOLS, ...presented]);
		const changed = hash !== this.hash;
		this.hash = hash;
		return changed;
	}

	tools(): readonly PresentedTool[] {
		return [...PLUGIN_TOOLS, ...this.platform];
	}

	async call(name: string, args: unknown): Promise<ToolAnswer> {
		const handler = pluginToolHandler(name);
		if (handler === undefined) {
			if (this.withheldNames.has(name)) {
				return {
					text: JSON.stringify({ callUrn: null, result: toolDeniedResult(name) }),
					isError: true,
				};
			}
			// Requirement 12: a tool in neither list is refused here.
			if (!this.platformNames.has(name))
				return refusalAnswer(INSTRUCTIONS.unknown_op, "unknown_op");
		}
		const callArguments = args === undefined || args === null ? {} : args;
		if (!isPlainObject(callArguments)) {
			return refusalAnswer(INSTRUCTIONS.malformed_payload, "malformed_payload");
		}
		const requestId = this.ledger.openRequestFor(this.conversationId);
		if (requestId === undefined) {
			this.options.log?.info("tools.call_unbound", { event: "tools.call_unbound", tool: name });
			return refusalAnswer(INSTRUCTIONS.not_permitted, "not_permitted");
		}
		const context = this.context(requestId);
		if (handler !== undefined) return handler(callArguments, context);
		return callAnswer(
			await context.call("tools.call", { name, arguments: callArguments }, CALL_DEADLINE_MS),
		);
	}

	private context(requestId: string): PluginToolContext {
		return {
			conversationId: this.conversationId,
			requestId,
			features: this.wire.features,
			// The request is the ledger's: one the payload names is replaced.
			call: (op, payload, deadlineMs) =>
				this.wire.call(op, { ...payload, requestId }, { requestId, deadlineMs }),
		};
	}
}

/** One session's tool server, bound to one conversation for its whole life. */
export function createToolServer(
	conversationId: string,
	wire: ToolWire,
	ledger: OpenRequests,
	options: ToolServerOptions = {},
): ToolServer {
	return new ToolServer(conversationId, wire, ledger, options);
}
