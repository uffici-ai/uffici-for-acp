/**
 * What kinds of tool the harness used in a turn: kinds and counts, nothing else.
 *
 * 🔴 This module reads no field of an update and imports no protocol type. It holds
 * the closed kinds and outcomes the package answered, and integers. A command's
 * text, a path, an argument, an output or a vendor's tool name never reaches it, so
 * none can reach a post's activity list, a log line or a counter from here.
 */

import {
	ACTIVITY_KINDS,
	ACTIVITY_OUTCOMES,
	type ActivityKind,
	type ActivityOutcome,
} from "./harness-package.ts";

/** The most entries a post's activity list carries: one per kind. */
export const MAX_ACTIVITY_ENTRIES = ACTIVITY_KINDS.length;
/** A summary's bound (the wire's). */
export const MAX_SUMMARY_CHARS = 280;

export type ActivityCounts = Readonly<
	Partial<Record<ActivityKind, Readonly<Partial<Record<ActivityOutcome, number>>>>>
>;

const times = (count: number) => (count === 1 ? "1 time" : `${count} times`);

/** The sentence of each kind, from its count alone. */
export const ACTIVITY_SENTENCES: Readonly<Record<ActivityKind, (count: number) => string>> = {
	command: (count) => (count === 1 ? "Ran 1 command." : `Ran ${count} commands.`),
	web: (count) => `Used the web ${times(count)}.`,
	read: (count) => `Read files ${times(count)}.`,
	edit: (count) => `Changed files ${times(count)}.`,
	search: (count) => `Searched ${times(count)}.`,
	other: (count) => `Used another of its own tools ${times(count)}.`,
};

function refusedSentence(count: number): string {
	return count === 1
		? "1 was stopped by this agent's confinement."
		: `${count} were stopped by this agent's confinement.`;
}

function failedSentence(count: number): string {
	return `${count} failed.`;
}

/** The post's activity list from counts alone: one entry per kind with a count, in the union's order. */
export function activityFor(
	counts: ActivityCounts,
): { readonly tool: ActivityKind; readonly summary: string }[] {
	const entries: { tool: ActivityKind; summary: string }[] = [];
	for (const kind of ACTIVITY_KINDS) {
		const byOutcome = counts[kind] ?? {};
		const ok = byOutcome.ok ?? 0;
		const failed = byOutcome.failed ?? 0;
		const refused = byOutcome.refused ?? 0;
		const total = ok + failed + refused;
		if (total <= 0) continue;
		const parts = [ACTIVITY_SENTENCES[kind](total)];
		if (refused > 0) parts.push(refusedSentence(refused));
		if (failed > 0) parts.push(failedSentence(failed));
		entries.push({ tool: kind, summary: parts.join(" ").slice(0, MAX_SUMMARY_CHARS) });
	}
	return entries.slice(0, MAX_ACTIVITY_ENTRIES);
}

/**
 * One turn's tool calls, by the id the client read: the FIRST kind answered for a
 * call and its LAST non-null outcome. A call with a kind and no outcome by the end
 * counts as `failed`; a call the package answered `null` for is skipped.
 */
export class ActivityTracker {
	private readonly calls = new Map<
		string,
		{ kind: ActivityKind; outcome: ActivityOutcome | null }
	>();

	/** One classified update of a call. */
	record(
		callId: string,
		answer: { readonly kind: ActivityKind; readonly outcome: ActivityOutcome | null } | null,
	): void {
		if (answer === null || !ACTIVITY_KINDS.includes(answer.kind)) return;
		const known = this.calls.get(callId);
		const outcome =
			answer.outcome !== null && ACTIVITY_OUTCOMES.includes(answer.outcome) ? answer.outcome : null;
		if (known === undefined) {
			this.calls.set(callId, { kind: answer.kind, outcome });
			return;
		}
		if (outcome !== null) known.outcome = outcome;
	}

	/** The counts, by kind and outcome. */
	counts(): ActivityCounts {
		const counts: Partial<Record<ActivityKind, Partial<Record<ActivityOutcome, number>>>> = {};
		for (const { kind, outcome } of this.calls.values()) {
			const settled = outcome ?? "failed";
			const byOutcome = counts[kind] ?? {};
			byOutcome[settled] = (byOutcome[settled] ?? 0) + 1;
			counts[kind] = byOutcome;
		}
		return counts;
	}
}
