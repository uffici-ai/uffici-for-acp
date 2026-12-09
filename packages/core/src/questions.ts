/**
 * A harness's question becomes the person's question card (#3262 requirements 10 to 16).
 *
 * The adapter asks through an ACP form elicitation, which the core can receive only
 * because it registers a handler (the client then advertises `elicitation.form`, never
 * `elicitation.url`). The package reads the form (`mapQuestion`); the core ends the turn
 * through its ONE early end — `session/cancel` first, then the elicitation answered
 * `cancel` with every other pending request — and posts ONE message: the text already
 * written, the question, and the card. 🔴 A question never holds a request open, and is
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
/** The wire's pattern for a question's id. */
const ID_PATTERN = /^[A-Za-z0-9_-]{1,200}$/;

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

function idOf(id: string): string {
	const cleaned = id.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 200);
	return ID_PATTERN.test(cleaned) ? cleaned : "question";
}

function joined(...parts: readonly string[]): string {
	return parts.filter((part) => part.trim() !== "").join("\n\n");
}

/**
 * The ONE post a question ends its turn with: the text written before it, the prompt,
 * the form's other prompts, and the card — or, to a companion without `question`, the
 * choices as a list in the text.
 */
export function questionPost(
	question: MappedQuestion,
	written: string,
	withCard: boolean,
): PostInput {
	const all = question.choices.filter((choice) => choice.trim() !== "");
	const choices = all
		.slice(0, MAX_CHOICES)
		.map((choice) => [...choice].slice(0, MAX_CHOICE_CHARS).join(""));
	const leftOut =
		all.length > MAX_CHOICES || all.some((choice) => [...choice].length > MAX_CHOICE_CHARS);
	const others = (question.otherPrompts ?? []).filter((line) => line.trim() !== "").join("\n");
	if (!withCard) {
		const list = choices.map((choice) => `- ${choice}`).join("\n");
		return {
			text: joined(written, question.prompt, list, leftOut ? CHOICES_LEFT_OUT_LINE : "", others),
		};
	}
	return {
		text: joined(written, question.prompt, others, leftOut ? CHOICES_LEFT_OUT_LINE : ""),
		question: { id: idOf(question.id), choices, multiSelect: question.multiSelect === true },
	};
}
