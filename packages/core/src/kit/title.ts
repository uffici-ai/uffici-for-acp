/**
 * The title call (#3388 requirement 7): every NEW session is titled with a fixed text
 * before its first prompt, so the adapter never starts a title turn of its own.
 */

import { type HarnessSession, InstanceNotReady } from "../harness-package.ts";

/** No conversation content, no id. */
export const SESSION_TITLE = "Uffici conversation";

/** Sends the title and awaits it; a failure or a refusal is drift. */
export async function setSessionTitle(session: HarnessSession): Promise<void> {
	try {
		await session.send("session/set_title", { sessionId: session.sessionId, title: SESSION_TITLE });
	} catch {
		throw new InstanceNotReady("drift", "the session could not be titled");
	}
}
