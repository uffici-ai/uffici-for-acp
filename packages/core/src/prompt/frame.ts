/**
 * The ONE builder of a prompt's text (#3259). Every part — a participant's message,
 * the platform's line, the reason for the turn, the opener, a changed context, the
 * plugin's own notice — is wrapped in a fence with a per-prompt random delimiter
 * and a label naming its kind, one text block per part.
 *
 * What this guarantees, and nothing more: the prompt's first block starts with the
 * plugin's own fence opener, and no block starts — before or after trimming
 * whitespace — with a prefix the package reserves. Text from Uffici is only ever
 * inside a fence. This is a control over how a prompt STARTS; a trigger a harness
 * looks for anywhere in the text is the package's configuration to switch off.
 */

import { randomBytes } from "node:crypto";

import { FENCE_CLOSE_PREFIX, FENCE_OPEN_PREFIX, PART_LABELS, type PartLabel } from "./fence.ts";

/** The delimiter's random bytes (hex-encoded: twice as many characters). */
export const DELIMITER_BYTES = 16;
/** How many delimiters are tried before a prompt is refused. */
export const MAX_DELIMITER_ATTEMPTS = 8;

/**
 * Every character a fence opener, a closer or a label is made of. A reserved
 * prefix made of these alone could begin a fence line, so a package may not
 * declare one (`reservedPromptPrefixesProblems`).
 */
export const FENCE_ALPHABET = /^[A-Za-z0-9:_-]+$/;

/** A file named in an entry: by name and size only, never its bytes. */
export interface AttachmentRef {
	readonly name: string;
	readonly size?: number;
}

/** A file the companion already put in the conversation's folder: its path there, name and size. */
export interface ReachableFile {
	readonly path: string;
	readonly name: string;
	readonly size: number;
}

/** A file of the delta that is not in the folder: fetched with `uffici_download` by its id. */
export interface NotFetchedFile {
	readonly id: string;
	readonly name: string;
}

/** A participant's message: a member, a correspondent or another agent. */
export interface ParticipantPart {
	readonly kind: "member" | "correspondent" | "agent";
	/** Who wrote it, as the platform resolved them. */
	readonly author: string;
	readonly text: string;
	readonly attachments?: readonly AttachmentRef[];
}

/** The typed, closed list of what a prompt is made of. */
export type PromptPart =
	| ParticipantPart
	/** An entry authored `system`, a `tool_line`, a `tombstone`, or an entry of a kind the plugin does not know. */
	| { readonly kind: "platform"; readonly text: string }
	/** The brief's ring reason and the context levels a person changed. */
	| { readonly kind: "reason"; readonly reason: string; readonly changed?: readonly string[] }
	/** The conversation's earlier entries, for a session opened fresh. */
	| { readonly kind: "opener"; readonly entries: readonly unknown[] }
	/** The current limits hint and system-side block, for a session whose history holds others. */
	| { readonly kind: "context_change"; readonly block: string }
	/** What memory recalled (#3262). */
	| { readonly kind: "recall"; readonly text: string }
	/** Files the turn can reach in its folder, and the ones it must fetch (#3262). */
	| {
			readonly kind: "attachments";
			readonly files: readonly ReachableFile[];
			readonly notFetched?: readonly NotFetchedFile[];
			/** Written under a name the harness keeps for itself: never fetched, never downloadable. */
			readonly withheld?: readonly NotFetchedFile[];
			/** How many more files the delta carried than the part names. */
			readonly more?: number;
	  }
	/** A person's answer to a harness approval, the relay carried verbatim (#3418). */
	| { readonly kind: "approval"; readonly relay: string }
	/** A sentence the plugin itself writes. */
	| { readonly kind: "notice"; readonly text: string };

declare const blocksBrand: unique symbol;

/** A prompt's blocks: only {@link framePrompt} makes them, and only they are prompted. */
export type PromptBlocks = readonly { readonly type: "text"; readonly text: string }[] & {
	readonly [blocksBrand]: true;
};

const made = new WeakSet<object>();

/** Whether `value` came from {@link framePrompt}. */
export function isPromptBlocks(value: unknown): value is PromptBlocks {
	return typeof value === "object" && value !== null && made.has(value);
}

/** Every delimiter tried collided with a part's text: the request ends with the schema-refusal row. */
export class DelimiterExhausted extends Error {
	constructor() {
		super("no fence delimiter fitted the prompt");
		this.name = "DelimiterExhausted";
	}
}

export interface FrameOptions {
	/** The package's reserved prefixes, read afresh for this prompt. */
	readonly reservedPrefixes?: readonly string[];
	/** The source of the delimiter's bytes; the system's by default. */
	readonly randomBytes?: (size: number) => Uint8Array;
}

