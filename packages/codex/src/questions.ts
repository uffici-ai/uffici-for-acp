/**
 * Codex's own question, read from the form elicitation its adapter sends (#3262 requirement
 * 10). A fallback: the instance's configuration switches Codex's question tools off and an
 * agent asks with `uffici_ask` (#3766), so no form is expected while that switch holds. The
 * shape was seen on the pinned pair, for its tool that waits and its tool that does not:
 *
 * - `mode: "form"` and `_meta.codex` on the request;
 * - `requestedSchema.properties`: one property per question, keyed by the question's
 *   id — `title` the question (else its header, else its id), `description` the header,
 *   `type: "string"`, `oneOf: [{const, title}]` its options when it has any (with the
 *   adapter's own "None of the above" when the question takes another answer), and
 *   `_meta.codex.{isOther, isSecret}`;
 * - a note field per such question, marked `_meta.codex.role: "user_note"`, which is
 *   no question.
 *
 * The first question becomes the card; the others' prompts become lines of the same
 * post. Anything else — another form, a URL, a question asking for a secret — is no
 * question: the core answers it `cancel` and the turn goes on.
 */

import type { Elicitation, MappedQuestion } from "@uffici-for-acp/core";

/** The option the adapter adds for "another answer": the person answers in words anyway. */
export const OTHER_OPTION = "None of the above";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function codexMeta(value: unknown): Record<string, unknown> | undefined {
	if (!isRecord(value) || !isRecord(value._meta)) return undefined;
	const codex = value._meta.codex;
	return isRecord(codex) ? codex : undefined;
}

function str(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

/** The card for Codex's form, or nothing when the form is not Codex's question. */
export function mapQuestion(elicitation: Elicitation): MappedQuestion | undefined {
	if (!isRecord(elicitation) || elicitation.mode !== "form") return undefined;
	if (codexMeta(elicitation) === undefined) return undefined;
	const schema = elicitation.requestedSchema;
	if (!isRecord(schema) || !isRecord(schema.properties)) return undefined;
	const questions: { prompt: string; choices: string[] }[] = [];
	for (const [id, property] of Object.entries(schema.properties)) {
		if (!isRecord(property)) continue;
		const meta = codexMeta(property);
		if (meta?.role === "user_note") continue;
		// A question asking for a secret never goes on a card in a shared conversation.
		if (meta?.isSecret === true) return undefined;
		const prompt = str(property.title) || str(property.description) || id;
		const options = Array.isArray(property.oneOf) ? property.oneOf.filter(isRecord) : [];
		// The adapter appends its "another answer" option LAST, and only to a question its
		// marker says takes one (`_meta.codex.isOther`); a model's own option of the same words,
		// on a question without the marker, is a real choice and stays.
		const last = options.at(-1);
		if (meta?.isOther === true && last !== undefined && str(last.const) === OTHER_OPTION) {
			options.pop();
		}
		const choices = options
			.map((option) => str(option.title) || str(option.const))
			.filter((choice) => choice !== "");
		questions.push({ prompt, choices });
	}
	const [first, ...rest] = questions;
	if (first === undefined) return undefined;
	return {
		prompt: first.prompt,
		choices: first.choices,
		multiSelect: false,
		...(rest.length > 0 ? { otherPrompts: rest.map((question) => question.prompt) } : {}),
	};
}
