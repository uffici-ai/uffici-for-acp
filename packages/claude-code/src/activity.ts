/**
 * The ONE classifier of the program's own tool calls: by the ACP kind the adapter
 * gives a call, remembered per call so its later updates (which carry no kind) read
 * the same. A call to Uffici's own tools is never the program's activity.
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
export const UFFICI_TOOL_PREFIX = `mcp__${UFFICI_TOOL_SERVER_NAME}__`;

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toolName(update: Record<string, unknown>): string | undefined {
	const meta = isObject(update._meta) ? update._meta : {};
	const claude = isObject(meta.claudeCode) ? meta.claudeCode : {};
	if (typeof claude.toolName === "string") return claude.toolName;
	return typeof update.name === "string" ? update.name : undefined;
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
		if (id !== undefined && ufficiCalls.has(id)) return null;
		if (toolName(update)?.startsWith(UFFICI_TOOL_PREFIX) === true) {
			if (id !== undefined) ufficiCalls.add(id);
			return null;
		}
		let kind: ActivityKind | undefined =
			typeof update.kind === "string" ? (ACTIVITY_KINDS[update.kind] ?? "other") : undefined;
		if (kind !== undefined && id !== undefined) kinds.set(id, kind);
		kind ??= (id === undefined ? undefined : kinds.get(id)) ?? "other";
		const outcome =
			update.status === "completed" ? "ok" : update.status === "failed" ? "failed" : null;
		if (outcome !== null && id !== undefined) kinds.delete(id);
		return { kind, outcome };
	};
}
