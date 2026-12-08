/**
 * The written table of how a turn ends: every stop reason an agent can answer with
 * and every failure the core meets maps to ONE row — a wire outcome, an error class
 * when the outcome is `error`, a sentence, and what the plugin posts.
 *
 * No stop reason falls through to a default: an unknown one is its own row. Every
 * sentence says what a person can do next, names no vendor and no harness, and is at
 * most {@link MAX_SENTENCE_CHARS} characters.
 *
 * This module names no harness and no vendor.
 */

import {
	type FailureKind,
	type NotReadyReason,
	PERMISSION_KINDS,
	type PermissionKind,
} from "./harness-package.ts";
import { OUTDATED_COMPANION_SENTENCE } from "./wire/client.ts";
import type { ErrorClass } from "./wire/ledger.ts";

/** A sentence's bound. */
export const MAX_SENTENCE_CHARS = 300;

/** The ACP v1 stop reasons, as the stable schema of the protocol library's 2.12.0 line holds them. */
export const STOP_REASONS = [
	"end_turn",
	"max_tokens",
	"max_turn_requests",
	"refusal",
	"cancelled",
] as const;
export type StopReason = (typeof STOP_REASONS)[number];

/** The permission kinds a request can be ended for: every kind but Uffici's own tools. */
export type EndedKind = Exclude<PermissionKind, "uffici_tool">;
export const ENDED_KINDS = PERMISSION_KINDS.filter(
	(kind): kind is EndedKind => kind !== "uffici_tool",
);

const COMMAND_SENTENCE =
	"This agent tried to run a command or reach the network in a way it is not allowed to here, so it stopped. Ask it another way.";

/** The sentence a turn ended for a harness request of each kind carries. */
export const ENDED_REQUEST_SENTENCES: Readonly<Record<EndedKind, string>> = {
	command: COMMAND_SENTENCE,
	web: COMMAND_SENTENCE,
	network_host: COMMAND_SENTENCE,
	edit_outside:
		"This agent can only change files inside its own folder for this conversation. Ask it to work there.",
	read_outside:
		"This agent can only read files inside its own folder for this conversation. Attach the file here if it should read it.",
	other:
		"This agent tried something it is not allowed to do here, so it stopped. Ask it another way.",
};

/** What a row posts. */
export type Posted =
	/** The agent's text (`answered`), or nothing when there is none (`empty`). */
	| "text"
	/** The agent's text, then the row's sentence, as one post. */
	| "text_then_sentence"
	/** The row's sentence, after any text the core vetted for a turn it ended itself. */
	| "sentence"
	/** The sentence of the harness request's kind (requirement 9's table). */
	| "kind_sentence"
	/** The question (#3262's). */
	| "question"
	/** Nothing. */
	| "nothing";

export interface OutcomeRow {
	readonly outcome: "answered" | "empty" | "error" | "cancelled";
	readonly errorClass?: ErrorClass;
	readonly sentence?: string;
	readonly posted: Posted;
	/** The not-ready reason this row also reports: an instance fault, not one turn's. */
	readonly instanceFault?: NotReadyReason;
}

const error = (
	errorClass: ErrorClass,
	sentence: string,
	instanceFault?: NotReadyReason,
): OutcomeRow => ({
	outcome: "error",
	errorClass,
	sentence,
	posted: "sentence",
	...(instanceFault === undefined ? {} : { instanceFault }),
});

