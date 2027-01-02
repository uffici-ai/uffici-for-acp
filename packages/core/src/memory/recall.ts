/**
 * One recall per brief (#3262 requirements 1, 2 and 4): before the prompt, with the
 * person's newest message as the query, through the companion's `memory.recall`.
 *
 * What it answers is a `recall` PART — the user side of the NEW prompt, fenced like
 * every part. 🔴 Never a system-side line: recalled text changes every turn, and the
 * session's instructions are what a provider caches; nothing here reaches them.
 *
 * Logged: the request, the count and the class. Never a query, a fact or a hit.
 */

import { INSTRUCTIONS } from "../call-instructions.ts";
import type { PromptPart } from "../prompt/frame.ts";
import type { CallAnswer, CallOptions, Frame } from "../wire/client.ts";

/** The companion's word for "the plugin may call `memory.*`", in its hello. */
export const MEMORY_FEATURE = "memory";
/**
 * The companion's word for "a recall may say who asked" (#3509): only then does a brief's
 * recall carry `trigger: "prefetch"`, so the conversation records it as recalled before the
 * agent answered. An older companion refuses the field, and the recall with it.
 */
export const RECALL_TRIGGER_FEATURE = "recallTrigger";
/** A brief's recall: inside the turn's own budget, never the tools' ten seconds. */
export const RECALL_DEADLINE_MS = 5_000;
/** The wire's bound on a query: a longer one is cut to its END, where the newest text is. */
export const MAX_QUERY_CHARS = 8_000;

/** The heading the recalled lines sit under. */
export const RECALL_HEADING =
	"This organization's Uffici memory, recalled for this turn (closest level first; each line names its level and the fact's URN):";
/** Said under the lines when full text stood in for meaning. */
export const DEGRADED_NOTE =
	"Some of this was found by matching words rather than meaning; something relevant may be missing.";
/** Said when only words could be matched, and none did. */
export const DEGRADED_EMPTY =
	"This organization's Uffici memory could only be searched by matching words for this turn, and nothing matched; something relevant may have been missed.";
/** Said when the answer is not the wire's shape. */
export const UNREADABLE =
	"Uffici memory answered in a shape this plugin does not understand; tell the person something went wrong, and that the plugin needs updating.";
/** Heads a failed recall's sentence: the companion's or the plugin's own, by class. */
export const RECALL_FAILED_LEAD = "Uffici memory could not be checked for this turn.";

/** What a recall needs of the wire. */
export interface RecallWire {
	readonly features: ReadonlySet<string>;
	call(
		op: string,
		payload: Readonly<Record<string, unknown>>,
		options?: CallOptions,
	): Promise<CallAnswer>;
	readonly log: {
		info(message: string, attrs?: Readonly<Record<string, unknown>>): void;
		warn(message: string, attrs?: Readonly<Record<string, unknown>>): void;
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A query held to the wire's bound, cut to its end. */
export function clipQuery(query: string): string {
	const text = query.trim();
	return text.length > MAX_QUERY_CHARS ? text.slice(text.length - MAX_QUERY_CHARS) : text;
}

/**
 * The brief's query: the newest message a member (or, on a channel, a correspondent)
 * wrote in the delta. A brief no person wrote in — a card, a schedule — recalls nothing.
 */
export function recallQuery(brief: Frame): string {
	const delta = Array.isArray(brief.delta) ? brief.delta : [];
	for (let index = delta.length - 1; index >= 0; index -= 1) {
		const entry = delta[index];
		if (!isRecord(entry)) continue;
		const author = isRecord(entry.author) ? entry.author.type : undefined;
		const kind = entry.kind;
		if ((kind !== "message" && kind !== undefined) || typeof entry.text !== "string") continue;
		if (author !== "member" && author !== "correspondent") continue;
		const query = clipQuery(entry.text);
		if (query !== "") return query;
	}
	return "";
}

/** A `memory.recall` result as the lines a turn reads and how many facts; `undefined` off the wire's shape. */
export function renderRecall(payload: unknown): { text: string; hits: number } | undefined {
	if (!isRecord(payload)) return undefined;
	const { hits, degraded } = payload;
	if (!Array.isArray(hits) || typeof degraded !== "boolean") return undefined;
	const lines: string[] = [];
	for (const hit of hits) {
		if (!isRecord(hit)) return undefined;
		const { level, urn, text } = hit;
		if (typeof level !== "string" || typeof urn !== "string" || typeof text !== "string") {
			return undefined;
		}
		const [first = "", ...rest] = text.trim().split(/\r?\n/);
		lines.push(`- [${levelLabel(level)}] ${first} (${urn})`);
		for (const line of rest) lines.push(`  ${line}`);
	}
	const flagged = degraded || (Array.isArray(payload.missing) && payload.missing.length > 0);
	if (lines.length === 0) return { text: flagged ? DEGRADED_EMPTY : "", hits: 0 };
	const body = [RECALL_HEADING, ...lines].join("\n");
	return { text: flagged ? `${body}\n${DEGRADED_NOTE}` : body, hits: hits.length };
}

/** A failed call as the sentence the turn reads, always naming Uffici memory. */
export function recallFailure(answer: Extract<CallAnswer, { ok: false }>): string {
	const instruction = answer.error.instruction || INSTRUCTIONS.upstream_failed;
	return `${RECALL_FAILED_LEAD} ${instruction}`;
}

/**
 * The brief's `recall` part, or `undefined` when there is nothing to say: a companion
 * without `memory` (nothing sent), no person's message to recall with, or nothing matched.
 * A failure is a part naming it, and the turn proceeds.
 */
export async function recallPart(
	wire: RecallWire,
	requestId: string,
	brief: Frame,
): Promise<PromptPart | undefined> {
	if (!wire.features.has(MEMORY_FEATURE)) return undefined;
	const query = recallQuery(brief);
	if (query === "") return undefined;
	const answer = await wire.call(
		"memory.recall",
		{
			query,
			deadlineMs: RECALL_DEADLINE_MS,
			...(wire.features.has(RECALL_TRIGGER_FEATURE) ? { trigger: "prefetch" } : {}),
		},
		{ requestId, deadlineMs: RECALL_DEADLINE_MS },
	);
	if (!answer.ok) {
		wire.log.warn("memory.recall_failed", {
			event: "memory.recall_failed",
			requestId,
			errorClass: answer.error.class,
		});
		return { kind: "recall", text: recallFailure(answer) };
	}
	const rendered = renderRecall(answer.payload);
	if (rendered === undefined) {
		wire.log.warn("memory.recall_unreadable", { event: "memory.recall_unreadable", requestId });
		return { kind: "recall", text: UNREADABLE };
	}
	wire.log.info("memory.recalled", { event: "memory.recalled", requestId, hits: rendered.hits });
	return rendered.text === "" ? undefined : { kind: "recall", text: rendered.text };
}

/** How a hit's level reads to the agent (#4165): a brain hit is the agent's OWN brain, never named by its id or its name. */
export const BRAIN_LEVEL_LABEL = "your brain";

function levelLabel(level: string): string {
	return level === "brain" ? BRAIN_LEVEL_LABEL : level;
}