/** What the model reads as why it is answering now. */
export const REASON_LINE = "You are answering now because:";
/** Said beside the reason when a person changed the context since the agent last answered. */
export const CONTEXT_CHANGED_LINE =
	"Follow the current context; where your earlier messages disagree with it, the context changed — they were right when given.";
/** Heads a changed system-side block on the user side. */
export const CONTEXT_CHANGE_LINE =
	"The conversation's instructions changed since this session opened. They are now:";
/** Said for a changed block that now holds nothing. */
export const CONTEXT_CLEARED_LINE =
	"The conversation's instructions changed since this session opened: the earlier context, channel and person-requested instructions no longer apply.";
/** Heads the opener. */
export const OPENER_LINE = "Earlier in this conversation:";
/** What a tombstone reads as. */
export const TOMBSTONE_LINE = "(message deleted)";

function flat(text: string): string {
	return text.split(/\s+/).filter(Boolean).join(" ");
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string {
	return typeof value === "string" ? value : "";
}

/** `<label> (@handle)` for an agent, `<label>` for anyone else; never an unattributed line. */
function authorLabel(author: unknown): string {
	const record = isRecord(author) ? author : {};
	const label = flat(str(record.label)) || flat(str(record.type)) || "someone";
	const handle = flat(str(record.handle));
	return handle === "" ? label : `${label} (${handle})`;
}

function attachmentsOf(entry: Record<string, unknown>): AttachmentRef[] {
	const raw = entry.attachments;
	if (!Array.isArray(raw)) return [];
	const files: AttachmentRef[] = [];
	for (const item of raw) {
		if (!isRecord(item)) continue;
		const name = flat(str(item.name));
		if (name === "") continue;
		files.push(
			typeof item.size === "number" && Number.isInteger(item.size) && item.size >= 0
				? { name, size: item.size }
				: { name },
		);
	}
	return files;
}

function attachmentLines(files: readonly AttachmentRef[]): string[] {
	return files.map((file) =>
		file.size === undefined
			? `[attachment] ${file.name}`
			: `[attachment] ${file.name} (${file.size} bytes)`,
	);
}

/**
 * The platform line of an entry that is not a participant's message: the ONE rule
 * for a `system` entry, a `tool_line`, a `tombstone`, a `summary` and a kind this
 * plugin does not know — labelled, never dropped.
 */
function platformLine(entry: Record<string, unknown>): string {
	const kind = flat(str(entry.kind));
	const text = str(entry.text);
	const label = authorLabel(entry.author);
	if (kind === "tool_line" || kind === "summary") return text;
	if (kind === "tombstone") return `${label}: ${TOMBSTONE_LINE}`;
	if (kind === "message" || kind === "") return `${label}: ${text}`;
	return `${label} [${kind}]: ${text}`;
}

function participantKind(entry: Record<string, unknown>): ParticipantPart["kind"] | undefined {
	const kind = str(entry.kind);
	if (kind !== "message" && kind !== "") return undefined;
	const type = isRecord(entry.author) ? entry.author.type : undefined;
	return type === "member" || type === "correspondent" || type === "agent" ? type : undefined;
}

/** One entry of a brief's delta as its part: a participant's message, or a platform line. */
export function entryPart(entry: unknown): PromptPart {
	const record = isRecord(entry) ? entry : {};
	const kind = participantKind(record);
	if (kind === undefined) {
		const files = attachmentsOf(record);
		const line = platformLine(record);
		return { kind: "platform", text: [line, ...attachmentLines(files)].join("\n") };
	}
	const files = attachmentsOf(record);
	return {
		kind,
		author: authorLabel(record.author),
		text: str(record.text),
		...(files.length > 0 ? { attachments: files } : {}),
	};
}

/** One entry of the opener as its lines, in the same words the delta's parts use. */
function openerLines(entry: unknown): string[] {
	const part = entryPart(entry);
	if (part.kind === "member" || part.kind === "correspondent" || part.kind === "agent") {
		return [
			`${part.author} (${part.kind}): ${part.text}`,
			...attachmentLines(part.attachments ?? []),
		];
	}
	return [(part as { text: string }).text];
}

/** Heads the files already in the conversation's folder. */
export const FILES_IN_FOLDER_LINE =
	"These files of the conversation are in your working folder (path, name, size in bytes):";
/** Heads the files that are not. */
export const FILES_NOT_FETCHED_LINE =
	"These files of the conversation were not fetched; download one with uffici_download and its attachmentId:";

/** Heads the files whose names the agent's own program keeps for itself. */
export const FILES_WITHHELD_LINE =
	"These files of the conversation cannot be fetched into your working folder, because the place they would go is kept by your own program; tell the person if you need one:";

/** Ends a part that names fewer files than the conversation's message carried. */
export function filesMoreLine(more: number): string {
	return `There are ${more} more files on the message, not listed here.`;
}

function attachmentsBody(
	files: readonly ReachableFile[],
	notFetched: readonly NotFetchedFile[],
	withheld: readonly NotFetchedFile[],
	more: number,
): string {
	const lines: string[] = [];
	if (files.length > 0) {
		lines.push(FILES_IN_FOLDER_LINE);
		for (const file of files) lines.push(`- ${file.path} (${flat(file.name)}, ${file.size})`);
	}
	if (notFetched.length > 0) {
		lines.push(FILES_NOT_FETCHED_LINE);
		for (const file of notFetched) lines.push(`- attachmentId ${file.id} (${flat(file.name)})`);
	}
	if (withheld.length > 0) {
		lines.push(FILES_WITHHELD_LINE);
		for (const file of withheld) lines.push(`- ${flat(file.name)}`);
	}
	if (more > 0) lines.push(filesMoreLine(more));
	return lines.join("\n");
}

/** A part's text, inside its fence. The switch is exhaustive: a new kind fails the build. */
function body(part: PromptPart): string {
	switch (part.kind) {
		case "member":
		case "correspondent":
		case "agent":
			return [`${part.author}:`, part.text, ...attachmentLines(part.attachments ?? [])].join("\n");
		case "platform":
		case "recall":
		case "notice":
			return part.text;
		case "reason": {
			const line = `${REASON_LINE} ${flat(part.reason)}.`;
			const changed = (part.changed ?? []).map(flat).filter((name) => name !== "");
			return changed.length === 0
				? line
				: `${line} The context changed since your last answer: ${changed.join(", ")}. ${CONTEXT_CHANGED_LINE}`;
		}
		case "opener":
			return [OPENER_LINE, ...part.entries.flatMap(openerLines)].join("\n");
		case "context_change":
			return part.block === "" ? CONTEXT_CLEARED_LINE : `${CONTEXT_CHANGE_LINE}\n${part.block}`;
		case "attachments":
			return attachmentsBody(
				part.files,
				part.notFetched ?? [],
				part.withheld ?? [],
				typeof part.more === "number" && part.more > 0 ? part.more : 0,
			);
		case "approval":
			return part.relay;
		default: {
			const unknown: never = part;
			throw new TypeError(`no prompt part of kind ${String((unknown as { kind: unknown }).kind)}`);
		}
	}
}

/** Every way `prefixes` could begin a fence line; empty when none can. */
export function reservedPromptPrefixesProblems(prefixes: readonly string[]): string[] {
	const problems: string[] = [];
	for (const prefix of prefixes) {
		if (typeof prefix !== "string" || prefix.trim() === "") {
			problems.push("reservedPromptPrefixes holds an empty prefix");
		} else if (FENCE_ALPHABET.test(prefix)) {
			problems.push(
				`reservedPromptPrefixes: ${JSON.stringify(prefix)} is made only of the fence's own characters`,
			);
		}
	}
	return problems;
}

function startsReserved(text: string, prefixes: readonly string[]): boolean {
	const trimmed = text.trimStart();
	return prefixes.some((prefix) => text.startsWith(prefix) || trimmed.startsWith(prefix));
}

/**
 * The prompt's blocks: one text block per part, each fenced with its label and a
 * delimiter of {@link DELIMITER_BYTES} random bytes. A delimiter found in any part's
 * text is drawn again, at most {@link MAX_DELIMITER_ATTEMPTS} times in all; the text
 * is never altered to fit.
 */
export function framePrompt(
	parts: readonly PromptPart[],
	options: FrameOptions = {},
): PromptBlocks {
	if (parts.length === 0) throw new TypeError("a prompt needs at least one part");
	const prefixes = options.reservedPrefixes ?? [];
	const problems = reservedPromptPrefixesProblems(prefixes);
	if (problems.length > 0) throw new TypeError(problems.join("; "));
	const draw = options.randomBytes ?? ((size: number) => randomBytes(size));
	const bodies = parts.map((part) => {
		if (!(PART_LABELS as readonly string[]).includes(part.kind)) {
			throw new TypeError(`no prompt part of kind ${String(part.kind)}`);
		}
		return { label: part.kind as PartLabel, text: body(part) };
	});
	for (let attempt = 0; attempt < MAX_DELIMITER_ATTEMPTS; attempt += 1) {
		const delimiter = Buffer.from(draw(DELIMITER_BYTES)).toString("hex");
		if (bodies.some((part) => part.text.includes(delimiter))) continue;
		const blocks = bodies.map((part) => ({
			type: "text" as const,
			text: `${FENCE_OPEN_PREFIX}${part.label}:${delimiter}\n${part.text}\n${FENCE_CLOSE_PREFIX}${part.label}:${delimiter}`,
		}));
		for (const block of blocks) {
			if (startsReserved(block.text, prefixes)) {
				throw new TypeError("a prompt block would start with a reserved prefix");
			}
		}
		made.add(blocks);
		return blocks as unknown as PromptBlocks;
	}
	throw new DelimiterExhausted();
}
