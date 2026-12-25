/**
 * Codex's `mapQuestion` (#3262 requirement 10) over the form the pinned adapter builds for
 * Codex's request for user input — the shapes below are that builder's, read from the
 * adapter's bundle at 2.13.0, one per case it distinguishes.
 */

import { describe, expect, it } from "vitest";

import { mapQuestion, OTHER_OPTION } from "../src/questions.ts";

const META = { codex: { autoResolutionMs: null } };

/** One question as the adapter's schema builder writes it. */
function property(
	question: string,
	options: string[] = [],
	flags: { isOther?: boolean; isSecret?: boolean; header?: string } = {},
): Record<string, unknown> {
	return {
		title: question,
		...(flags.header === undefined ? {} : { description: flags.header }),
		_meta: { codex: { isOther: flags.isOther ?? false, isSecret: flags.isSecret ?? false } },
		type: "string",
		...(options.length === 0
			? {}
			: {
					oneOf: [
						...options.map((label) => ({ const: label, title: label })),
						...(flags.isOther === true
							? [
									{
										const: OTHER_OPTION,
										title: OTHER_OPTION,
										description: "Provide a different answer in the note field.",
									},
								]
							: []),
					],
				}),
	};
}

const NOTE = {
	type: "string",
	title: "Additional answer or note",
	_meta: { codex: { questionId: "office", role: "user_note", isSecret: false } },
};

function form(properties: Record<string, unknown>, extra: Record<string, unknown> = {}) {
	return {
		sessionId: "s",
		toolCallId: "item-1",
		mode: "form",
		message: "Codex needs your input to continue.",
		requestedSchema: { type: "object", properties, required: Object.keys(properties) },
		_meta: META,
		...extra,
	};
}

describe("mapQuestion", () => {
	it.each([
		[
			"a question with options and another answer: the options, never the adapter's own, and no note",
			form({
				office: property("Which office?", ["Lisbon", "Porto"], { isOther: true }),
				office_note: NOTE,
			}),
			{ prompt: "Which office?", choices: ["Lisbon", "Porto"], multiSelect: false },
		],
		[
			"a model's own option of the adapter's words, on a question without the marker: kept",
			form({ office: property("Which office?", ["Lisbon", OTHER_OPTION]) }),
			{
				prompt: "Which office?",
				choices: ["Lisbon", OTHER_OPTION],
				multiSelect: false,
			},
		],
		[
			"a free-text question: no choices",
			form({ reason: property("Why the delay?") }),
			{ prompt: "Why the delay?", choices: [], multiSelect: false },
		],
		[
			"a form of several questions: the first is the card, the others its lines",
			form({
				office: property("Which office?", ["Lisbon"]),
				when: property("", [], { header: "By when?" }),
				third: property(""),
			}),
			{
				prompt: "Which office?",
				choices: ["Lisbon"],
				multiSelect: false,
				otherPrompts: ["By when?", "third"],
			},
		],
		[
			// Recorded from the pinned pair, its tool that does not wait (#3766).
			"the form of the tool that keeps working: the ids are positions, never used",
			{
				sessionId: "s",
				mode: "form",
				message: "Codex keeps working while you answer. Your answer continues the conversation.",
				requestedSchema: {
					type: "object",
					properties: {
						question_0: property("Which board do you mean?", ["Uffici task board", "Another app"], {
							isOther: true,
						}),
						question_0_note: NOTE,
					},
				},
				_meta: { codex: { delivery: "async" } },
			},
			{
				prompt: "Which board do you mean?",
				choices: ["Uffici task board", "Another app"],
				multiSelect: false,
			},
		],
	])("maps %s", (_name, elicitation, expected) => {
		expect(mapQuestion(elicitation)).toEqual(expected);
	});

	it.each([
		[
			"a question asking for a secret",
			form({ key: property("Your token?", [], { isSecret: true }) }),
		],
		["a URL elicitation", { ...form({ a: property("A?") }), mode: "url" }],
		["a form that is not Codex's", form({ a: property("A?") }, { _meta: {} })],
		["a form with no question", form({ only_note: NOTE })],
		["a form with no schema", form({}, { requestedSchema: null })],
		["nothing", null],
	])("maps nothing for %s", (_name, elicitation) => {
		expect(mapQuestion(elicitation as never)).toBeUndefined();
	});
});
