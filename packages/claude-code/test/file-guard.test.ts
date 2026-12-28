import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
	GUARDED_TOOLS,
	hookOutput,
	isInside,
	judge,
	NO_FOLDER_REASON,
	namedPaths,
	OUTSIDE_FOLDER_REASON,
	realOf,
} from "../src/file-guard.ts";

let root: string | undefined;
afterEach(() => {
	if (root !== undefined) rmSync(root, { recursive: true, force: true });
	root = undefined;
});

function folder(): { root: string; folder: string } {
	root = realpathSync(mkdtempSync(join(tmpdir(), "claude-guard-")));
	const work = join(root, "work");
	mkdirSync(work);
	return { root, folder: work };
}

const call = (input: Record<string, unknown>, tool = "Read") => ({
	tool_name: tool,
	tool_input: input,
});
const glob = (input: Record<string, unknown>) => call(input, "Glob");

describe("the file guard", () => {
	it("judges every file tool and no other", () => {
		expect([...GUARDED_TOOLS]).toEqual(["Read", "Write", "Edit", "Glob", "Grep", "NotebookEdit"]);
	});

	it("allows a path inside the folder, relative or absolute, existing or not", () => {
		const { folder: work } = folder();
		writeFileSync(join(work, "a.txt"), "a");
		expect(judge(call({ file_path: "a.txt" }), work)).toEqual({ decision: "allow" });
		expect(judge(call({ file_path: join(work, "a.txt") }), work)).toEqual({ decision: "allow" });
		expect(judge(call({ file_path: join(work, "new", "b.txt") }), work)).toEqual({
			decision: "allow",
		});
		expect(judge(call({ path: work }), work)).toEqual({ decision: "allow" });
	});

	it("allows a call that names no path: the folder itself", () => {
		const { folder: work } = folder();
		expect(judge(glob({ pattern: "**/*.ts" }), work)).toEqual({ decision: "allow" });
		expect(judge({ tool_input: "nonsense" }, work)).toEqual({ decision: "allow" });
		expect(judge(null, work)).toEqual({ decision: "allow" });
	});

	it("denies a path outside the folder, by climbing or by absolute path", () => {
		const { root: top, folder: work } = folder();
		const outside = { decision: "deny", reason: OUTSIDE_FOLDER_REASON };
		expect(judge(call({ file_path: "/etc/hostname" }), work)).toEqual(outside);
		expect(judge(call({ file_path: "../x.txt" }), work)).toEqual(outside);
		expect(judge(call({ notebook_path: join(top, "n.ipynb") }), work)).toEqual(outside);
		expect(judge(call({ path: "/" }), work)).toEqual(outside);
		expect(judge(call({ file_path: `${work}-sibling/a` }), work)).toEqual(outside);
	});

	it("denies a glob that is absolute or climbs out", () => {
		const { folder: work } = folder();
		const outside = { decision: "deny", reason: OUTSIDE_FOLDER_REASON };
		expect(judge(glob({ pattern: "/etc/*.conf" }), work)).toEqual(outside);
		expect(judge(glob({ pattern: "../**/*" }), work)).toEqual(outside);
		expect(judge(glob({ pattern: "/**" }), work)).toEqual(outside);
		expect(judge(glob({ pattern: "{..,a}/*" }), work)).toEqual(outside);
		expect(judge(glob({ pattern: "src/{a,..}/*" }), work)).toEqual(outside);
	});

	it("judges a glob's pattern as well as its path", () => {
		const { folder: work } = folder();
		const outside = { decision: "deny", reason: OUTSIDE_FOLDER_REASON };
		expect(judge(glob({ path: ".", pattern: "/home/u/**" }), work)).toEqual(outside);
		expect(judge(glob({ path: ".", pattern: "{..,a}/*" }), work)).toEqual(outside);
		expect(judge(glob({ path: ".", pattern: "src/**/*.ts" }), work)).toEqual({
			decision: "allow",
		});
	});

	it("reads a search's pattern as a regular expression, never a path", () => {
		const { folder: work } = folder();
		expect(judge(call({ pattern: "/api/users" }, "Grep"), work)).toEqual({ decision: "allow" });
		expect(judge(call({ pattern: "../x", path: "." }, "Grep"), work)).toEqual({
			decision: "allow",
		});
		expect(judge(call({ pattern: "x", path: "/etc" }, "Grep"), work)).toMatchObject({
			decision: "deny",
		});
	});

	it("denies a link that leads out of the folder", () => {
		const { root: top, folder: work } = folder();
		mkdirSync(join(top, "secret"));
		writeFileSync(join(top, "secret", "s.txt"), "s");
		symlinkSync(join(top, "secret"), join(work, "door"));
		expect(judge(call({ file_path: "door/s.txt" }), work)).toEqual({
			decision: "deny",
			reason: OUTSIDE_FOLDER_REASON,
		});
		expect(judge(call({ file_path: "door/new.txt" }), work)).toMatchObject({ decision: "deny" });
	});

	it("denies a write through a dangling link to a place outside the folder", () => {
		const { root: top, folder: work } = folder();
		symlinkSync(join(top, "not-yet", "x.service"), join(work, "note"));
		symlinkSync(join(top, "missing-dir"), join(work, "dir"));
		const outside = { decision: "deny", reason: OUTSIDE_FOLDER_REASON };
		expect(judge(call({ file_path: "note" }, "Write"), work)).toEqual(outside);
		expect(judge(call({ file_path: "dir/new.txt" }, "Write"), work)).toEqual(outside);
	});

	it("allows a dangling link whose target stays inside the folder, and refuses a loop", () => {
		const { folder: work } = folder();
		symlinkSync("later.txt", join(work, "soon"));
		expect(judge(call({ file_path: "soon" }, "Write"), work)).toEqual({ decision: "allow" });
		symlinkSync("loop-b", join(work, "loop-a"));
		symlinkSync("loop-a", join(work, "loop-b"));
		expect(judge(call({ file_path: "loop-a" }, "Write"), work)).toMatchObject({
			decision: "deny",
		});
	});

	it("🔴 follows a link BEFORE the `..` after it, as the kernel does", () => {
		const { root: top, folder: work } = folder();
		mkdirSync(join(top, "secret", "deep"), { recursive: true });
		writeFileSync(join(top, "secret", "x.service"), "s");
		const outside = { decision: "deny", reason: OUTSIDE_FOLDER_REASON };
		// door -> <outside>/secret/deep; note -> door/../x.service is <outside>/secret/x.service.
		symlinkSync(join(top, "secret", "deep"), join(work, "door"));
		symlinkSync("door/../x.service", join(work, "note"));
		expect(judge(call({ file_path: "note" }, "Write"), work)).toEqual(outside);
		expect(judge(call({ file_path: "note" }), work)).toEqual(outside);
		expect(judge(call({ file_path: "door/../x.service" }), work)).toEqual(outside);
		// A relative link inside a linked folder resolves from where the link REALLY is.
		symlinkSync("../x.service", join(top, "secret", "deep", "rel"));
		expect(judge(call({ file_path: "door/rel" }), work)).toEqual(outside);
		// A folder created on the way, then a link: still followed.
		expect(judge(call({ file_path: "new/../door/y" }, "Write"), work)).toEqual(outside);
		// Inside stays inside: a link up and back down, a `..` that never leaves.
		mkdirSync(join(work, "sub"));
		symlinkSync("../sub", join(work, "sub", "self"));
		expect(judge(call({ file_path: "sub/self/../a.txt" }), work)).toEqual({ decision: "allow" });
		expect(judge(call({ file_path: "sub/../b.txt" }), work)).toEqual({ decision: "allow" });
		expect(realOf(join(work, "note"))).toBe(join(top, "secret", "x.service"));
	});

	it("🔴 reads a backslash as part of a name, never a separator", () => {
		const { root: top, folder: work } = folder();
		writeFileSync(join(top, "key"), "k");
		symlinkSync(join(top, "key"), join(work, "x\\y"));
		const outside = { decision: "deny", reason: OUTSIDE_FOLDER_REASON };
		expect(judge(call({ file_path: "x\\y" }), work)).toEqual(outside);
		expect(judge(call({ file_path: "x\\y" }, "Write"), work)).toEqual(outside);
		mkdirSync(join(work, "x"));
		expect(judge(call({ file_path: "x\\z" }, "Write"), work)).toEqual({ decision: "allow" });
	});

	it("🔴 refuses a home-relative path, and one that leaves by either reading of `..`", () => {
		const { root: top, folder: work } = folder();
		const outside = { decision: "deny", reason: OUTSIDE_FOLDER_REASON };
		expect(judge(call({ path: "~/../claude-home/api-key" }, "Grep"), work)).toEqual(outside);
		expect(judge(call({ path: "~" }, "Glob"), work)).toEqual(outside);
		expect(judge(glob({ pattern: "~/x/*" }), work)).toEqual(outside);
		expect(judge(glob({ pattern: "~x/*" }), work)).toEqual({ decision: "allow" });
		expect(judge(call({ file_path: "~x/a" }), work)).toEqual({ decision: "allow" });
		// door -> a/b/c: inside by the kernel's reading, above the folder by the text's.
		mkdirSync(join(work, "a", "b", "c"), { recursive: true });
		symlinkSync("a/b/c", join(work, "door"));
		expect(judge(call({ path: "door/../../../x" }, "Grep"), work)).toEqual(outside);
		expect(judge(call({ path: "door/../y" }, "Grep"), work)).toEqual({ decision: "allow" });
		expect(top).not.toBe(work);
	});

	it("denies an absolute glob that climbs, whatever its prefix", () => {
		const { folder: work } = folder();
		const outside = { decision: "deny", reason: OUTSIDE_FOLDER_REASON };
		expect(judge(glob({ pattern: `${work}/*/../../**` }), work)).toEqual(outside);
		expect(judge(glob({ pattern: `${work}/a/{..,x}/{..,x}/*` }), work)).toEqual(outside);
		expect(judge(glob({ pattern: `${work}/src/**/*.ts` }), work)).toEqual({ decision: "allow" });
	});

	it("allows a folder reached through a link to it", () => {
		const { root: top, folder: work } = folder();
		const alias = join(top, "alias");
		symlinkSync(work, alias);
		expect(judge(call({ file_path: "a.txt" }), alias)).toEqual({ decision: "allow" });
	});

	it("denies everything when the folder is unknown", () => {
		const denied = { decision: "deny", reason: NO_FOLDER_REASON };
		expect(judge(call({ file_path: "a" }), undefined)).toEqual(denied);
		expect(judge(call({ file_path: "a" }), "")).toEqual(denied);
		expect(judge(call({ file_path: "a" }), "relative/dir")).toEqual(denied);
	});

	it("names every path the call carries", () => {
		expect(namedPaths("Read", { file_path: "a", path: "b" })).toEqual(["a", "b"]);
		expect(namedPaths("Read", { file_path: "", path: "b" })).toEqual(["b"]);
		expect(namedPaths("Read", { path: 3 })).toEqual([]);
		expect(namedPaths("Glob", { pattern: "/a/b*/c" })).toEqual(["/a"]);
		expect(namedPaths("Glob", { pattern: "/" })).toEqual(["/"]);
		expect(namedPaths("Glob", { pattern: "src/*.ts" })).toEqual([]);
		expect(namedPaths("Glob", { pattern: "x/{..}/y" })).toEqual([".."]);
		expect(namedPaths("Grep", { pattern: "/a/b" })).toEqual([]);
	});

	it("resolves a path no part of which exists to itself", () => {
		expect(realOf("/definitely-not-here/x/y")).toBe("/definitely-not-here/x/y");
	});

	it("compares whole segments", () => {
		expect(isInside("/a/b", "/a/b")).toBe(true);
		expect(isInside("/a/b/c", "/a/b")).toBe(true);
		expect(isInside("/a/bc", "/a/b")).toBe(false);
		expect(isInside("/a/b/c", "/a/b/")).toBe(true);
	});

	it("answers in the program's PreToolUse shape", () => {
		expect(JSON.parse(hookOutput({ decision: "allow" }))).toEqual({
			hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" },
		});
		expect(JSON.parse(hookOutput({ decision: "deny", reason: "no" }))).toEqual({
			hookSpecificOutput: {
				hookEventName: "PreToolUse",
				permissionDecision: "deny",
				permissionDecisionReason: "no",
			},
		});
	});
});
