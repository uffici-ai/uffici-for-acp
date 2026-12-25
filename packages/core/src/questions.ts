/**
 * A harness's question becomes the person's question card (#3262 requirements 10 to 16). An
 * agent asks through `uffici_ask` first (`question-tool.ts`, #3766); this is also the way for a
 * harness that asks through a form of its own.
 *
 * The adapter asks through an ACP form elicitation, which the core can receive only
 * because it registers a handler (the client then advertises `elicitation.form`, never
 * `elicitation.url`). The package reads the form (`mapQuestion`); the core ends the turn
 * through its ONE early end — `session/cancel` first, then the elicitation answered
 * `cancel` with every other pending request — and posts the text already written as its own
 * message, then the question with the card (#3538). 🔴 A question never holds a request open, and is
 * never declined or answered empty: the person's answer arrives as their next message,
 * on a new turn of the same session.
 */

import type { HarnessPackage, MappedQuestion } from "./harness-package.ts";
import type { PostInput } from "./wire/client.ts";

/** The companion's word for a post's `question`, in its hello. */
export const QUESTION_FEATURE = "question";
/** The wire's bounds on a card. */
export const MAX_CHOICES = 10;
export const MAX_CHOICE_CHARS = 200;
/** The wire's bound on a question's id. */
const MAX_ID_CHARS = 200;

/** Said under a card that could not carry every choice whole. */
export const CHOICES_LEFT_OUT_LINE =
	"Some of the choices were left out or shortened; you can answer in your own words.";

/** The handler the core registers: the package's mapping, failing closed to nothing. */
export function questionHandlerFor(
	pkg: Pick<HarnessPackage, "mapQuestion">,
): (elicitation: unknown) => MappedQuestion | undefined {
	return (elicitation) => {
		try {
			const mapped = pkg.mapQuestion(elicitation as never);
			return mapped !== undefined &&
				typeof mapped.prompt === "string" &&
				mapped.prompt.trim() !== ""
				? mapped
				: undefined;
		} catch {
			return undefined;
		}
	};
}

/**
 * A question's id: the request's, which ends with it, so no two questions of a conversation
 * share one. Never the harness's word (#3781): one may name a form's questions by position, and
 * the platform keeps one pending question per id and conversation.
 */
function idFor(requestId: string): string {
	return `ask_${requestId.replace(/[^A-Za-z0-9_-]/g, "_")}`.slice(0, MAX_ID_CHARS);
}

function joined(...parts: readonly string[]): string {
	return parts.filter((part) => part.trim() !== "").join("\n\n");
}

/**
 * The text an agent wrote, without the question it also wrote out (#3538): a harness that
 * writes the question out and then asks it through the form would otherwise show it twice —
 * once in the text, once on the card. The restatement is the LAST line that starts with the
 * prompt and the list items right after it (`-`, `*`, `•`, `1.`, `1)`); prose after the list is
 * kept (#3539 review); a prompt quoted inside a line is not a restatement.
 */
export function withoutRestatedQuestion(written: string, prompt: string): string {
	const needle = prompt.trim();
	if (needle === "") return written;
	let at = written.lastIndexOf(needle);
	while (at > 0 && written[at - 1] !== "\n") at = written.lastIndexOf(needle, at - 1);
	if (at < 0) return written;
	const rest = written.slice(at).split("\n").slice(1);
	let skip = 0;
	while (skip < rest.length && /^\s*(?:$|[-*•]\s|\d+[.)]\s)/.test(rest[skip] ?? "")) skip += 1;
	return [written.slice(0, at).trimEnd(), rest.slice(skip).join("\n").trim()]
		.filter((part) => part !== "")
		.join("\n\n");
}

/**
 * What a question ends its turn with (#3538): the text written before it as its OWN post —
 * rendered like any answer — and then the question post carrying the prompt, the form's other
 * prompts and the card, never the answer. To a companion without `question`, ONE post: the text,
 * the prompt and the choices as a list. `answer` is absent when nothing else was written.
 */
export function questionPost(
	question: MappedQuestion,
	written: string,
	withCard: boolean,
	requestId: string,
): { answer?: string; post: PostInput } {
	const all = question.choices.filter((choice) => choice.trim() !== "");
	const choices = all
		.slice(0, MAX_CHOICES)
		.map((choice) => [...choice].slice(0, MAX_CHOICE_CHARS).join(""));
	const leftOut =
		all.length > MAX_CHOICES || all.some((choice) => [...choice].length > MAX_CHOICE_CHARS);
	const others = (question.otherPrompts ?? []).filter((line) => line.trim() !== "").join("\n");
	const before = withoutRestatedQuestion(written, question.prompt);
	if (!withCard) {
		const list = choices.map((choice) => `- ${choice}`).join("\n");
		return {
			post: {
				text: joined(before, question.prompt, list, leftOut ? CHOICES_LEFT_OUT_LINE : "", others),
			},
		};
	}
	return {
		...(before.trim() === "" ? {} : { answer: before }),
		post: {
			text: joined(question.prompt, others, leftOut ? CHOICES_LEFT_OUT_LINE : ""),
			question: { id: idFor(requestId), choices, multiSelect: question.multiSelect === true },
		},
	};
}
