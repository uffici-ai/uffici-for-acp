/**
 * The folder walk when the agent changes the folder while it runs: an entry gone between
 * the listing and its look is skipped, a folder gone before its listing holds nothing,
 * and any other failure is not swallowed.
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

const failures = vi.hoisted(() => ({
	lstat: new Map<string, string>(),
	readdir: new Map<string, string>(),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
	const real = await importOriginal<typeof import("node:fs/promises")>();
	const fail = (code: string) => Object.assign(new Error(code), { code });
	return {
		...real,
		lstat: async (path: string) => {
			const code = failures.lstat.get(path);
			if (code !== undefined) throw fail(code);
			return real.lstat(path);
		},
		readdir: async (path: string) => {
			const code = failures.readdir.get(path);
			if (code !== undefined) throw fail(code);
			return real.readdir(path);
		},
	};
});

const { prepareFolder } = await import("../src/folder.ts");

const dirs: string[] = [];
afterEach(() => {
	failures.lstat.clear();
	failures.readdir.clear();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function folder(): string {
	// The walk keys on the real path; macOS's temporary folder is a link (#4107).
	const root = realpathSync(mkdtempSync(join(tmpdir(), "grok-race-")));
	dirs.push(root);
	mkdirSync(join(root, "a", ".git"), { recursive: true });
	mkdirSync(join(root, "b"));
	return root;
}

describe("preparing a folder the agent changes meanwhile", () => {
	it("skips an entry gone before its look and a folder gone before its listing", async () => {
		const root = folder();
		failures.lstat.set(join(root, "b"), "ENOENT");
		failures.readdir.set(join(root, "a"), "ENOENT");
		expect(await prepareFolder(root)).toEqual({ removed: 0 });
	});

	it("passes on any other failure", async () => {
		const root = folder();
		failures.lstat.set(join(root, "b"), "EIO");
		await expect(prepareFolder(root)).rejects.toMatchObject({ code: "EIO" });
		failures.lstat.clear();
		failures.readdir.set(join(root, "a"), "EACCES");
		await expect(prepareFolder(root)).rejects.toMatchObject({ code: "EACCES" });
	});
});
