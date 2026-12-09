/**
 * The files a brief's companion already fetched (#3262 requirement 7). The hello asks
 * `prefetchAttachments {maxBytes}`; the companion writes each attachment of the delta at
 * the top of the conversation's folder and names it in `localPath`, or says why not in
 * `prefetchError`. The plugin only lists them, as an `attachments` part of the NEW
 * prompt: at most {@link MAX_LISTED}, each by its path, name and size read from the file;
 * one not fetched, one past the bound, and one the package removed is named with its id,
 * so the agent can ask for it with `uffici_download`. One the companion wrote under a name
 * the package reserves is named as one that cannot be fetched at all — a download of it is
 * refused the same way. Every list is bounded: past {@link MAX_LISTED} names in all, the
 * part says only how many more there are.
 */

import { stat } from "node:fs/promises";
import { join } from "node:path";

import type { NotFetchedFile, PromptPart, ReachableFile } from "../prompt/frame.ts";
import type { Frame } from "../wire/client.ts";
import { MAX_POST_ATTACHMENTS, reservedAsWritten } from "./tools.ts";

/** The most files a prompt lists as in the folder. */
export const MAX_LISTED = MAX_POST_ATTACHMENTS;
/** The most files a prompt names, every list together; the rest are a count. */
export const MAX_NAMED = MAX_LISTED * 2;
/** The longest name listed. */
export const MAX_NAME_CHARS = 255;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clipName(name: string): string {
	return [...name.split(/\s+/).filter(Boolean).join(" ")].slice(0, MAX_NAME_CHARS).join("");
}

/** The delta's attachments, in order. */
function deltaAttachments(brief: Frame): Record<string, unknown>[] {
	const delta = Array.isArray(brief.delta) ? brief.delta : [];
	const out: Record<string, unknown>[] = [];
	for (const entry of delta) {
		if (!isRecord(entry) || !Array.isArray(entry.attachments)) continue;
		for (const attachment of entry.attachments) if (isRecord(attachment)) out.push(attachment);
	}
	return out;
}

/** The brief's `attachments` part, or `undefined` when its delta carries no file. */
export async function attachmentsPart(
	brief: Frame,
	folder: string,
	reservedNames: readonly string[],
): Promise<PromptPart | undefined> {
	const attachments = deltaAttachments(brief);
	if (attachments.length === 0) return undefined;
	const files: ReachableFile[] = [];
	const notFetched: NotFetchedFile[] = [];
	const withheld: NotFetchedFile[] = [];
	let more = 0;
	for (const attachment of attachments) {
		const id = typeof attachment.id === "string" ? attachment.id : "";
		const name = clipName(typeof attachment.name === "string" ? attachment.name : "");
		const localPath = attachment.localPath;
		if (files.length + notFetched.length + withheld.length >= MAX_NAMED) {
			more += 1;
			continue;
		}
		if (typeof localPath === "string" && reservedAsWritten(localPath, reservedNames)) {
			if (id !== "") withheld.push({ id, name });
			continue;
		}
		let size: number | undefined;
		if (typeof localPath === "string" && files.length < MAX_LISTED) {
			try {
				const info = await stat(join(folder, localPath));
				if (info.isFile()) size = info.size;
			} catch {
				// Removed by the package, or never there: not fetched.
			}
		}
		if (size !== undefined && typeof localPath === "string") {
			files.push({ path: localPath, name, size });
		} else if (id !== "") {
			notFetched.push({ id, name });
		}
	}
	return {
		kind: "attachments",
		files,
		notFetched,
		...(withheld.length > 0 ? { withheld } : {}),
		...(more > 0 ? { more } : {}),
	};
}
