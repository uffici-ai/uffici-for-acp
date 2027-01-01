import * as fs from "node:fs";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const refusals = vi.hoisted(() => ({ codes: [] as string[] }));

vi.mock("node:fs", async (original) => {
	const real = await original<typeof import("node:fs")>();
	return {
		...real,
		rmSync: (path: fs.PathLike, options?: fs.RmOptions) => {
			const code = options?.recursive === true ? refusals.codes.shift() : undefined;
			if (code !== undefined) throw Object.assign(new Error(code), { code });
			real.rmSync(path, options);
		},
	};
});

const { removeTree } = await import("../src/conversation-home.ts");

afterEach(() => {
	refusals.codes = [];
});

function tree(): string {
	const root = mkdtempSync(join(tmpdir(), "remove-tree-"));
	mkdirSync(join(root, "a", "b"), { recursive: true });
	writeFileSync(join(root, "a", "b", "f"), "x");
	return root;
}

describe("removeTree", () => {
	it("does nothing for a path that is not there", () => {
		expect(() => removeTree(join(tmpdir(), "remove-tree-absent-folder"))).not.toThrow();
	});

	it("removes a link itself and never what it points at", () => {
		const root = tree();
		const link = join(tmpdir(), `remove-tree-link-${process.pid}`);
		symlinkSync(join(root, "a"), link);
		removeTree(link);
		expect(fs.existsSync(link)).toBe(false);
		expect(fs.existsSync(join(root, "a", "b", "f"))).toBe(true);
		removeTree(root);
	});

	it("opens every folder and removes again when the first remove is refused", () => {
		// Linux refuses with EACCES or EPERM, macOS with ENOTEMPTY (#4107).
		for (const code of ["EACCES", "EPERM", "ENOTEMPTY"]) {
			const root = tree();
			refusals.codes = [code];
			removeTree(root);
			expect(fs.existsSync(root)).toBe(false);
		}
	});

	it("passes on any other failure", () => {
		const root = tree();
		refusals.codes = ["EBUSY"];
		expect(() => removeTree(root)).toThrow("EBUSY");
		removeTree(root);
		expect(fs.existsSync(root)).toBe(false);
	});
});
