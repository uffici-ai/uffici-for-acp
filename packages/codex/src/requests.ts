/**
 * A permission request under `approvals: never` (#3388 requirements 3 and 4): a
 * control failed. It is classified, declined once with `cancel` (never a persisting
 * option), and recorded as drift `permission_request`.
 */

import type {
	ClassifiedPermission,
	PermissionContext,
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

/**
 * The request's fields that are stable across two identical asks, other than
 * `rawInput.command`, in the order the contract probe's `permissionCommand` record
 * lists them — each a path into the tool call. The record marks `kind`, `title` and
 * `rawInput` (command) stable and `cwd` per conversation; `kind` and `title` are never
 * in an action (the title strips the program that runs), so on the pinned versions
 * none is left and the action is the command's text alone.
 */
export const EXTRA_STABLE_ACTION_FIELDS: readonly (readonly string[])[] = [];

/** A title the adapter gives a non-http network request: read only to EXCLUDE one. */
export const NETWORK_ACCESS_TITLE = /^\S+ network access to /;

/** The prefix of a host rule's option ids: a request offering one is never a command. */
export const NETWORK_POLICY_OPTION_PREFIX = "apply_network_policy_amendment";

/** The one option a command runs with, once. */
export const ONCE_OPTION_ID = "allow_once";

function at(value: unknown, path: readonly string[]): unknown {
	let current = value;
	for (const key of path) {
		if (!isObject(current)) return undefined;
		current = current[key];
	}
	return current;
}

/**
 * The action an approval is opened for and claimed with (#3418 requirement 2): ONE
 * function, built from the request's stable fields only — `rawInput.command` exactly
 * as received, then each other stable field as `<field>: <value>`. Never the title,
 * the tool call's id, status or kind, the options or `_meta`. `undefined` when the
 * request carries no command text.
 */
export function actionOf(request: PermissionRequest): string | undefined {
	const command = at(request.toolCall, ["rawInput", "command"]);
	if (typeof command !== "string") return undefined;
	if (EXTRA_STABLE_ACTION_FIELDS.length === 0) return command;
	const lines = [`command: ${command}`];
	for (const path of EXTRA_STABLE_ACTION_FIELDS) {
		const value = at(request.toolCall, path);
		if (value === undefined) continue;
		lines.push(`${path.join(".")}: ${typeof value === "string" ? value : JSON.stringify(value)}`);
	}
	return lines.join("\n");
}

function offers(request: PermissionRequest, optionId: string, kind: string): boolean {
	return request.options.some((option) => option.optionId === optionId && option.kind === kind);
}

/**
 * The adapter's request, by its tool call's kind; never `uffici_tool`. A request is a
 * `command` — the only kind a person can allow — only when every check holds; anything
 * else that asks to run something is `other`.
 */
export function classifyPermissionRequest(
	request: PermissionRequest,
	context?: PermissionContext,
): ClassifiedPermission {
	const call = isObject(request.toolCall) ? request.toolCall : {};
	const input = isObject(call.rawInput) ? call.rawInput : {};
	if (call.kind === "execute") {
		const action = actionOf(request);
		const command =
			(typeof call.title !== "string" || !NETWORK_ACCESS_TITLE.test(call.title)) &&
			action !== undefined &&
			action !== "" &&
			!Object.hasOwn(input, "url") &&
			!Object.hasOwn(input, "additionalPermissions") &&
			context !== undefined &&
			input.cwd === context.folder &&
			offers(request, ONCE_OPTION_ID, "allow_once") &&
			offers(request, "cancel", "reject_once") &&
			!request.options.some((option) => option.optionId.startsWith(NETWORK_POLICY_OPTION_PREFIX));
		return command ? { kind: "command", action, onceOptionId: ONCE_OPTION_ID } : { kind: "other" };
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
