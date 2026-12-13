/**
 * What a turn's failure was (#3388 requirement 1): from codes and the thread status
 * that arrive, never a word of the turn's text. Fails CLOSED: a turn that returned
 * with no thread status is a failure.
 */

import type { FailureKind, TurnOutcome } from "@uffici-for-acp/core";

/** JSON-RPC codes the pinned adapter answers a failed prompt with (#3290 `failures`). */
export const FAILURE_SHAPES = {
	authRequiredCode: -32000,
	internalErrorCode: -32603,
	usageLimitInfo: "usageLimitExceeded",
	/** The thread status a failed turn ends on, and an answered one. */
	failedStatus: "systemError",
	answeredStatus: "idle",
	/** A retry update's status that makes a failed turn a quota failure. */
	rateLimitedStatus: 429,
} as const;

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function codexMeta(update: unknown): Record<string, unknown> | undefined {
	if (!isObject(update)) return undefined;
	const meta = update._meta;
	if (!isObject(meta)) return undefined;
	return isObject(meta.codex) ? meta.codex : undefined;
}

/** The last thread status type among a prompt's info updates; `undefined` with none. */
export function lastThreadStatus(infoUpdates: readonly unknown[]): string | undefined {
	let last: string | undefined;
	for (const update of infoUpdates) {
		const status = codexMeta(update)?.threadStatus;
		if (isObject(status) && typeof status.type === "string") last = status.type;
	}
	return last;
}

/** Whether a retry update said the stream was cut by a 429. */
function rateLimited(infoUpdates: readonly unknown[]): boolean {
	return infoUpdates.some((update) => {
		const error = codexMeta(update)?.error;
		if (!isObject(error) || !isObject(error.codexErrorInfo)) return false;
		const cut = error.codexErrorInfo.responseStreamDisconnected;
		return isObject(cut) && cut.httpStatusCode === FAILURE_SHAPES.rateLimitedStatus;
	});
}

/** A failure kind, or `null` only for the model's own answer. */
export function classifyFailure(turn: TurnOutcome): FailureKind | null {
	if ("error" in turn) {
		const error = isObject(turn.error) ? turn.error : {};
		if (error.code === FAILURE_SHAPES.authRequiredCode) return "not_signed_in";
		const data = isObject(error.data) ? error.data : {};
		if (
			error.code === FAILURE_SHAPES.internalErrorCode &&
			data.codexErrorInfo === FAILURE_SHAPES.usageLimitInfo
		) {
			return "quota";
		}
		return "other";
	}
	const status = lastThreadStatus(turn.infoUpdates);
	if (status === FAILURE_SHAPES.answeredStatus) return null;
	if (status === FAILURE_SHAPES.failedStatus && rateLimited(turn.infoUpdates)) return "quota";
	return "model_error";
}

/**
 * Whether an info update is the adapter's retry of a cut stream (#3388): it then resends
 * the message in progress under the same `messageId`, and the core replaces its chunks.
 * Read from the code alone, as the failure is.
 */
export function restartsMessage(update: unknown): boolean {
	const error = codexMeta(update)?.error;
	if (!isObject(error) || !isObject(error.codexErrorInfo)) return false;
	return isObject(error.codexErrorInfo.responseStreamDisconnected);
}
