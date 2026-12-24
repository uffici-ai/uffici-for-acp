/**
 * The file tools, the reserved-name refusal and the prefetch listing (#3262 requirements
 * 5 to 9), on real folders and a fake companion.
 */

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { attachmentsPart, MAX_LISTED, MAX_NAMED } from "../src/files/prefetch.ts";
import {
	DOWNLOAD_ARGUMENTS_SENTENCE,
	foldSegments,
	LATE_ATTACH_SENTENCE,
	MAX_POST_ATTACHMENTS,
	RESERVED_NAME_SENTENCE,
	refusesLocalPath,
	registerFileTools,
	reservedAsWritten,
	TOO_MANY_ATTACHMENTS_SENTENCE,
	takeAttachments,
} from "../src/files/tools.ts";
import type { HarnessPackage } from "../src/harness-package.ts";
import { filesMoreLine, framePrompt } from "../src/prompt/frame.ts";
import {
	ASK_TOOL,
	ASKED_ANSWER,
	registerQuestionTool,
	STILL_ATTACHING_SENTENCE,
} from "../src/question-tool.ts";
import {
	NOT_AVAILABLE,
	type PluginToolContext,
	pluginToolHandler,
} from "../src/tools/plugin-tools.ts";
import type { CallAnswer } from "../src/wire/client.ts";

/** The Codex package's names, and the top-level-only one #3386 may add. */
const NAMES = [".codex", ".git", ".agents", ".aws", "/config.toml"];

let folder = "";
let restore: (() => void) | undefined;
const prepared: string[] = [];

beforeEach(() => {
	folder = mkdtempSync(join(tmpdir(), "folder-"));
});
afterEach(() => {
	restore?.();
	restore = undefined;
	prepared.length = 0;
	takeAttachments("r1");
	rmSync(folder, { recursive: true, force: true });
});

function register(names = NAMES): void {
	const pkg = {
		reservedFolderNames: names,
		prepareFolder: async (path: string) => {
			prepared.push(path);
			return { removed: 1 };
		},
	} as unknown as HarnessPackage;
	restore = registerFileTools(pkg);
}

function context(
	answer: (op: string, payload: Record<string, unknown>) => CallAnswer,
	features = ["files", "conversationFolders"],
) {
	const sent: { op: string; payload: Record<string, unknown> }[] = [];
	const value: PluginToolContext = {
		conversationId: "c",
		requestId: "r1",
		features: new Set(features),
		call: async (op, payload) => {
			if (op === "files.folder") return { ok: true, payload: { path: folder } };
			sent.push({ op, payload: { ...payload } });
			return answer(op, { ...payload });
		},
	};
	return { value, sent };
}

const ok = (payload: Record<string, unknown>): CallAnswer => ({ ok: true, payload });

describe("the reserved-name refusal", () => {
	const REFUSED = [
		".codex/x",
		"./.codex/x",
		"a/../.codex/x",
		"sub/.git/x",
		".Agents/x",
		".aws",
		"sub/.AWS/credentials",
		"config.toml",
		"./CONFIG.toml",
	];
	const PASSED = ["x/y.txt", "sub/config.toml", "a/.codexx/y", "report.pdf", ".gitignore"];

	it.each(REFUSED)("refuses %s, as written", (path) => {
		expect(reservedAsWritten(path, NAMES)).toBe(true);
	});

	it.each(PASSED)("passes %s", (path) => {
		expect(reservedAsWritten(path, NAMES)).toBe(false);
	});

	it("holds the table with another package's names", () => {
		const other = ["/node_modules", ".vscode"];
		expect(reservedAsWritten(".codex/x", other)).toBe(false);
		expect(reservedAsWritten("a/.VSCode/settings.json", other)).toBe(true);
		expect(reservedAsWritten("node_modules/x", other)).toBe(true);
		expect(reservedAsWritten("sub/node_modules/x", other)).toBe(false);
	});

	it("catches a link to a reserved folder on the disk, which the written path does not show", async () => {
		mkdirSync(join(folder, ".codex"));
		symlinkSync(join(folder, ".codex"), join(folder, "x"));
		expect(reservedAsWritten("x/config.toml", NAMES)).toBe(false);
		expect(await refusesLocalPath(folder, "x/config.toml", NAMES)).toBe(true);
		expect(await refusesLocalPath(folder, "x", NAMES)).toBe(true);
		mkdirSync(join(folder, "plain"));
		expect(await refusesLocalPath(folder, "plain/new/file.txt", NAMES)).toBe(false);
		// A path leaving the folder is the companion's to refuse.
		symlinkSync(tmpdir(), join(folder, "out"));
		expect(await refusesLocalPath(folder, "out/thing", NAMES)).toBe(false);
		// A dangling link is judged as written.
		symlinkSync(join(folder, "gone"), join(folder, "dangling"));
		expect(await refusesLocalPath(folder, "dangling/a", NAMES)).toBe(false);
		expect(foldSegments(["..", "a", ".", "", "b"])).toEqual(["a", "b"]);
	});
});

