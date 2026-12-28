/**
 * A permission request: the program asks only for what its confinement does not allow
 * (a file tool outside the working folder). It is classified and declined once with
 * `reject` — never an option that persists an allowance.
 */

import type {
	ClassifiedPermission,
	PermissionContext,
	PermissionRequest,
	UnexpectedRequestAnswer,
} from "@uffici-for-acp/core";

/** The one option this package declines with: the adapter's `reject_once`. */
export const DECLINE_OPTION_ID = "reject";

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The request, by its tool call's kind. A command is never asked for (every command
 * runs in the sandbox, with no way out), so a request to run one is `other`.
 */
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

/** Declines once with `reject` when offered as a one-time refusal, else ends the turn. */
export function answerUnexpectedRequest(request: PermissionRequest): UnexpectedRequestAnswer {
	const reject = request.options.find(
		(option) => option.optionId === DECLINE_OPTION_ID && option.kind === "reject_once",
	);
	return reject === undefined
		? { endTurn: true }
		: { endTurn: false, declineOptionId: reject.optionId };
}
