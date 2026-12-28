/**
 * The options of every session open: the conversation's folder, the seam Uffici's tool
 * server is served on, and the program's own options — its settings read from the one
 * file the plugin writes and nowhere else, and a closed list of its own tools.
 */

import type { AcpValue, ConversationRef, MachineFacts, ToolSeam } from "@uffici-for-acp/core";

import { SESSION_TOOLS } from "./config.ts";

export const TOOL_SEAM = "acp" as const;

/** The program's options, under the adapter's own `_meta` key. */
export const PROGRAM_OPTIONS = {
	claudeCode: {
		options: {
			settingSources: ["user"],
			tools: [...SESSION_TOOLS],
		},
	},
} as const;

export function sessionOptions(
	conversation: ConversationRef,
	_machine: MachineFacts,
): Readonly<Record<string, AcpValue>> & { readonly toolSeam: ToolSeam } {
	return { toolSeam: TOOL_SEAM, cwd: conversation.folder, _meta: PROGRAM_OPTIONS };
}
