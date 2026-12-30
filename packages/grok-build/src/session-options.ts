/**
 * The options of every session open: the conversation's folder and the seam Uffici's tool
 * server is served on. The multiplexer carries the server and the agent in the program's
 * own dialect.
 */

import { basename } from "node:path";
import type { AcpValue, ConversationRef, MachineFacts, ToolSeam } from "@uffici-for-acp/core";

export const TOOL_SEAM = "acp" as const;

/**
 * The multiplexer's own `_meta` key, never sent on to the program: the key its home is
 * named by. A task works in its tree's shared folder, so the folder alone would give a
 * task and the conversation it works for ONE home, and either could read the other's
 * session store. The key is the folder for a conversation in its own folder, so the homes
 * that already exist keep their name, and the folder and the conversation otherwise.
 */
export const HOME_KEY_META = "uffici/homeKey";

export function homeKey(conversation: ConversationRef): string {
	return basename(conversation.folder) === conversation.conversationId
		? conversation.folder
		: `${conversation.folder}#${conversation.conversationId}`;
}

export function sessionOptions(
	conversation: ConversationRef,
	_machine: MachineFacts,
): Readonly<Record<string, AcpValue>> & { readonly toolSeam: ToolSeam } {
	return {
		toolSeam: TOOL_SEAM,
		cwd: conversation.folder,
		_meta: { [HOME_KEY_META]: homeKey(conversation) },
	};
}
