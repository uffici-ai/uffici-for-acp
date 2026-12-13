/**
 * The copied wire contract, applied: every frame this plugin sends is checked
 * against its schema before it leaves, and every frame it receives before it is
 * read.
 *
 * The schemas are the copy under `v1/`, imported as data so the bundle carries
 * them. They use a small part of JSON Schema 2020-12, and this module applies
 * exactly that part — a keyword it does not apply makes {@link assertKnownKeywords}
 * fail, so a schema that grows a new keyword fails the tests rather than being
 * read as "anything goes". The tests hold this reader to a full validator over
 * every golden.
 *
 * A failure names nothing: the answer is a boolean, so no value of a frame (the
 * token above all) can reach an error.
 */

import approvalsClaimRequestOp from "./v1/ops/approvals.claim.request.schema.json" with {
	type: "json",
};
import approvalsClaimResultOp from "./v1/ops/approvals.claim.result.schema.json" with {
	type: "json",
};
import approvalsOpenRequestOp from "./v1/ops/approvals.open.request.schema.json" with {
	type: "json",
};
import approvalsOpenResultOp from "./v1/ops/approvals.open.result.schema.json" with {
	type: "json",
};
import approvalsReadRequestOp from "./v1/ops/approvals.read.request.schema.json" with {
	type: "json",
};
import approvalsReadResultOp from "./v1/ops/approvals.read.result.schema.json" with {
	type: "json",
};
import conversationsStatusRequestOp from "./v1/ops/conversations.status.request.schema.json" with {
	type: "json",
};
import conversationsStatusResultOp from "./v1/ops/conversations.status.result.schema.json" with {
	type: "json",
};
import filesDownloadRequestOp from "./v1/ops/files.download.request.schema.json" with {
	type: "json",
};
import filesDownloadResultOp from "./v1/ops/files.download.result.schema.json" with {
	type: "json",
};
import filesFolderRequestOp from "./v1/ops/files.folder.request.schema.json" with { type: "json" };
import filesFolderResultOp from "./v1/ops/files.folder.result.schema.json" with { type: "json" };
import filesRemoveFolderRequestOp from "./v1/ops/files.remove_folder.request.schema.json" with {
	type: "json",
};
import filesRemoveFolderResultOp from "./v1/ops/files.remove_folder.result.schema.json" with {
	type: "json",
};
import filesUploadRequestOp from "./v1/ops/files.upload.request.schema.json" with { type: "json" };
import filesUploadResultOp from "./v1/ops/files.upload.result.schema.json" with { type: "json" };
import instanceReportRequestOp from "./v1/ops/instance.report.request.schema.json" with {
	type: "json",
};
import instanceReportResultOp from "./v1/ops/instance.report.result.schema.json" with {
	type: "json",
};
import logsPushRequestOp from "./v1/ops/logs.push.request.schema.json" with { type: "json" };
import logsPushResultOp from "./v1/ops/logs.push.result.schema.json" with { type: "json" };
import memoryForgetRequestOp from "./v1/ops/memory.forget.request.schema.json" with {
	type: "json",
};
import memoryForgetResultOp from "./v1/ops/memory.forget.result.schema.json" with { type: "json" };
import memoryRecallRequestOp from "./v1/ops/memory.recall.request.schema.json" with {
	type: "json",
};
import memoryRecallResultOp from "./v1/ops/memory.recall.result.schema.json" with { type: "json" };
import memoryRememberRequestOp from "./v1/ops/memory.remember.request.schema.json" with {
	type: "json",
};
import memoryRememberResultOp from "./v1/ops/memory.remember.result.schema.json" with {
	type: "json",
};
import memoryUnfoldRequestOp from "./v1/ops/memory.unfold.request.schema.json" with {
	type: "json",
};
import memoryUnfoldResultOp from "./v1/ops/memory.unfold.result.schema.json" with { type: "json" };
import statusReportRequestOp from "./v1/ops/status.report.request.schema.json" with {
	type: "json",
};
import statusReportResultOp from "./v1/ops/status.report.result.schema.json" with { type: "json" };
import toolsCallRequestOp from "./v1/ops/tools.call.request.schema.json" with { type: "json" };
import toolsCallResultOp from "./v1/ops/tools.call.result.schema.json" with { type: "json" };
import toolsListRequestOp from "./v1/ops/tools.list.request.schema.json" with { type: "json" };
import toolsListResultOp from "./v1/ops/tools.list.result.schema.json" with { type: "json" };
import toolsRerunRequestOp from "./v1/ops/tools.rerun.request.schema.json" with { type: "json" };
import toolsRerunResultOp from "./v1/ops/tools.rerun.result.schema.json" with { type: "json" };
import ackFrame from "./v1/schema/ack.schema.json" with { type: "json" };
import briefFrame from "./v1/schema/brief.schema.json" with { type: "json" };
import callFrame from "./v1/schema/call.schema.json" with { type: "json" };
import cancelFrame from "./v1/schema/cancel.schema.json" with { type: "json" };
import contextFrame from "./v1/schema/context.schema.json" with { type: "json" };
import doneFrame from "./v1/schema/done.schema.json" with { type: "json" };
import entryFrame from "./v1/schema/entry.schema.json" with { type: "json" };
import helloFrame from "./v1/schema/hello.schema.json" with { type: "json" };
import openerFrame from "./v1/schema/opener.schema.json" with { type: "json" };
import postFrame from "./v1/schema/post.schema.json" with { type: "json" };
import readyFrame from "./v1/schema/ready.schema.json" with { type: "json" };
import refreshFrame from "./v1/schema/refresh.schema.json" with { type: "json" };
import releaseFrame from "./v1/schema/release.schema.json" with { type: "json" };
import resultFrame from "./v1/schema/result.schema.json" with { type: "json" };
import settingsFrame from "./v1/schema/settings.schema.json" with { type: "json" };

