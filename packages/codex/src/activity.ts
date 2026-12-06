/**
 * What a turn did (#3388 requirement 9): one tool call's closed kind and outcome,
 * never its text, a path, a title or output. A call of Uffici's own tool server is
 * the platform's to record, so it answers `null`.
 */

import type { ActivityKind, ActivityOutcome } from "@uffici-for-acp/core";
import { UFFICI_TOOL_SERVER_NAME } from "@uffici-for-acp/core/tool-server-name";

/** ACP tool kind → activity kind; anything else is `other`. */
export const ACTIVITY_KINDS: Readonly<Record<string, ActivityKind>> = {
	execute: "command",
	fetch: "web",
	read: "read",
	edit: "edit",
	delete: "edit",
	move: "edit",
	search: "search",
};

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether a call's first report marks it as a call of Uffici's own tool server. */
function ufficiCall(update: Record<string, unknown>): boolean {
	const meta = isObject(update._meta) ? update._meta : {};
	if (meta.is_mcp_tool_call !== true) return false;
	const input = isObject(update.rawInput) ? update.rawInput : {};
	return input.server === UFFICI_TOOL_SERVER_NAME;
}

/** A reader per session: it keeps the ids of Uffici's calls, whose later updates carry no mark. */
export function createActivityReader() {
	const ufficiCalls = new Set<string>();
	return (
		update: unknown,
	): { readonly kind: ActivityKind; readonly outcome: ActivityOutcome | null } | null => {
		if (!isObject(update)) return null;
		const id = typeof update.toolCallId === "string" ? update.toolCallId : undefined;
		if (id !== undefined && ufficiCalls.has(id)) return null;
		if (ufficiCall(update)) {
			if (id !== undefined) ufficiCalls.add(id);
			return null;
		}
		if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
			return null;
		}
		const kind =
			typeof update.kind === "string" ? (ACTIVITY_KINDS[update.kind] ?? "other") : "other";
		const outcome =
			update.status === "completed" ? "ok" : update.status === "failed" ? "failed" : null;
		return { kind, outcome };
	};
}
