/**
 * The options of every session open: the conversation's folder and the seam Uffici's tool
 * server is served on. The multiplexer carries the server and the agent in the program's
 * own dialect.
 */

import type { AcpValue, ConversationRef, MachineFacts, ToolSeam } from "@uffici-for-acp/core";

export const TOOL_SEAM = "acp" as const;

export function sessionOptions(
	conversation: ConversationRef,
	_machine: MachineFacts,
): Readonly<Record<string, AcpValue>> & { readonly toolSeam: ToolSeam } {
	return { toolSeam: TOOL_SEAM, cwd: conversation.folder };
}
