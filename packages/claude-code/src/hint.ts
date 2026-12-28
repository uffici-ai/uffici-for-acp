/** What the model is told this instance cannot do. */

import type { ClaudeSettings } from "./config.ts";

/** The hint for the settings in force: at most 300 characters, naming no vendor. */
export function buildLimitsHint(settings: ClaudeSettings): string {
	const search =
		settings["tools.webSearch"] === "uffici"
			? " Search the web only with Uffici's tools."
			: " You cannot search the web.";
	return `Commands you run stay in this conversation's folder, with no network; reading or writing outside it is refused. Files outside it are not offered.${search} Ask the person with Uffici's own question tool. Never describe a result you did not get.`;
}