const FRAME_DOCUMENTS = [
	ackFrame,
	briefFrame,
	callFrame,
	cancelFrame,
	contextFrame,
	doneFrame,
	entryFrame,
	helloFrame,
	openerFrame,
	postFrame,
	readyFrame,
	refreshFrame,
	releaseFrame,
	resultFrame,
	settingsFrame,
];

const OP_DOCUMENTS = {
	"approvals.claim.request": approvalsClaimRequestOp,
	"approvals.claim.result": approvalsClaimResultOp,
	"approvals.open.request": approvalsOpenRequestOp,
	"approvals.open.result": approvalsOpenResultOp,
	"approvals.read.request": approvalsReadRequestOp,
	"approvals.read.result": approvalsReadResultOp,
	"conversations.status.request": conversationsStatusRequestOp,
	"conversations.status.result": conversationsStatusResultOp,
	"files.download.request": filesDownloadRequestOp,
	"files.download.result": filesDownloadResultOp,
	"files.folder.request": filesFolderRequestOp,
	"files.folder.result": filesFolderResultOp,
	"files.remove_folder.request": filesRemoveFolderRequestOp,
	"files.remove_folder.result": filesRemoveFolderResultOp,
	"files.upload.request": filesUploadRequestOp,
	"files.upload.result": filesUploadResultOp,
	"instance.report.request": instanceReportRequestOp,
	"instance.report.result": instanceReportResultOp,
	"logs.push.request": logsPushRequestOp,
	"logs.push.result": logsPushResultOp,
	"memory.forget.request": memoryForgetRequestOp,
	"memory.forget.result": memoryForgetResultOp,
	"memory.recall.request": memoryRecallRequestOp,
	"memory.recall.result": memoryRecallResultOp,
	"memory.remember.request": memoryRememberRequestOp,
	"memory.remember.result": memoryRememberResultOp,
	"memory.unfold.request": memoryUnfoldRequestOp,
	"memory.unfold.result": memoryUnfoldResultOp,
	"status.report.request": statusReportRequestOp,
	"status.report.result": statusReportResultOp,
	"tools.call.request": toolsCallRequestOp,
	"tools.call.result": toolsCallResultOp,
	"tools.list.request": toolsListRequestOp,
	"tools.list.result": toolsListResultOp,
	"tools.rerun.request": toolsRerunRequestOp,
	"tools.rerun.result": toolsRerunResultOp,
};

/** A JSON Schema document or subschema, as the copied files spell them. */
export type Schema = boolean | { readonly [keyword: string]: unknown };

/** The keywords this reader applies, and the ones it reads past as annotations. */
export const APPLIED_KEYWORDS = [
	"$ref",
	"type",
	"const",
	"enum",
	"properties",
	"required",
	"additionalProperties",
	"maxProperties",
	"propertyNames",
	"items",
	"minItems",
	"maxItems",
	"uniqueItems",
	"minLength",
	"maxLength",
	"pattern",
	"format",
	"minimum",
	"maximum",
	"oneOf",
	"anyOf",
	"allOf",
	"not",
	"if",
	"then",
	"else",
] as const;
export const ANNOTATION_KEYWORDS = [
	"$schema",
	"$id",
	"$defs",
	"title",
	"description",
	"examples",
] as const;

const BASE = "https://uffici.ai/wire/v1/";

interface Compiled {
	readonly byId: Map<string, Schema>;
	readonly frames: Map<string, Schema>;
	readonly ops: Map<string, Schema>;
}

