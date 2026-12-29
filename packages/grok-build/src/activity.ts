/**
 * The ONE classifier of the program's own tool calls: by the ACP kind the program gives
 * a call, remembered per call so its later updates read the same. Uffici's tools reach
 * the program as deferred tools, found with `search_tool` and called with `use_tool`, so
 * a search and a call naming Uffici's server are never the program's activity.
 */

import type { ActivityKind, ActivityOutcome } from "@uffici-for-acp/core";
import { UFFICI_TOOL_SERVER_NAME } from "@uffici-for-acp/core/tool-server-name";

export const ACTIVITY_KINDS: Readonly<Record<string, ActivityKind>> = {
	execute: "command",
	fetch: "web",
	read: "read",
	edit: "edit",
	delete: "edit",
	move: "edit",
	search: "search",
};

/** The prefix the program names a tool of Uffici's server with. */
export const UFFICI_TOOL_PREFIX = `${UFFICI_TOOL_SERVER_NAME}__`;
/** The program's two tools that reach deferred tools, Uffici's among them. */
export const DEFERRED_TOOL_CALLERS = ["search_tool", "use_tool"] as const;

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The program's own description of the call's tool, on its `_meta`. */
function toolMeta(update: Record<string, unknown>): Record<string, unknown> {
	const meta = isObject(update._meta) ? update._meta : {};
	return isObject(meta["x.ai/tool"]) ? meta["x.ai/tool"] : {};
}

function toolName(update: Record<string, unknown>): string | undefined {
	const tool = toolMeta(update);
	return typeof tool.name === "string" ? tool.name : undefined;
}

/** The call's ACP kind: the update's own, else the one the program's `_meta` names (its first report carries only that). */
function kindOf(update: Record<string, unknown>): string | undefined {
	if (typeof update.kind === "string") return update.kind;
	const tool = toolMeta(update);
	return typeof tool.kind === "string" ? tool.kind : undefined;
}

/** A finished command that exited non-zero: the program reports it `completed`. */
function exitedNonZero(update: Record<string, unknown>): boolean {
	const output = isObject(update.rawOutput) ? update.rawOutput : {};
	return typeof output.exit_code === "number" && output.exit_code !== 0;
}

/** Whether a call reaches Uffici's tools: a search, or a call of one of its tools. */
function ufficiCall(update: Record<string, unknown>): boolean {
	const name = toolName(update);
	if (name === undefined || !(DEFERRED_TOOL_CALLERS as readonly string[]).includes(name)) {
		return false;
	}
	if (name === "search_tool") return true;
	const input = isObject(update.rawInput) ? update.rawInput : {};
	return typeof input.tool_name === "string" && input.tool_name.startsWith(UFFICI_TOOL_PREFIX);
}

export function createActivityReader() {
	const kinds = new Map<string, ActivityKind>();
	const ufficiCalls = new Set<string>();
	return (
		update: unknown,
	): { readonly kind: ActivityKind; readonly outcome: ActivityOutcome | null } | null => {
		if (!isObject(update)) return null;
		if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
			return null;
		}
		const id = typeof update.toolCallId === "string" ? update.toolCallId : undefined;
		if (id !== undefined && ufficiCalls.has(id)) {
			if (update.status === "completed" || update.status === "failed") ufficiCalls.delete(id);
			return null;
		}
		if (ufficiCall(update)) {
			if (id !== undefined) ufficiCalls.add(id);
			return null;
		}
		const named = kindOf(update);
		let kind: ActivityKind | undefined =
			named === undefined ? undefined : (ACTIVITY_KINDS[named] ?? "other");
		if (kind !== undefined && id !== undefined) kinds.set(id, kind);
		kind ??= (id === undefined ? undefined : kinds.get(id)) ?? "other";
		const outcome =
			update.status === "failed" || (update.status === "completed" && exitedNonZero(update))
				? "failed"
				: update.status === "completed"
					? "ok"
					: null;
		if (outcome !== null && id !== undefined) kinds.delete(id);
		return { kind, outcome };
	};
}
