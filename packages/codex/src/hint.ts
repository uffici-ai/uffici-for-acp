/** What the model is told this instance cannot do (#3388 requirement 10). */

import type { CodexSettings } from "./config.ts";

/** The hint under the default settings: at most 300 characters, naming no vendor. */
export const LIMITS_HINT =
	"Commands you run stay in this conversation's folder, with no network; a write outside it is refused or discarded. Search the web only with Uffici's tools. rm -f and git repositories are refused; some installed tools do not run. Never describe a result you did not get.";

/** The hint for the settings in force. */
export function buildLimitsHint(settings: CodexSettings): string {
	const extra =
		settings["sandbox.extraReadFolders"].length > 0 ||
		settings["sandbox.extraWriteFolders"].length > 0;
	const network = settings["sandbox.network"] === "on" ? "" : ", with no network";
	const first = extra
		? `Commands you run stay in this conversation's folder and the folders opened to you${network}; a write outside them is refused or discarded.`
		: `Commands you run stay in this conversation's folder${network}; a write outside it is refused or discarded.`;
	const search =
		settings["tools.webSearch"] === "uffici"
			? " Search the web only with Uffici's tools."
			: settings["tools.webSearch"] === "none"
				? " You cannot search the web."
				: "";
	return `${first}${search} rm -f and git repositories are refused; some installed tools do not run. Never describe a result you did not get.`;
}