function compile(): Compiled {
	const byId = new Map<string, Schema>();
	const frames = new Map<string, Schema>();
	const ops = new Map<string, Schema>();
	for (const document of FRAME_DOCUMENTS as readonly Record<string, unknown>[]) {
		const id = document.$id as string;
		byId.set(id, document);
		frames.set(id.slice(BASE.length).replace(/\.schema\.json$/, ""), document);
	}
	for (const [name, document] of Object.entries(OP_DOCUMENTS) as [
		string,
		Record<string, unknown>,
	][]) {
		byId.set(document.$id as string, document);
		ops.set(name, document);
	}
	return { byId, frames, ops };
}

const COMPILED = compile();

/** The frame schemas by name (`ack`, `brief`, …, `context` and `entry` included). */
export const FRAME_SCHEMA_NAMES: readonly string[] = [...COMPILED.frames.keys()].sort();
/** The op payload schemas by name, `<op>.<request|result>`. */
export const OP_SCHEMA_NAMES: readonly string[] = [...COMPILED.ops.keys()].sort();

/** Whether `value` is a valid frame of `name`'s schema. An unknown name is never valid. */
export function validFrame(name: string, value: unknown): boolean {
	const schema = COMPILED.frames.get(name);
	return schema !== undefined && valid(schema, value, schema as Record<string, unknown>);
}

/** Whether the op has a payload schema for `direction`. */
export function hasOpSchema(op: string, direction: "request" | "result"): boolean {
	return COMPILED.ops.has(`${op}.${direction}`);
}

/** Whether `value` is a valid `<op>.<direction>` payload. An op with no schema is never valid. */
export function validOpPayload(
	op: string,
	direction: "request" | "result",
	value: unknown,
): boolean {
	const schema = COMPILED.ops.get(`${op}.${direction}`);
	return schema !== undefined && valid(schema, value, schema as Record<string, unknown>);
}

/** Every keyword in the copied schemas this reader neither applies nor reads past. */
export function unknownKeywords(): string[] {
	const known = new Set<string>([...APPLIED_KEYWORDS, ...ANNOTATION_KEYWORDS]);
	const found = new Set<string>();
	const walk = (schema: unknown): void => {
		if (typeof schema !== "object" || schema === null) return;
		for (const [keyword, value] of Object.entries(schema)) {
			if (!known.has(keyword)) found.add(keyword);
			if (keyword === "properties" || keyword === "$defs") {
				for (const sub of Object.values(value as Record<string, unknown>)) walk(sub);
			} else if (["oneOf", "anyOf", "allOf"].includes(keyword)) {
				for (const sub of value as unknown[]) walk(sub);
			} else if (
				["items", "not", "if", "then", "else", "additionalProperties", "propertyNames"].includes(
					keyword,
				)
			) {
				walk(value);
			}
		}
	};
	for (const document of COMPILED.byId.values()) walk(document);
	return [...found].sort();
}

function resolve(
	ref: string,
	root: Record<string, unknown>,
): { schema: Schema; root: Record<string, unknown> } {
	const [path, fragment] = ref.split("#") as [string, string | undefined];
	let document = root;
	if (path !== "") {
		const target = COMPILED.byId.get(new URL(path, root.$id as string).href);
		if (target === undefined) throw new Error("a schema reference resolves to no copied schema");
		document = target as Record<string, unknown>;
	}
	let schema: unknown = document;
	for (const segment of (fragment ?? "").split("/").filter((part) => part !== "")) {
		schema = (schema as Record<string, unknown>)[segment];
	}
	if (schema === undefined) throw new Error("a schema reference names no definition");
	return { schema: schema as Schema, root: document };
}

function typeOf(value: unknown): string {
	if (value === null) return "null";
	if (Array.isArray(value)) return "array";
	return typeof value;
}

function hasType(value: unknown, type: string): boolean {
	switch (type) {
		case "integer":
			return Number.isInteger(value);
		case "number":
			return typeof value === "number" && Number.isFinite(value);
		default:
			return typeOf(value) === type;
	}
}

function equal(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (typeOf(a) !== typeOf(b) || typeof a !== "object" || a === null) return false;
	if (Array.isArray(a)) {
		const other = b as unknown[];
		return a.length === other.length && a.every((item, index) => equal(item, other[index]));
	}
	const left = a as Record<string, unknown>;
	const right = b as Record<string, unknown>;
	const keys = Object.keys(left);
	return (
		keys.length === Object.keys(right).length &&
		keys.every((key) => Object.hasOwn(right, key) && equal(left[key], right[key]))
	);
}

