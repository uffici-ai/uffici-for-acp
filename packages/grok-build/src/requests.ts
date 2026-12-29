/**
 * A permission request: every process runs always-approve inside its sandbox, so the
 * program asks for nothing. A request that still arrives is classified and declined once
 * with a one-time refusal, never an option that persists an allowance.
 */

import type {
	ClassifiedPermission,
	PermissionContext,
	PermissionRequest,
	UnexpectedRequestAnswer,
} from "@uffici-for-acp/core";

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The request, by its tool call's kind. */
export function classifyPermissionRequest(
	request: PermissionRequest,
	_context?: PermissionContext,
): ClassifiedPermission {
	const call = isObject(request.toolCall) ? request.toolCall : {};
	if (call.kind === "read" || call.kind === "search") return { kind: "read_outside" };
	if (call.kind === "edit" || call.kind === "delete" || call.kind === "move") {
		return { kind: "edit_outside" };
	}
	if (call.kind === "fetch") return { kind: "web" };
	return { kind: "other" };
}

/** Declines once with the first one-time refusal offered, else ends the turn. */
export function answerUnexpectedRequest(request: PermissionRequest): UnexpectedRequestAnswer {
	const reject = request.options.find((option) => option.kind === "reject_once");
	return reject === undefined
		? { endTurn: true }
		: { endTurn: false, declineOptionId: reject.optionId };
}
