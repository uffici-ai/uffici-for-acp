/**
 * 🔴 The mode, compared: the program's mode decides what it runs without asking, and a
 * settings layer the plugin does not write could change it. Only this comparison
 * notices; it never sets a mode.
 */

import type { SessionModeState } from "@uffici-for-acp/core";

import { FIXED_MODE } from "./config.ts";

function option(configOptions: unknown, id: string): unknown {
	if (!Array.isArray(configOptions)) return undefined;
	const found = configOptions.find(
		(entry) => typeof entry === "object" && entry !== null && (entry as { id?: unknown }).id === id,
	) as { currentValue?: unknown } | undefined;
	return found?.currentValue;
}

/**
 * Whether the mode the adapter last reported is {@link FIXED_MODE}: `modes.currentModeId`
 * and, when the session carries one, the `mode` option. A mode reported nowhere is not
 * confirmed.
 */
export function modeConfirmed(state: SessionModeState): boolean {
	const current = (state.modes as { currentModeId?: unknown } | null | undefined)?.currentModeId;
	if (current !== FIXED_MODE) return false;
	const mode = option(state.configOptions, "mode");
	return mode === undefined || mode === FIXED_MODE;
}