describe("uffici_upload and uffici_attach", () => {
	it("refuses a reserved path with the sentence and sends nothing, the link case included", async () => {
		register();
		mkdirSync(join(folder, ".git"));
		symlinkSync(join(folder, ".git"), join(folder, "x"));
		const { value, sent } = context(() => ok({ path: "/p", size: 1 }));
		for (const path of [".codex/x", "a/../.git/y", "x/config"]) {
			const upload = await pluginToolHandler("uffici_upload")?.({ path, to: "/p" }, value);
			const attach = await pluginToolHandler("uffici_attach")?.({ path }, value);
			for (const answer of [upload, attach]) {
				expect(answer?.isError).toBe(true);
				expect(answer?.text).toContain(RESERVED_NAME_SENTENCE);
			}
		}
		expect(sent).toEqual([]);
	});

	it("uploads to Files with overwrite, and relays the platform's refusal of an overwrite verbatim", async () => {
		register();
		const { value, sent } = context(() => ({
			ok: false,
			error: {
				class: "upstream_failed",
				instruction: "A person declined replacing it; tell them.",
			},
		}));
		const answer = await pluginToolHandler("uffici_upload")?.(
			{ path: "out/report.pdf", to: "/Reports/q4.pdf", overwrite: true },
			value,
		);
		expect(sent).toEqual([
			{
				op: "files.upload",
				payload: { localPath: "out/report.pdf", to: "/Reports/q4.pdf", overwrite: true },
			},
		]);
		expect(answer).toEqual({
			text: JSON.stringify({
				error: "A person declined replacing it; tell them.",
				errorClass: "upstream_failed",
			}),
			isError: true,
		});
		expect((await pluginToolHandler("uffici_upload")?.({ path: "a" }, value))?.text).toContain(
			"malformed_payload",
		);
	});

	it("attaches at most 20 files to the turn's post, taken once by the post", async () => {
		register();
		let n = 0;
		const { value } = context((_op, payload) =>
			ok({ ref: `ref-${n}`, id: `id-${n++}`, name: String(payload.localPath), size: 3 }),
		);
		for (let index = 0; index < MAX_POST_ATTACHMENTS; index += 1) {
			const answer = await pluginToolHandler("uffici_attach")?.({ path: `f${index}.txt` }, value);
			expect(answer?.isError).toBe(false);
		}
		const over = await pluginToolHandler("uffici_attach")?.({ path: "f20.txt" }, value);
		expect(over?.text).toContain(TOO_MANY_ATTACHMENTS_SENTENCE);
		const taken = takeAttachments("r1");
		expect(taken).toHaveLength(MAX_POST_ATTACHMENTS);
		expect(taken[0]).toEqual({ id: "id-0", name: "f0.txt", ref: "ref-0" });
		expect(takeAttachments("r1")).toEqual([]);
	});

	it("tells the agent a file finished after its turn ended was not attached, and keeps nothing", async () => {
		register();
		let finishUpload: (answer: CallAnswer) => void = () => {};
		const { value, sent } = context(() => ok({}), ["files", "conversationFolders"]);
		value.call = async (op) => {
			if (op === "files.folder") return { ok: true, payload: { path: folder } };
			sent.push({ op, payload: {} });
			return new Promise<CallAnswer>((resolve) => {
				finishUpload = resolve;
			});
		};
		const late = pluginToolHandler("uffici_attach")?.({ path: "late.txt" }, value);
		await vi.waitFor(() => expect(sent).toHaveLength(1));
		// The turn ends (a question, a cancel, the deadline) while the upload is in flight.
		expect(takeAttachments("r1")).toEqual([]);
		finishUpload(ok({ ref: "ref-late", id: "id-late", name: "late.txt", size: 1 }));
		expect((await late)?.text).toContain(LATE_ATTACH_SENTENCE);
		expect(takeAttachments("r1")).toEqual([]);
		// An attach on an ended request sends nothing at all.
		const after = await pluginToolHandler("uffici_attach")?.({ path: "after.txt" }, value);
		expect(after?.text).toContain(LATE_ATTACH_SENTENCE);
		expect(sent).toHaveLength(1);
	});

	it("refuses a question while a file is still being attached, and takes it once it is (#3766)", async () => {
		register();
		const askPerson = vi.fn(() => true);
		const restoreAsk = registerQuestionTool({ askPerson });
		try {
			let finishUpload: (answer: CallAnswer) => void = () => {};
			const { value, sent } = context(() => ok({}));
			value.call = async (op) => {
				if (op === "files.folder") return { ok: true, payload: { path: folder } };
				sent.push({ op, payload: {} });
				return new Promise<CallAnswer>((resolve) => {
					finishUpload = resolve;
				});
			};
			const file = pluginToolHandler("uffici_attach")?.({ path: "a.txt" }, value);
			await vi.waitFor(() => expect(sent).toHaveLength(1));
			const ask = () => pluginToolHandler(ASK_TOOL)?.({ question: "Is this the one?" }, value);
			expect((await ask())?.text).toContain(STILL_ATTACHING_SENTENCE);
			expect(askPerson).not.toHaveBeenCalled();
			finishUpload(ok({ ref: "ref-a", id: "id-a", name: "a.txt", size: 1 }));
			await file;
			expect(await ask()).toEqual(ASKED_ANSWER);
			expect(takeAttachments("r1")).toHaveLength(1);
		} finally {
			restoreAsk();
		}
	});

	it("holds the last slot for one of two attaches at once: the other is refused before it uploads", async () => {
		register();
		let n = 0;
		const releases: (() => void)[] = [];
		const { value, sent } = context(() => ok({}));
		value.call = async (op, payload) => {
			if (op === "files.folder") return { ok: true, payload: { path: folder } };
			sent.push({ op, payload: { ...payload } });
			const id = n++;
			if (id >= MAX_POST_ATTACHMENTS - 1) {
				await new Promise<void>((resolve) => releases.push(resolve));
			}
			return ok({ ref: `ref-${id}`, id: `id-${id}`, name: String(payload.localPath), size: 1 });
		};
		for (let index = 0; index < MAX_POST_ATTACHMENTS - 1; index += 1) {
			await pluginToolHandler("uffici_attach")?.({ path: `f${index}` }, value);
		}
		const first = pluginToolHandler("uffici_attach")?.({ path: "a" }, value);
		const second = pluginToolHandler("uffici_attach")?.({ path: "b" }, value);
		expect((await second)?.text).toContain(TOO_MANY_ATTACHMENTS_SENTENCE);
		await vi.waitFor(() => expect(releases).toHaveLength(1));
		for (const release of releases) release();
		expect((await first)?.isError).toBe(false);
		expect(sent.filter((call) => call.op === "files.upload")).toHaveLength(MAX_POST_ATTACHMENTS);
		expect(takeAttachments("r1")).toHaveLength(MAX_POST_ATTACHMENTS);
	});

	it("refuses an upload's answer off the wire's shape, and answers not-available without files", async () => {
		register();
		const { value } = context(() => ok({ size: 1 }));
		expect((await pluginToolHandler("uffici_attach")?.({ path: "a" }, value))?.text).toContain(
			"malformed_payload",
		);
		const without = context(() => ok({}), ["tools"]);
		for (const name of ["uffici_upload", "uffici_attach", "uffici_download"]) {
			expect(await pluginToolHandler(name)?.({ path: "a", to: "b" }, without.value)).toEqual(
				NOT_AVAILABLE,
			);
		}
		expect(without.sent).toEqual([]);
	});

	it("relays a folder the companion cannot name", async () => {
		register();
		const value: PluginToolContext = {
			conversationId: "c",
			requestId: "r1",
			features: new Set(["files"]),
			call: async () => ({ ok: false, error: { class: "unknown_op", instruction: "NO FOLDER." } }),
		};
		expect((await pluginToolHandler("uffici_attach")?.({ path: "a" }, value))?.text).toContain(
			"NO FOLDER.",
		);
		const empty: PluginToolContext = { ...value, call: async () => ok({ path: "" }) };
		expect((await pluginToolHandler("uffici_attach")?.({ path: "a" }, empty))?.text).toContain(
			"malformed_payload",
		);
	});
});

