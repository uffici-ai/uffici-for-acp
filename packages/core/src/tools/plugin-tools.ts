/**
 * The plugin's own fixed tools (#3260 requirement 4): the ONE list, `PLUGIN_TOOLS`,
 * presented to every session beside the platform's tools, and each tool's handler.
 *
 * `uffici_rerun` is implemented here: it is forwarded as `tools.rerun`, and only to a
 * companion whose hello lists `rerun`. The other eight answer that they are not
 * available until the plugin registers theirs through `registerPluginTool`: the
 * memory tools' (`memory/tools.ts`), the file tools' (`files/tools.ts`, #3262) and the
 * question's (`question-tool.ts`, #3766). Every description is Uffici-authored and at most
 * 1,024 characters.
 */

import { INSTRUCTIONS } from "../call-instructions.ts";
import type { CallAnswer } from "../wire/client.ts";
import type { PresentedTool, ToolAnswer } from "./transport.ts";

/**
 * Where an upload is seen: a person finds a folder's files on the Files page and a
 * conversation's own files in that conversation, so the agent tells them which it used. The
 * Hermes plugin carries the same sentence, pinned from the repository root.
 */
export const UPLOAD_PLACE_GUIDANCE =
	"People find a folder's files on the Files page; a path under conversations/ is a conversation's own files, which people see in that conversation and not on the Files page (copy one into a folder to show it there). Tell the person which of the two you saved it in.";

/** The longest a fixed tool's description may be. */
export const PLUGIN_TOOL_DESCRIPTION_MAX_CHARS = 1_024;

/** How long a `tools.rerun` may take: a platform tool can be slow. */
export const RERUN_DEADLINE_MS = 120_000;

/** The companion's word for "the plugin may call `tools.rerun`", in its hello. */
export const RERUN_FEATURE = "rerun";

const object = (
	properties: Record<string, unknown>,
	required: readonly string[] = [],
): Record<string, unknown> => ({
	type: "object",
	properties,
	...(required.length > 0 ? { required: [...required] } : {}),
	additionalProperties: false,
});

/** The tool an agent asks the person with (#3766); the platform hint names it. */
export const ASK_TOOL = "uffici_ask";

/**
 * What a page an agent hands people must be: shown in a sandbox with no network, so everything it
 * needs is inline. A verbatim copy of the platform's sentence, pinned from the platform's root;
 * edit the platform's and mirror it.
 */
export const PAGE_FILE_GUIDANCE =
	"A web page (.html, .htm) or an SVG image (.svg) up to 5 MiB is accepted, and people see it in a sandbox with no network: put every script, style, image and font inline (data: URLs, never a link to another site), and start a page with <meta charset=utf-8>.";

/** The nine fixed tools, in the order they are presented. A tenth is a deliberate edit. */
export const PLUGIN_TOOLS: readonly PresentedTool[] = Object.freeze(
	[
		{
			name: "uffici_rerun",
			description:
				"Re-run a Uffici tool call you made before, from its tool_call URN — one you see in a summary, a search result or a trace — to see a read's result fresh. The call runs again now, as a new call, with the arguments it had; a call that needs approval asks again. A call that changed something is never re-run: to do it again, call the tool yourself.",
			inputSchema: object(
				{
					call: { type: "string", description: "The call's tool_call URN, exactly as you saw it." },
				},
				["call"],
			),
		},
		{
			name: "uffici_recall",
			description:
				"Search this organization's Uffici memory for facts relevant to a query: the organization, the folders this conversation sits in, this conversation, and your own brain. Each hit names its level and its fact URN; the closest level wins when two say the same thing.",
			inputSchema: object(
				{
					query: { type: "string", description: "What to look for." },
					limit: { type: "integer", minimum: 1, description: "At most this many facts." },
				},
				["query"],
			),
		},
		{
			name: "uffici_remember",
			description:
				"Remember ONE fact in this organization's Uffici memory, on this conversation. People see it in the conversation's Memory, and may keep, edit, promote or delete it. Record facts about the work — decisions, preferences about how work is done, deadlines, where things are — never an appraisal, rating or judgement of a person. Answers the new fact's URN.",
			inputSchema: object(
				{ text: { type: "string", description: "The fact, in one or two sentences." } },
				["text"],
			),
		},
		{
			name: "uffici_forget",
			description:
				"Mark a fact you remembered in this conversation as no longer true, in this organization's Uffici memory. It is never deleted: it stays visible to people as superseded. Takes a fact URN, as recall and remember return it; give the URN of a newer fact as replacementUrn when there is one.",
			inputSchema: object(
				{
					urn: { type: "string", description: "A fact URN." },
					replacementUrn: { type: "string", description: "A newer fact URN." },
				},
				["urn"],
			),
		},
		{
			name: "uffici_unfold",
			description:
				"Show what a fact or a context statement in this organization's Uffici memory replaced, up to two steps back, and what replaced it. Takes a fact URN as recall returns it, or a context statement URN.",
			inputSchema: object(
				{
					urn: { type: "string", description: "A fact URN or a statement URN." },
					depth: { type: "integer", minimum: 1, maximum: 2 },
				},
				["urn"],
			),
		},
		{
			name: "uffici_download",
			description:
				"Download a file from this organization's Uffici files into this conversation's working folder, so your own tools can open it: an attachment of this conversation by its attachmentId, or a file in Uffici Files by its filesPath — exactly one of the two. Answers its path in the working folder, its size and its type; never its content.",
			inputSchema: object({
				attachmentId: { type: "string", description: "An attachment's id." },
				filesPath: {
					type: "string",
					description: "A path in this organization's Uffici Files.",
				},
			}),
		},
		{
			name: "uffici_upload",
			description: `Save a file from this conversation's working folder in this organization's Uffici Files, at a path you name. Replacing a file already there needs overwrite, and a person approves it first. Answers the saved path and the size. ${UPLOAD_PLACE_GUIDANCE} ${PAGE_FILE_GUIDANCE}`,
			inputSchema: object(
				{
					path: { type: "string", description: "The file, relative to the working folder." },
					to: { type: "string", description: "The path in Uffici Files to save it at." },
					overwrite: { type: "boolean", description: "Replace a file already at `to`." },
				},
				["path", "to"],
			),
		},
		{
			name: "uffici_attach",
			description: `Attach a file from this conversation's working folder to your reply in this Uffici conversation, so the people in it can open it — at most 20 to one reply. Answers the attachment and its size. ${PAGE_FILE_GUIDANCE}`,
			inputSchema: object(
				{ path: { type: "string", description: "The file, relative to the working folder." } },
				["path"],
			),
		},
		{
			name: ASK_TOOL,
			description:
				"Ask the person in this Uffici conversation ONE question when you need their answer to go on: a choice between options, or something only they know. They see it as a question card with your choices as buttons, and can also answer in their own words. Asking ends your turn and cuts off any call still running, so finish the work that does not depend on the answer first, then call this alone; the answer arrives as their next message. When no person wrote to you this turn (a schedule, a card, another agent), choose, say what you assumed and finish; ask only when you cannot go on safely. Never use it to ask permission for a tool or a command — Uffici asks for an approval itself — and never ask for a password, a key or any other secret.",
			inputSchema: object(
				{
					question: { type: "string", description: "The whole question, clear on its own." },
					choices: {
						type: "array",
						items: { type: "string" },
						maxItems: 10,
						description:
							'Up to 10 short answers to pick from, the one you recommend first. Leave it out for an open question; never add an "other" choice.',
					},
					multiSelect: {
						type: "boolean",
						description: "True when the person may pick more than one choice.",
					},
				},
				["question"],
			),
		},
	].map((tool) => Object.freeze(tool)),
);

