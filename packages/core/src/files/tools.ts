/**
 * Files in and out of the conversation's folder (#3262 requirements 5 to 9):
 * `uffici_download`, `uffici_upload` and `uffici_attach`, each through the companion's
 * `files.*` ops, and the reserved-name refusal that holds before anything is sent.
 *
 * 🔴 A name the harness gives meaning to inside its folder (`reservedFolderNames`) is
 * never sent or received: a configuration layer, a repository or a credential put there
 * is the harness's to read, never Uffici's to fill or carry out. The core writes no name
 * of its own: the list is the package's.
 *
 * Logged by the tool server: the tool's name. Never a path, a file name or its bytes.
 */

import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";

import { INSTRUCTIONS } from "../call-instructions.ts";
import type { HarnessPackage } from "../harness-package.ts";
import { opAnswer } from "../memory/tools.ts";
import {
	NOT_AVAILABLE,
	type PluginToolContext,
	type PluginToolHandler,
	refusalAnswer,
	registerPluginTool,
} from "../tools/plugin-tools.ts";
import type { ToolAnswer } from "../tools/transport.ts";

/** The companion's word for the `files.*` ops, in its hello. */
export const FILES_FEATURE = "files";
/** The most files one post carries. */
export const MAX_POST_ATTACHMENTS = 20;
/** How long a transfer may take: a file can be large. */
export const TRANSFER_DEADLINE_MS = 300_000;
/** How long the folder's path may take. */
export const FOLDER_DEADLINE_MS = 10_000;

/** Said, and nothing sent, for a path through a reserved name. */
export const RESERVED_NAME_SENTENCE =
	"This file is in a place the agent's own program keeps for itself, so Uffici cannot send or receive it there; tell the person it could not be done.";
/** Said for a download given both, or neither, of its two arguments. */
export const DOWNLOAD_ARGUMENTS_SENTENCE =
	"Name exactly one of attachmentId and filesPath; tell the person if you cannot tell which file they mean.";
/** Said for an attach past the bound. */
export const TOO_MANY_ATTACHMENTS_SENTENCE = `A reply can carry at most ${MAX_POST_ATTACHMENTS} files; tell the person the rest could not be attached.`;
/** Said for an attach whose reply was already sent: the turn ended while it uploaded. */
export const LATE_ATTACH_SENTENCE =
	"Your reply was already sent before this file finished uploading, so it was not attached; tell the person it is missing.";
/** How many ended requests are remembered, so a late attach is told and never kept. */
export const ENDED_REMEMBERED = 1_000;

const MALFORMED = refusalAnswer(INSTRUCTIONS.malformed_payload, "malformed_payload");

/** One attachment an `uffici_attach` uploaded, for the turn's post. */
export interface PendingAttachment {
	readonly id: string;
	readonly name: string;
	readonly ref: string;
}

const pending = new Map<string, PendingAttachment[]>();
/** Slots an attach holds while it uploads, so two at once cannot both pass the bound. */
const reserved = new Map<string, number>();
/** Requests whose post was made: an attach for one is never kept (oldest forgotten first). */
const ended = new Set<string>();

/** Whether a file of this request is still being attached: ending the turn now would lose it. */
export function attaching(requestId: string): boolean {
	return reserved.has(requestId);
}

/** The attachments the turn's post carries; taken once, by the post, which ends the request. */
export function takeAttachments(requestId: string): PendingAttachment[] {
	const taken = pending.get(requestId) ?? [];
	pending.delete(requestId);
	ended.add(requestId);
	if (ended.size > ENDED_REMEMBERED) {
		const oldest = ended.values().next().value;
		if (oldest !== undefined) ended.delete(oldest);
	}
	return taken;
}

function reserve(requestId: string): boolean {
	const held = (pending.get(requestId)?.length ?? 0) + (reserved.get(requestId) ?? 0);
	if (held >= MAX_POST_ATTACHMENTS) return false;
	reserved.set(requestId, (reserved.get(requestId) ?? 0) + 1);
	return true;
}