describe("uffici_download", () => {
	it("takes exactly one of attachmentId and filesPath, and forwards it as attachmentId or path", async () => {
		register();
		const { value, sent } = context(() =>
			ok({ localPath: "att1-report.pdf", size: 9, contentType: "application/pdf" }),
		);
		for (const args of [{}, { attachmentId: "a", filesPath: "/b" }, { attachmentId: " " }]) {
			const answer = await pluginToolHandler("uffici_download")?.(args, value);
			expect(answer?.text).toContain(DOWNLOAD_ARGUMENTS_SENTENCE);
		}
		expect(sent).toEqual([]);
		const byId = await pluginToolHandler("uffici_download")?.({ attachmentId: "att1" }, value);
		await pluginToolHandler("uffici_download")?.({ filesPath: "/Reports/q4.pdf" }, value);
		expect(sent.map((call) => call.payload)).toEqual([
			{ attachmentId: "att1" },
			{ path: "/Reports/q4.pdf" },
		]);
		expect(JSON.parse(byId?.text ?? "")).toEqual({
			localPath: "att1-report.pdf",
			size: 9,
			contentType: "application/pdf",
		});
	});

	it("refuses a Files path through a reserved name before the call, and nothing is sent", async () => {
		register();
		const { value, sent } = context(() => ok({ localPath: "x", size: 1, contentType: "a/b" }));
		const answer = await pluginToolHandler("uffici_download")?.(
			{ filesPath: "/p/.git/config" },
			value,
		);
		expect(answer?.text).toContain(RESERVED_NAME_SENTENCE);
		expect(sent).toEqual([]);
	});

	it("prepares the folder and refuses when the file landed under a reserved name", async () => {
		register();
		const { value } = context(() =>
			ok({ localPath: "files/.git/HEAD", size: 1, contentType: "a/b" }),
		);
		const answer = await pluginToolHandler("uffici_download")?.({ filesPath: "/p/HEAD" }, value);
		expect(answer?.text).toContain(RESERVED_NAME_SENTENCE);
		expect(prepared).toEqual([folder]);
		const failed = context(() => ({
			ok: false,
			error: { class: "not_permitted", instruction: "NOT YOURS." },
		}));
		expect(
			(await pluginToolHandler("uffici_download")?.({ attachmentId: "a" }, failed.value))?.text,
		).toContain("NOT YOURS.");
		const shapeless = context(() => ok({ size: 1 }));
		expect(
			(await pluginToolHandler("uffici_download")?.({ attachmentId: "a" }, shapeless.value))?.text,
		).toContain("malformed_payload");
	});
});

