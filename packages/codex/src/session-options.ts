/**
 * The options of every session open (#3261 requirement 13): the conversation's folder
 * and the seam Uffici's tool server is served on. The core's tool transport adds the
 * server itself — `{type: "acp", name: "uffici", serverId}`, the one name the
 * configuration holds — and nothing else reaches Codex: no additional directory,
 * configuration option or `_meta`.
 */

import type { AcpValue, ConversationRef, MachineFacts, ToolSeam } from "@uffici-for-acp/core";

/** The seam Uffici's tools reach Codex on (#3260, decided by #3290's f-2). */
export const TOOL_SEAM = "acp" as const;

/** The one literal every session's options are built from; `cwd` is filled per session. */
export const SESSION_OPTIONS = { toolSeam: TOOL_SEAM } as const;

/** A session's options. `machine` is read for nothing: the profile allows by name. */
export function sessionOptions(
	conversation: ConversationRef,
	_machine: MachineFacts,
): Readonly<Record<string, AcpValue>> & { readonly toolSeam: ToolSeam } {
	return { ...SESSION_OPTIONS, cwd: conversation.folder };
}
