/**
 * How an inbound frame is judged, in the order the companion judges one: the
 * frame's byte bound, the protocol version, a call's or a result's payload bound,
 * a known frame type, then the frame's schema. An unknown field, an unknown
 * feature name and an unknown entry kind pass: the schemas admit them, as wire v1
 * says a reader must.
 */

import { FRAME_SCHEMA_NAMES, validFrame } from "./schema.ts";

/** One frame's byte bound. */
export const FRAME_MAX_BYTES = 1 << 20;
/** A `call`'s or a `result`'s byte bound. */
export const MAX_CALL_PAYLOAD_BYTES = 262_144;
/** A call id's bound, in characters. */
export const MAX_CALL_ID_CHARS = 64;

/** The frame types: every schema but the two that are parts of a frame. */
export const FRAME_TYPES: readonly string[] = FRAME_SCHEMA_NAMES.filter(
	(name) => name !== "context" && name !== "entry",
);

export type Disposition = "valid" | "malformed_frame" | "unsupported_version" | "malformed_payload";

export interface Judged {
	readonly disposition: Disposition;
	/** The parsed frame, when it parsed to an object. */
	readonly frame?: Readonly<Record<string, unknown>>;
	/** A call's or result's readable id, for a frame refused over its bound or its shape. */
	readonly callId?: string;
}

function readableCallId(frame: Record<string, unknown>): string | undefined {
	const { callId } = frame;
	return typeof callId === "string" && callId !== "" && [...callId].length <= MAX_CALL_ID_CHARS
		? callId
		: undefined;
}

/** Judges one raw text frame; `undefined` stands for a binary frame. */
export function judgeFrame(raw: string | undefined): Judged {
	if (raw === undefined || Buffer.byteLength(raw) > FRAME_MAX_BYTES) {
		return { disposition: "malformed_frame" };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return { disposition: "malformed_frame" };
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		return { disposition: "malformed_frame" };
	}
	const frame = parsed as Record<string, unknown>;
	const { v, type } = frame;
	if (
		(v !== undefined && typeof v !== "number") ||
		(type !== undefined && typeof type !== "string")
	) {
		return { disposition: "malformed_frame", frame };
	}
	if ((v ?? 0) !== 1) return { disposition: "unsupported_version", frame };
	const callId = type === "call" || type === "result" ? readableCallId(frame) : undefined;
	if ((type === "call" || type === "result") && Buffer.byteLength(raw) > MAX_CALL_PAYLOAD_BYTES) {
		return callId === undefined
			? { disposition: "malformed_frame", frame }
			: { disposition: "malformed_payload", frame, callId };
	}
	if (typeof type !== "string" || !FRAME_TYPES.includes(type) || !validFrame(type, frame)) {
		return callId === undefined
			? { disposition: "malformed_frame", frame }
			: { disposition: "malformed_frame", frame, callId };
	}
	return { disposition: "valid", frame };
}

/** The one encoding: the size a frame is measured at is the size it is sent at. */
export function encodeFrame(frame: Readonly<Record<string, unknown>>): string {
	return JSON.stringify(frame);
}
