/**
 * `uffici_ask` (#3766): the agent's question to the person, as a tool of Uffici's own.
 *
 * A harness's own question tool differs per harness, per version and even per model, so the
 * core offers one that does not. It takes the path a harness's form takes
 * (`questions.ts`): the turn ends with the question card and the person's answer is their
 * next message, on a new turn of the same session. 🔴 It never holds a request open, and it
 * grants nothing: an approval is the platform's, never an answer to a question.
 *
 * Logged by the tool server: the tool's name. Never the question or its choices.
 */

import { INSTRUCTIONS } from "./call-instructions.ts";
import { attaching } from "./files/tools.ts";
import type { MappedQuestion } from "./harness-package.ts";
import { ASK_TOOL, refusalAnswer, registerPluginTool } from "./tools/plugin-tools.ts";
import type { ToolAnswer } from "./tools/transport.ts";

export { ASK_TOOL };

/** What the model reads if it reads anything: the turn is already being ended. */
export const ASKED_ANSWER: ToolAnswer = {
	text: JSON.stringify({
		asked: true,
		next: "The person sees the question now. Stop here: their answer arrives as their next message.",
	}),
	isError: false,
};

/** Said when no turn can take a question: it already asked one, or it is ending. */
export const NOT_ASKED_SENTENCE =
	"The question was not sent: this turn has already asked one or is ending. Ask it after the person's next message.";

/** Said while a file is still uploading: the question would end the turn without it. */
export const STILL_ATTACHING_SENTENCE =
	"The question was not sent: a file is still being attached. Wait for it to finish, then ask again.";

/** What the tool needs of the ACP client. */
export interface QuestionAsker {
	/** Ends the conversation's running turn with the question; false when none can take it. */
	askPerson(conversationId: string, question: MappedQuestion): boolean;
}

/** The question a call's arguments hold, or nothing when they hold none. */
export function questionFromArguments(
	args: Readonly<Record<string, unknown>>,
): MappedQuestion | undefined {
	const { question } = args;
	// Some models send null for an optional argument they leave out.
	const choices = args.choices ?? [];
	const multiSelect = args.multiSelect ?? false;
	if (typeof question !== "string" || question.trim() === "") return undefined;
	if (!Array.isArray(choices) || choices.some((choice) => typeof choice !== "string")) {
		return undefined;
	}
	if (typeof multiSelect !== "boolean") return undefined;
	return { prompt: question.trim(), choices: choices as string[], multiSelect };
}

/** The tool's handler, registered; answers a function restoring the one it replaced. */
export function registerQuestionTool(asker: QuestionAsker): () => void {
	return registerPluginTool(ASK_TOOL, async (args, context) => {
		const question = questionFromArguments(args);
		if (question === undefined) {
			return refusalAnswer(INSTRUCTIONS.malformed_payload, "malformed_payload");
		}
		if (attaching(context.requestId)) return refusalAnswer(STILL_ATTACHING_SENTENCE);
		return asker.askPerson(context.conversationId, question)
			? ASKED_ANSWER
			: refusalAnswer(NOT_ASKED_SENTENCE);
	});
}
