/**
 * 🔴 The mode, compared: every process is started always-approve, the sandbox being the
 * boundary, and the multiplexer reports `ask` the moment the program says a session no
 * longer approves on its own. Only this comparison notices; it never sets a mode.
 */

import type { SessionModeState } from "@uffici-for-acp/core";

import { ALWAYS_APPROVE_MODE } from "./mux.ts";

/** The mode every session must report. */
export const FIXED_MODE = ALWAYS_APPROVE_MODE;

/** Whether the mode last reported is {@link FIXED_MODE}; one reported nowhere is not confirmed. */
export function modeConfirmed(state: SessionModeState): boolean {
	const current = (state.modes as { currentModeId?: unknown } | null | undefined)?.currentModeId;
	return current === FIXED_MODE;
}
