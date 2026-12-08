/**
 * 🔴 The mode, compared (#3261 requirement 14): the adapter falls back silently to a
 * mode in which a Codex model reviews actions when the fixed one is not taken (#3290's
 * row `mode-typo`), and only this comparison notices. It never sets a mode.
 */

import type { SessionModeState } from "@uffici-for-acp/core";

import { FIXED_MODE } from "./config.ts";

function modeOption(configOptions: unknown): unknown {
	if (!Array.isArray(configOptions)) return undefined;
	const option = configOptions.find(
		(entry) =>
			typeof entry === "object" && entry !== null && (entry as { id?: unknown }).id === "mode",
	) as { currentValue?: unknown } | undefined;
	return option?.currentValue;
}

/**
 * Whether every mode the adapter last reported for the session is {@link FIXED_MODE}:
 * `modes.currentModeId` and, when the session carries one, the `mode` configuration
 * option. A mode reported nowhere is not confirmed.
 */
export function modeConfirmed(state: SessionModeState): boolean {
	const current = (state.modes as { currentModeId?: unknown } | null | undefined)?.currentModeId;
	if (current !== FIXED_MODE) return false;
	const option = modeOption(state.configOptions);
	return option === undefined || option === FIXED_MODE;
}
