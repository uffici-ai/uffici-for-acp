/**
 * The sentence the agent relays when a call to Uffici fails, by error class.
 *
 * A verbatim copy of the companion's own sentences: the plugin answers some calls
 * itself (a call over the bound, a deadline passed, a lost connection), and the
 * person must hear the same sentence whichever side answered. Never edit it here
 * alone.
 */
export const INSTRUCTIONS = {
	unknown_op:
		"This action is not available on this connection; tell the person it could not be done.",
	not_permitted:
		"This action is not permitted for this agent; tell the person it could not be done.",
	timed_out: "The platform did not answer in time; tell the person, and try again shortly.",
	upstream_failed: "The platform could not complete this; tell the person, and try again shortly.",
	malformed_payload:
		"The request was too large or could not be read; tell the person it could not be done.",
} as const;

/** The error classes a call can fail with. */
export type CallErrorClass = keyof typeof INSTRUCTIONS;