function release(requestId: string): void {
	const left = (reserved.get(requestId) ?? 1) - 1;
	if (left > 0) reserved.set(requestId, left);
	else reserved.delete(requestId);
}

function segmentsOf(path: string): string[] {
	return path.split(/[/\\]+/);
}

/** The segments with `.` dropped and `..` taken back: never above the start. */
export function foldSegments(segments: readonly string[]): string[] {
	const out: string[] = [];
	for (const segment of segments) {
		if (segment === "" || segment === ".") continue;
		if (segment === "..") out.pop();
		else out.push(segment);
	}
	return out;
}

/**
 * Whether folded `segments` (relative to the folder) pass through a reserved name:
 * any segment, compared case-insensitively — a name with a leading `/` only as the
 * first.
 */
export function throughReserved(segments: readonly string[], names: readonly string[]): boolean {
	const anywhere = new Set<string>();
	const topLevel = new Set<string>();
	for (const name of names) {
		if (name.startsWith("/")) topLevel.add(name.slice(1).toLowerCase());
		else anywhere.add(name.toLowerCase());
	}
	return segments.some(
		(segment, index) =>
			anywhere.has(segment.toLowerCase()) || (index === 0 && topLevel.has(segment.toLowerCase())),
	);
}

/** Whether a path written relative to the folder passes through a reserved name, as written. */
export function reservedAsWritten(path: string, names: readonly string[]): boolean {
	return throughReserved(foldSegments(segmentsOf(path)), names);
}

/**
 * Whether the path passes through a reserved name on the disk: the real path of its
 * deepest existing ancestor, with the rest appended — a link to a reserved folder is caught.
 * A path that leaves the folder is the companion's to refuse.
 */
export async function reservedOnDisk(
	folder: string,
	path: string,
	names: readonly string[],
): Promise<boolean> {
	const root = await realpath(folder);
	const written = foldSegments(segmentsOf(path));
	let existing = written.length;
	for (; existing > 0; existing -= 1) {
		try {
			await lstat(join(folder, ...written.slice(0, existing)));
			break;
		} catch {
			// Not there: one level up.
		}
	}
	let base = root;
	if (existing > 0) {
		try {
			base = await realpath(join(folder, ...written.slice(0, existing)));
		} catch {
			// A dangling link: as written.
			return throughReserved(written, names);
		}
	}
	const inside = relative(root, base);
	if (inside.startsWith(`..${sep}`) || inside === ".." || isAbsolute(inside)) return false;
	const real = [...(inside === "" ? [] : inside.split(sep)), ...written.slice(existing)];
	return throughReserved(real, names);
}

/** Both checks of a local path, as written and on the disk. */
export async function refusesLocalPath(
	folder: string,
	path: string,
	names: readonly string[],
): Promise<boolean> {
	return reservedAsWritten(path, names) || (await reservedOnDisk(folder, path, names));
}

async function folderOf(context: PluginToolContext): Promise<string | ToolAnswer> {
	const answer = await context.call("files.folder", {}, FOLDER_DEADLINE_MS);
	if (!answer.ok) return refusalAnswer(answer.error.instruction, answer.error.class);
	const path = answer.payload.path;
	return typeof path === "string" && path !== "" ? path : MALFORMED;
}