describe("the prefetch listing", () => {
	const attachment = (id: string, extra: Record<string, unknown> = {}) => ({
		id,
		name: `${id}.pdf`,
		ref: `ref-${id}`,
		...extra,
	});
	const brief = (attachments: unknown[]) => ({
		delta: [{ kind: "message", text: "see", author: { type: "member" }, attachments }],
	});

	it("lists a prefetched file by path, name and size, names the rest with their ids, and one under a reserved name as never fetchable", async () => {
		writeFileSync(join(folder, "a-a.pdf"), "12345");
		const part = await attachmentsPart(
			brief([
				attachment("a", { localPath: "a-a.pdf" }),
				attachment("b", { prefetchError: { class: "over_budget" } }),
				attachment("c", { localPath: "c-c.pdf" }),
				attachment("d", { localPath: ".git/d.pdf" }),
			]),
			folder,
			NAMES,
		);
		expect(part).toEqual({
			kind: "attachments",
			files: [{ path: "a-a.pdf", name: "a.pdf", size: 5 }],
			notFetched: [
				{ id: "b", name: "b.pdf" },
				{ id: "c", name: "c.pdf" },
			],
			withheld: [{ id: "d", name: "d.pdf" }],
		});
	});

	it("names at most MAX_NAMED files in all, and counts the rest", async () => {
		const many = Array.from({ length: MAX_NAMED + 7 }, (_, index) =>
			attachment(`m${index}`, { prefetchError: { class: "over_budget" } }),
		);
		const part = (await attachmentsPart(brief(many), folder, NAMES)) as unknown as {
			notFetched: unknown[];
			more: number;
		};
		expect(part.notFetched).toHaveLength(MAX_NAMED);
		expect(part.more).toBe(7);
		const text = framePrompt([part as never])
			.map((block) => block.text)
			.join("\n");
		expect(text).toContain(filesMoreLine(7));
		expect(text.match(/attachmentId m/g)).toHaveLength(MAX_NAMED);
	});

	it("lists at most 20, names the ones past the bound, and clips a long name", async () => {
		const many: Record<string, unknown>[] = Array.from({ length: MAX_LISTED + 1 }, (_, index) => {
			writeFileSync(join(folder, `f${index}`), "x");
			return attachment(`f${index}`, { localPath: `f${index}` });
		});
		many.push({ id: "long", name: "n".repeat(300), ref: "r", localPath: "f0" });
		const part = (await attachmentsPart(brief(many), folder, NAMES)) as unknown as {
			files: unknown[];
			notFetched: { id: string; name: string }[];
		};
		expect(part.files).toHaveLength(MAX_LISTED);
		expect(part.notFetched.map((file) => file.id)).toEqual(["f20", "long"]);
		expect(part.notFetched[1]?.name).toHaveLength(255);
		expect(await attachmentsPart({ delta: [{ kind: "message" }] }, folder, NAMES)).toBeUndefined();
	});
});