/** The fixed tools' names. */
export const PLUGIN_TOOL_NAMES: ReadonlySet<string> = new Set(
	PLUGIN_TOOLS.map((tool) => tool.name),
);

/** What a fixed tool's handler is handed: the call is already bound to the open request. */
export interface PluginToolContext {
	readonly conversationId: string;
	/** The conversation's open request, from the ledger; never the harness's word. */
	readonly requestId: string;
	/** The companion's features, from its last hello. */
	readonly features: ReadonlySet<string>;
	/** One call through the companion, on THIS request: a `requestId` in `payload` is replaced. */
	call(
		op: string,
		payload: Readonly<Record<string, unknown>>,
		deadlineMs: number,
	): Promise<CallAnswer>;
}

export type PluginToolHandler = (
	args: Readonly<Record<string, unknown>>,
	context: PluginToolContext,
) => Promise<ToolAnswer>;

/** A refusal the model reads as an error: the copied sentence, and its class when it has one. */
export function refusalAnswer(instruction: string, errorClass?: string): ToolAnswer {
	return {
		text: JSON.stringify(
			errorClass === undefined ? { error: instruction } : { error: instruction, errorClass },
		),
		isError: true,
	};
}

/**
 * A `tools.call` or `tools.rerun` answer as the harness reads it: the platform's
 * result, whole and unclipped, with the call's URN; a call failure is its sentence.
 */
export function callAnswer(answer: CallAnswer): ToolAnswer {
	if (!answer.ok) return refusalAnswer(answer.error.instruction, answer.error.class);
	const result = answer.payload.result;
	const refused =
		typeof result === "object" && result !== null && (result as { ok?: unknown }).ok === false;
	return {
		text: JSON.stringify({ callUrn: answer.payload.callUrn ?? null, result }),
		isError: refused,
	};
}

/** The copied "not available" sentence: the companion's own for an op it does not carry. */
export const NOT_AVAILABLE: ToolAnswer = refusalAnswer(INSTRUCTIONS.unknown_op, "unknown_op");

const rerun: PluginToolHandler = async (args, context) => {
	// Only to a companion that announced it; nothing is sent otherwise.
	if (!context.features.has(RERUN_FEATURE)) return NOT_AVAILABLE;
	return callAnswer(await context.call("tools.rerun", { call: args.call }, RERUN_DEADLINE_MS));
};

const notYet: PluginToolHandler = async () => NOT_AVAILABLE;

const DEFAULT_HANDLERS: ReadonlyMap<string, PluginToolHandler> = new Map(
	PLUGIN_TOOLS.map((tool) => [tool.name, tool.name === "uffici_rerun" ? rerun : notYet]),
);

const handlers = new Map<string, PluginToolHandler>(DEFAULT_HANDLERS);

/**
 * Sets the handler of a fixed tool; answers a function restoring the one it replaced.
 * Only a name of `PLUGIN_TOOLS` takes one: the set is closed.
 */
export function registerPluginTool(name: string, handler: PluginToolHandler): () => void {
	if (!PLUGIN_TOOL_NAMES.has(name)) throw new Error(`${name} is not one of the plugin's tools`);
	const previous = handlers.get(name) as PluginToolHandler;
	handlers.set(name, handler);
	return () => {
		if (handlers.get(name) === handler) handlers.set(name, previous);
	};
}

/** The handler of a fixed tool, or `undefined` for any other name. */
export function pluginToolHandler(name: string): PluginToolHandler | undefined {
	return PLUGIN_TOOL_NAMES.has(name) ? handlers.get(name) : undefined;
}
