/**
 * A permission request under `approvals: never` (#3388 requirements 3 and 4): a
 * control failed. It is classified, declined once with `cancel` (never a persisting
 * option), and recorded as drift `permission_request`.
 */

import type {
	ClassifiedPermission,
	PermissionRequest,
	UnexpectedRequestAnswer,
} from "@uffici-for-acp/core";

/** The one option this package declines with: the pinned adapter's `reject_once` (#3290 `permission-options`). */
export const DECLINE_OPTION_IDS = ["cancel"] as const;

/** Options that would persist an allowance: never sent. The indexed one is matched by prefix. */
export const PERSISTING_OPTION_IDS = [
	"accept_execpolicy_amendment",
	"allow_always",
	"approved_for_session",
	"accept_for_session",
	"approved_always",
	"network_policy_amendment",
] as const;

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The adapter's request, by its tool call's kind; never `uffici_tool`, never an option to allow. */
export function classifyPermissionRequest(request: PermissionRequest): ClassifiedPermission {
	const call = isObject(request.toolCall) ? request.toolCall : {};
	const input = isObject(call.rawInput) ? call.rawInput : {};
	if (call.kind === "execute") {
		const action = Array.isArray(input.command)
			? input.command.map(String).join(" ")
			: typeof input.command === "string"
				? input.command
				: undefined;
		const kind = typeof input.host === "string" ? "network_host" : "command";
		return action === undefined ? { kind } : { kind, action };
	}
	if (call.kind === "edit" || call.kind === "delete" || call.kind === "move") {
		return { kind: "edit_outside" };
	}
	return { kind: "other" };
}

/** Declines once with `cancel` when offered, else ends the turn. */
export function answerUnexpectedRequest(request: PermissionRequest): UnexpectedRequestAnswer {
	const cancel = request.options.find((option) =>
		(DECLINE_OPTION_IDS as readonly string[]).includes(option.optionId),
	);
	return cancel === undefined
		? { endTurn: true }
		: { endTurn: false, declineOptionId: cancel.optionId };
}
