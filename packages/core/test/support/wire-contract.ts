/**
 * The local wire's contract, read from the copied schemas, for the child's tests.
 *
 * `disposition` judges one raw frame in the order the companion does: the frame's
 * byte bound, the protocol version, a call's or a result's payload bound, a known
 * frame type, then the frame's schema.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";

/** The copy of the wire's contract inside this child. */
export const WIRE_DIR = fileURLToPath(new URL("../../src/wire/v1", import.meta.url));

export const FRAME_MAX_BYTES = 1 << 20;
export const MAX_CALL_PAYLOAD_BYTES = 262_144;

export type Disposition = "valid" | "malformed_frame" | "unsupported_version" | "malformed_payload";

const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020;

function readJson(path: string): Record<string, unknown> {
	return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

function compile(): { frames: Map<string, ValidateFunction>; ops: Map<string, ValidateFunction> } {
	const ajv = new Ajv2020({ allErrors: false, strict: false });
	addFormats(ajv);
	const frames = new Map<string, ValidateFunction>();
	const ops = new Map<string, ValidateFunction>();
	const schemaDir = join(WIRE_DIR, "schema");
	const opsDir = join(WIRE_DIR, "ops");
	for (const name of readdirSync(schemaDir)) ajv.addSchema(readJson(join(schemaDir, name)));
	for (const name of readdirSync(opsDir)) ajv.addSchema(readJson(join(opsDir, name)));
	for (const name of readdirSync(schemaDir)) {
		const id = readJson(join(schemaDir, name)).$id as string;
		frames.set(name.replace(/\.schema\.json$/, ""), ajv.getSchema(id) as ValidateFunction);
	}
	for (const name of readdirSync(opsDir)) {
		const id = readJson(join(opsDir, name)).$id as string;
		ops.set(name.replace(/\.schema\.json$/, ""), ajv.getSchema(id) as ValidateFunction);
	}
	return { frames, ops };
}

const compiled = compile();

/** The copied contract's own counts. */
export const MANIFEST = readJson(join(WIRE_DIR, "MANIFEST.json")) as {
	schemas: string[];
	validGoldensByFrame: Record<string, number>;
	invalidGoldensByCloseReason: Record<string, number>;
	invalidGoldensByCallDisposition: Record<string, number>;
	totals: { schemas: number; valid: number; invalid: number };
	ops: Record<string, { schemas: string[]; validGoldens: number; invalidGoldens: number }>;
};

/** The frame types: every schema a frame may name (`context` and `entry` are parts of one). */
export const FRAME_TYPES: readonly string[] = Object.keys(MANIFEST.validGoldensByFrame).sort();
/** The op schemas the copied contract defines, as `<op>.<request|result>`. */
export const OP_SCHEMAS: readonly string[] = [...compiled.ops.keys()].sort();

/** How the companion would treat this raw frame. */
export function disposition(raw: string): Disposition {
	if (Buffer.byteLength(raw) > FRAME_MAX_BYTES) return "malformed_frame";
	let frame: unknown;
	try {
		frame = JSON.parse(raw);
	} catch {
		return "malformed_frame";
	}
	if (typeof frame !== "object" || frame === null || Array.isArray(frame)) return "malformed_frame";
	const { v, type } = frame as { v?: unknown; type?: unknown };
	if (
		(v !== undefined && typeof v !== "number") ||
		(type !== undefined && typeof type !== "string")
	) {
		return "malformed_frame";
	}
	if ((v ?? 0) !== 1) return "unsupported_version";
	if ((type === "call" || type === "result") && Buffer.byteLength(raw) > MAX_CALL_PAYLOAD_BYTES) {
		const callId = (frame as { callId?: unknown }).callId;
		return typeof callId === "string" && callId !== "" && [...callId].length <= 64
			? "malformed_payload"
			: "malformed_frame";
	}
	const validate =
		typeof type === "string" && FRAME_TYPES.includes(type) ? compiled.frames.get(type) : undefined;
	if (validate === undefined) return "malformed_frame";
	return validate(frame) ? "valid" : "malformed_frame";
}

/** Whether `value` is a valid `<op>.<request|result>` body. */
export function validOp(schema: string, value: unknown): boolean {
	const validate = compiled.ops.get(schema);
	if (validate === undefined) throw new Error(`no op schema ${schema}`);
	return validate(value) === true;
}

/** The plugin's hello as the companion reads it: valid, and the plugin's shape. */
export function isPluginHello(raw: string): boolean {
	if (disposition(raw) !== "valid") return false;
	const frame = JSON.parse(raw) as Record<string, unknown>;
	return frame.type === "hello" && typeof frame.token === "string";
}