const DATE_TIME =
	/^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2}):(\d{2})(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/;

/** RFC 3339 `date-time`: a real calendar day, a real time of day, an offset. */
export function isDateTime(text: string): boolean {
	const match = DATE_TIME.exec(text);
	if (match === null) return false;
	const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number) as number[];
	const days = new Date(Date.UTC(year as number, month as number, 0)).getUTCDate();
	return (
		(month as number) >= 1 &&
		(month as number) <= 12 &&
		(day as number) >= 1 &&
		(day as number) <= days &&
		(hour as number) <= 23 &&
		(minute as number) <= 59 &&
		(second as number) <= 60
	);
}

const patterns = new Map<string, RegExp>();
function pattern(source: string): RegExp {
	let compiled = patterns.get(source);
	if (compiled === undefined) {
		compiled = new RegExp(source, "u");
		patterns.set(source, compiled);
	}
	return compiled;
}

/** Whether `value` satisfies `schema`, references resolved against `root`. */
function valid(schema: Schema, value: unknown, root: Record<string, unknown>): boolean {
	if (schema === true) return true;
	if (schema === false) return false;
	const s = schema as Record<string, unknown>;
	if (typeof s.$ref === "string") {
		const target = resolve(s.$ref, root);
		if (!valid(target.schema, value, target.root)) return false;
	}
	if (s.type !== undefined) {
		const types = Array.isArray(s.type) ? (s.type as string[]) : [s.type as string];
		if (!types.some((type) => hasType(value, type))) return false;
	}
	if (Object.hasOwn(s, "const") && !equal(value, s.const)) return false;
	if (Array.isArray(s.enum) && !s.enum.some((option) => equal(value, option))) return false;
	if (typeof value === "string" && !validString(s, value)) return false;
	if (typeof value === "number" && !validNumber(s, value)) return false;
	if (Array.isArray(value) && !validArray(s, value, root)) return false;
	if (typeOf(value) === "object" && !validObject(s, value as Record<string, unknown>, root)) {
		return false;
	}
	if (Array.isArray(s.allOf) && !s.allOf.every((sub) => valid(sub as Schema, value, root))) {
		return false;
	}
	if (Array.isArray(s.anyOf) && !s.anyOf.some((sub) => valid(sub as Schema, value, root))) {
		return false;
	}
	if (
		Array.isArray(s.oneOf) &&
		s.oneOf.filter((sub) => valid(sub as Schema, value, root)).length !== 1
	) {
		return false;
	}
	if (s.not !== undefined && valid(s.not as Schema, value, root)) return false;
	if (s.if !== undefined) {
		const branch = valid(s.if as Schema, value, root) ? s.then : s.else;
		if (branch !== undefined && !valid(branch as Schema, value, root)) return false;
	}
	return true;
}

function validString(s: Record<string, unknown>, value: string): boolean {
	const length = [...value].length;
	if (typeof s.minLength === "number" && length < s.minLength) return false;
	if (typeof s.maxLength === "number" && length > s.maxLength) return false;
	if (typeof s.pattern === "string" && !pattern(s.pattern).test(value)) return false;
	return !(s.format === "date-time" && !isDateTime(value));
}

function validNumber(s: Record<string, unknown>, value: number): boolean {
	if (typeof s.minimum === "number" && value < s.minimum) return false;
	return !(typeof s.maximum === "number" && value > s.maximum);
}

function validArray(
	s: Record<string, unknown>,
	value: unknown[],
	root: Record<string, unknown>,
): boolean {
	if (typeof s.minItems === "number" && value.length < s.minItems) return false;
	if (typeof s.maxItems === "number" && value.length > s.maxItems) return false;
	if (s.uniqueItems === true) {
		for (let i = 0; i < value.length; i++) {
			for (let j = i + 1; j < value.length; j++) if (equal(value[i], value[j])) return false;
		}
	}
	return s.items === undefined || value.every((item) => valid(s.items as Schema, item, root));
}

function validObject(
	s: Record<string, unknown>,
	value: Record<string, unknown>,
	root: Record<string, unknown>,
): boolean {
	if (
		Array.isArray(s.required) &&
		!s.required.every((key) => Object.hasOwn(value, key as string))
	) {
		return false;
	}
	if (typeof s.maxProperties === "number" && Object.keys(value).length > s.maxProperties) {
		return false;
	}
	if (
		s.propertyNames !== undefined &&
		!Object.keys(value).every((key) => valid(s.propertyNames as Schema, key, root))
	) {
		return false;
	}
	const properties = (s.properties ?? {}) as Record<string, Schema>;
	for (const [key, item] of Object.entries(value)) {
		if (Object.hasOwn(properties, key)) {
			if (!valid(properties[key] as Schema, item, root)) return false;
		} else if (s.additionalProperties !== undefined) {
			if (!valid(s.additionalProperties as Schema, item, root)) return false;
		}
	}
	return true;
}
