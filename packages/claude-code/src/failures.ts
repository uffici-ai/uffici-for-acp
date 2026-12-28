/**
 * What a turn's failure was: from the codes and the kind the adapter answers a failed
 * prompt with, never a word of the turn's text. Fails CLOSED: a prompt that returned
 * with any stop reason but the end of the model's turn is a failure.
 */

import type { FailureKind, TurnOutcome } from "@uffici-for-acp/core";

/** The shapes the pinned adapter answers a failed prompt with. */
export const FAILURE_SHAPES = {
	authRequiredCode: -32000,
	internalErrorCode: -32603,
	/** A used-up quota the adapter names apart: a `rate_limit` its rate-limit event rejected. */
	quotaExceededCode: -32003,
	/** `error.data.errorKind`, by the failure kind it means. */
	errorKinds: {
		rate_limit: "quota",
		// The account's credit or its hold: the adapter's own "quota exhausted" lane.
		billing_error: "quota",
		account_on_hold: "quota",
		server_error: "model_error",
		model_not_found: "model_error",
		overloaded: "model_error",
	} as Readonly<Record<string, FailureKind>>,
	/** The stop reason of a turn the model answered. */
	answeredStopReason: "end_turn",
} as const;

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A failure kind, or `null` only for the model's own answer. */
export function classifyFailure(turn: TurnOutcome): FailureKind | null {
	if ("error" in turn) {
		const error = isObject(turn.error) ? turn.error : {};
		if (error.code === FAILURE_SHAPES.authRequiredCode) return "not_signed_in";
		if (error.code === FAILURE_SHAPES.quotaExceededCode) return "quota";
		const data = isObject(error.data) ? error.data : {};
		if (error.code === FAILURE_SHAPES.internalErrorCode && typeof data.errorKind === "string") {
			return FAILURE_SHAPES.errorKinds[data.errorKind] ?? "other";
		}
		return "other";
	}
	return turn.stopReason === FAILURE_SHAPES.answeredStopReason ? null : "model_error";
}
