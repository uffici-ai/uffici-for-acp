/**
 * The fence's fixed spelling: what opens and closes each part of a prompt.
 *
 * A part opens with the line `uffici-part:<label>:<delimiter>` and closes with
 * `uffici-end:<label>:<delimiter>`; the delimiter is random hex chosen per prompt.
 * Exported once, so whatever builds a prompt and whatever must recognise a fenced
 * part read the same text. Only the prompt builder may add a label, here.
 */

export const FENCE_OPEN_PREFIX = "uffici-part:";
export const FENCE_CLOSE_PREFIX = "uffici-end:";

/** The closed list of part labels. */
export const PART_LABELS = [
	"member",
	"correspondent",
	"agent",
	"platform",
	"reason",
	"opener",
	"context_change",
	"recall",
	"attachments",
	"approval",
	"notice",
] as const;

export type PartLabel = (typeof PART_LABELS)[number];
