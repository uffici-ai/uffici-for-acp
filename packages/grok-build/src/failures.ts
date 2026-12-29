/**
 * What a turn's failure was: from the codes and the HTTP status the program answers a
 * failed prompt with, never a word of the turn's text. Fails CLOSED: a prompt that
 * returned with any stop reason but the end of the model's turn is a failure.
 */

import type { FailureKind, TurnOutcome } from "@uffici-for-acp/core";

/** The shapes the pinned program answers a failed prompt with. */
export const FAILURE_SHAPES = {
	authRequiredCode: -32000,
	internalErrorCode: -32603,
	/** A rate limit or a team out of credits: both mean the key's team cannot spend now. */
	rateLimitedCode: -32003,
	/** `error.data.http_status` of an internal error the API refused the key with. */
	signInStatuses: [401, 403],
	answeredStopReason: "end_turn",
	/**
	 * The start of `error.data` when the program's HTTP client lost the API's answer: a
	 * stream cut mid-reply or a connection that failed, once its own retries are spent.
	 */
	transportErrorPrefix: "reqwest error",
} as const;

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A failure kind, or `null` only for the model's own answer. */
export function classifyFailure(turn: TurnOutcome): FailureKind | null {
	if ("error" in turn) {
		const error = isObject(turn.error) ? turn.error : {};
		if (error.code === FAILURE_SHAPES.authRequiredCode) return "not_signed_in";
		if (error.code === FAILURE_SHAPES.rateLimitedCode) return "quota";
		const data = isObject(error.data) ? error.data : {};
		if (error.code === FAILURE_SHAPES.internalErrorCode && typeof data.http_status === "number") {
			if ((FAILURE_SHAPES.signInStatuses as readonly number[]).includes(data.http_status)) {
				return "not_signed_in";
			}
			// Any other answer of the API's (a 5xx, an unknown model's 404, a refused request's
			// 400): the model could not answer.
			return "model_error";
		}
		if (
			error.code === FAILURE_SHAPES.internalErrorCode &&
			typeof error.data === "string" &&
			error.data.startsWith(FAILURE_SHAPES.transportErrorPrefix)
		) {
			return "model_error";
		}
		return "other";
	}
	return turn.stopReason === FAILURE_SHAPES.answeredStopReason ? null : "model_error";
}
