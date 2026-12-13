/**
 * The four memory tools' handlers (#3262 requirement 3): each forwards to its `memory.*`
 * op on the open request the ledger names. A companion without `memory` hears nothing:
 * the tool answers the copied "not available" sentence.
 *
 * Logged by the tool server: the tool's name. Never a query, a fact or a URN.
 */

import { INSTRUCTIONS } from "../call-instructions.ts";
import {
	NOT_AVAILABLE,
	type PluginToolHandler,
	refusalAnswer,
	registerPluginTool,
} from "../tools/plugin-tools.ts";
import type { ToolAnswer } from "../tools/transport.ts";
import type { CallAnswer } from "../wire/client.ts";
import { clipQuery, MEMORY_FEATURE } from "./recall.ts";

/** A recall the agent asks for: the wire's ceiling on a recall's deadline. */
export const TOOL_RECALL_DEADLINE_MS = 10_000;
/** The other three. */
export const TOOL_DEADLINE_MS = 15_000;

/** Each tool's op. */
export const MEMORY_TOOL_OPS = {
	uffici_recall: "memory.recall",
	uffici_remember: "memory.remember",
	uffici_forget: "memory.forget",
	uffici_unfold: "memory.unfold",
} as const;

type MemoryTool = keyof typeof MEMORY_TOOL_OPS;

const MALFORMED = refusalAnswer(INSTRUCTIONS.malformed_payload, "malformed_payload");

function integer(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value);
}

/** A tool's arguments as its op's payload — only the wire's fields; `undefined` when a required one is missing. */
export function memoryPayload(
	tool: MemoryTool,
	args: Readonly<Record<string, unknown>>,
): Record<string, unknown> | undefined {
	switch (tool) {
		case "uffici_recall": {
			const query = typeof args.query === "string" ? clipQuery(args.query) : "";
			if (query === "") return undefined;
			return {
				query,
				...(integer(args.limit) ? { limit: args.limit } : {}),
				deadlineMs: TOOL_RECALL_DEADLINE_MS,
			};
		}
		case "uffici_remember": {
			const text = typeof args.text === "string" ? args.text.trim() : "";
			return text === "" ? undefined : { text };
		}
		default: {
			if (typeof args.urn !== "string" || args.urn === "") return undefined;
			return {
				urn: args.urn,
				...(tool === "uffici_forget" && typeof args.replacementUrn === "string"
					? { replacementUrn: args.replacementUrn }
					: {}),
				...(tool === "uffici_unfold" && integer(args.depth) ? { depth: args.depth } : {}),
			};
		}
	}
}

/** An op's answer as the harness reads it: the companion's payload, or its sentence. */
export function opAnswer(answer: CallAnswer): ToolAnswer {
	if (!answer.ok) return refusalAnswer(answer.error.instruction, answer.error.class);
	return { text: JSON.stringify(answer.payload), isError: false };
}

function handlerFor(tool: MemoryTool): PluginToolHandler {
	return async (args, context) => {
		// Nothing is sent to a companion that did not announce memory.
		if (!context.features.has(MEMORY_FEATURE)) return NOT_AVAILABLE;
		const payload = memoryPayload(tool, args);
		if (payload === undefined) return MALFORMED;
		const deadline = tool === "uffici_recall" ? TOOL_RECALL_DEADLINE_MS + 2_000 : TOOL_DEADLINE_MS;
		return opAnswer(await context.call(MEMORY_TOOL_OPS[tool], payload, deadline));
	};
}

/** The four handlers, registered; answers a function restoring the ones they replaced. */
export function registerMemoryTools(): () => void {
	const restores = (Object.keys(MEMORY_TOOL_OPS) as MemoryTool[]).map((tool) =>
		registerPluginTool(tool, handlerFor(tool)),
	);
	return () => {
		for (const restore of restores.reverse()) restore();
	};
}