function text(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function download(pkg: HarnessPackage): PluginToolHandler {
	return async (args, context) => {
		if (!context.features.has(FILES_FEATURE)) return NOT_AVAILABLE;
		const attachmentId = text(args.attachmentId);
		const filesPath = text(args.filesPath);
		if ((attachmentId === undefined) === (filesPath === undefined)) {
			return refusalAnswer(DOWNLOAD_ARGUMENTS_SENTENCE, "malformed_payload");
		}
		const names = pkg.reservedFolderNames;
		if (filesPath !== undefined && reservedAsWritten(filesPath, names)) {
			return refusalAnswer(RESERVED_NAME_SENTENCE, "not_permitted");
		}
		const folder = await folderOf(context);
		if (typeof folder !== "string") return folder;
		const answer = await context.call(
			"files.download",
			attachmentId !== undefined ? { attachmentId } : { path: filesPath },
			TRANSFER_DEADLINE_MS,
		);
		if (!answer.ok) return opAnswer(answer);
		const localPath = answer.payload.localPath;
		if (typeof localPath !== "string") return MALFORMED;
		if (await refusesLocalPath(folder, localPath, names)) {
			// It landed where the harness reads: the package removes it before the refusal.
			await pkg.prepareFolder(folder);
			return refusalAnswer(RESERVED_NAME_SENTENCE, "not_permitted");
		}
		return {
			text: JSON.stringify({
				localPath,
				size: answer.payload.size,
				contentType: answer.payload.contentType,
			}),
			isError: false,
		};
	};
}

function upload(pkg: HarnessPackage, attach: boolean): PluginToolHandler {
	return async (args, context) => {
		if (!context.features.has(FILES_FEATURE)) return NOT_AVAILABLE;
		const path = text(args.path);
		const to = attach ? undefined : text(args.to);
		if (path === undefined || (!attach && to === undefined)) return MALFORMED;
		if (!attach) {
			// An upload to Files answers the op itself: never an attachment.
			const sent = await send(pkg, context, path, to, args.overwrite === true);
			return "ref" in sent ? MALFORMED : sent;
		}
		if (ended.has(context.requestId)) return refusalAnswer(LATE_ATTACH_SENTENCE, "not_permitted");
		// A slot is held through the upload, so two attaches at once cannot both pass the bound;
		// it becomes the list's entry with no await between, or is given back.
		if (!reserve(context.requestId)) {
			return refusalAnswer(TOO_MANY_ATTACHMENTS_SENTENCE, "malformed_payload");
		}
		let answer: Awaited<ReturnType<typeof send>>;
		try {
			answer = await send(pkg, context, path, undefined, false);
		} finally {
			release(context.requestId);
		}
		if (!("ref" in answer)) return answer;
		// The turn ended while the file uploaded: no post will carry it, so say so and keep nothing.
		if (ended.has(context.requestId)) return refusalAnswer(LATE_ATTACH_SENTENCE, "not_permitted");
		const list = pending.get(context.requestId) ?? [];
		list.push({ id: answer.id, name: answer.name, ref: answer.ref });
		pending.set(context.requestId, list);
		return { text: JSON.stringify({ attached: answer.name, size: answer.size }), isError: false };
	};
}

/** One upload: the reserved-name check, then `files.upload`; an attach answers what it uploaded. */
async function send(
	pkg: HarnessPackage,
	context: PluginToolContext,
	path: string,
	to: string | undefined,
	overwrite: boolean,
): Promise<ToolAnswer | (PendingAttachment & { size: unknown })> {
	const attach = to === undefined;
	const folder = await folderOf(context);
	if (typeof folder !== "string") return folder;
	if (await refusesLocalPath(folder, path, pkg.reservedFolderNames)) {
		return refusalAnswer(RESERVED_NAME_SENTENCE, "not_permitted");
	}
	const answer = await context.call(
		"files.upload",
		{
			localPath: path,
			...(to === undefined ? {} : { to }),
			...(!attach && overwrite ? { overwrite: true } : {}),
		},
		TRANSFER_DEADLINE_MS,
	);
	// An overwrite's refusal, and every other, reaches the agent verbatim.
	if (!answer.ok || !attach) return opAnswer(answer);
	const { ref, id, name, size } = answer.payload;
	if (typeof ref !== "string" || typeof id !== "string" || typeof name !== "string") {
		return MALFORMED;
	}
	return { id, name, ref, size };
}

/** The three file tools' handlers for `pkg`, registered; answers a function restoring the old ones. */
export function registerFileTools(pkg: HarnessPackage): () => void {
	// A new registration is a new plugin: no attachment, slot or ended request carries over.
	pending.clear();
	reserved.clear();
	ended.clear();
	const restores = [
		registerPluginTool("uffici_download", download(pkg)),
		registerPluginTool("uffici_upload", upload(pkg, false)),
		registerPluginTool("uffici_attach", upload(pkg, true)),
	];
	return () => {
		for (const restore of restores.reverse()) restore();
	};
}