/** THE table. Its keys are the row ids the `request_closed` log line names. */
export const OUTCOMES = {
	end_turn_text: { outcome: "answered", posted: "text" },
	end_turn_empty: { outcome: "empty", posted: "nothing" },
	max_tokens: {
		outcome: "answered",
		posted: "text_then_sentence",
		sentence:
			"This answer was cut short because it reached the length this agent may write at once. Ask it to continue.",
	},
	max_turn_requests: {
		outcome: "answered",
		posted: "text_then_sentence",
		sentence:
			"This agent stopped because it reached the number of steps it may take for one answer. Ask it to continue.",
	},
	refusal: error("model_error", "This agent's model declined to answer this. Ask another way."),
	cancelled: { outcome: "cancelled", posted: "nothing" },
	unknown_stop: error(
		"harness_error",
		"This agent stopped for a reason it did not explain. Try again, and tell an admin if it keeps happening.",
	),
	harness_request_ended: { outcome: "answered", posted: "kind_sentence" },
	question_sent: { outcome: "answered", posted: "question" },
	agent_not_started: error(
		"harness_error",
		"This agent could not start on its machine. Ask an admin to run `uffici doctor` there.",
	),
	agent_exited: error(
		"harness_error",
		"This agent's program stopped while it was answering. Ask again: it starts again by itself.",
	),
	not_signed_in: error(
		"harness_error",
		"This agent is not signed in on its machine. Sign in on the machine that runs this agent.",
		"sign_in_required",
	),
	sign_in_expired: error(
		"harness_error",
		"This agent's sign-in has expired. Sign in again on the machine that runs this agent.",
		"sign_in_required",
	),
	quota: error(
		"model_error",
		"This agent's account has reached its usage or rate limit. Try again later, or ask an admin to check the account's plan.",
	),
	model_error: error("model_error", "This agent's model did not answer. Try again in a moment."),
	harness_failure: error(
		"harness_error",
		"This agent ran into a problem while answering. Try again, and tell an admin if it keeps happening.",
	),
	deadline: error(
		"timeout",
		"This agent ran out of time for this answer. Ask again, or ask for something smaller.",
	),
	schema_refusal: error(
		"internal",
		"This agent's answer could not be delivered. Try again, and tell an admin if it keeps happening.",
	),
	mode_not_confirmed: error(
		"harness_error",
		"This agent is not running with the settings Uffici set for it, so it did not answer. Ask an admin to run `uffici doctor` on its machine.",
		"mode_refused",
	),
	drift: error(
		"harness_error",
		"This agent's setup on its machine changed in a way it could not repair, so it did not answer. Ask an admin to run `uffici doctor` on its machine.",
		"drift",
	),
	machine_policy: error(
		"harness_error",
		"A policy on this agent's machine overrides its settings, so it did not answer. Ask an admin to check the machine.",
		"machine_policy",
	),
	companion_outdated: error("internal", OUTDATED_COMPANION_SENTENCE),
	settings_restart: { outcome: "cancelled", posted: "nothing" },
	approvals_unavailable: { outcome: "answered", posted: "kind_sentence" },
	too_many_sessions: error(
		"harness_error",
		"This agent is answering in too many conversations at once. Ask again in a moment.",
	),
	disk_full: error(
		"internal",
		"This agent's machine has no space left to keep this conversation. Ask an admin to free space on it.",
	),
	confinement_unavailable: error(
		"harness_error",
		"This agent's confinement does not work on its machine, so it did not answer. Ask an admin to run `uffici doctor` there.",
		"confinement_unavailable",
	),
	folder_unavailable: error(
		"internal",
		"This agent could not open its folder for this conversation. Try again in a moment.",
	),
} as const satisfies Readonly<Record<string, OutcomeRow>>;

export type RowId = keyof typeof OUTCOMES;

/** The row of each stop reason, with and without text: every reason has one. */
const STOP_REASON_ROWS: Readonly<Record<StopReason, { text: RowId; empty: RowId }>> = {
	end_turn: { text: "end_turn_text", empty: "end_turn_empty" },
	max_tokens: { text: "max_tokens", empty: "max_tokens" },
	max_turn_requests: { text: "max_turn_requests", empty: "max_turn_requests" },
	refusal: { text: "refusal", empty: "refusal" },
	cancelled: { text: "cancelled", empty: "cancelled" },
};

/** The row of each failure kind the package can answer. */
export const FAILURE_ROWS: Readonly<Record<FailureKind, RowId>> = {
	not_signed_in: "not_signed_in",
	sign_in_expired: "sign_in_expired",
	quota: "quota",
	model_error: "model_error",
	other: "harness_failure",
};

/** The row the core ends a request with while the instance stands not ready for `reason`. */
export const STANDING_ROWS: Readonly<Record<NotReadyReason, RowId>> = {
	sign_in_required: "not_signed_in",
	machine_policy: "machine_policy",
	mode_refused: "mode_not_confirmed",
	confinement_unavailable: "confinement_unavailable",
	drift: "drift",
};

export interface StopFacts {
	readonly stopReason: string;
	readonly hasText: boolean;
	/** Whether the wire cancelled this turn: only then is `cancelled` the cancelled row. */
	readonly cancelledByWire?: boolean;
}

/** The row a returned prompt maps to; an unknown reason is its own row, never a default. */
export function outcomeFor(stop: StopFacts): RowId {
	if (!Object.hasOwn(STOP_REASON_ROWS, stop.stopReason)) return "unknown_stop";
	const reason = stop.stopReason as StopReason;
	if (reason === "cancelled" && stop.cancelledByWire !== true) return "unknown_stop";
	const rows = STOP_REASON_ROWS[reason];
	return stop.hasText ? rows.text : rows.empty;
}

/** The sentence a row posts, if any; `kind` for the rows that post the request kind's. */
export function sentenceOf(row: RowId, kind?: EndedKind): string | undefined {
	const entry: OutcomeRow = OUTCOMES[row];
	if (entry.posted === "kind_sentence") return ENDED_REQUEST_SENTENCES[kind ?? "other"];
	return entry.sentence;
}
