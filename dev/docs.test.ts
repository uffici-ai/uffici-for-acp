/** Every relative link in this project's Markdown resolves to a file in it. */

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";

import { describe, expect, it } from "vitest";

import { ROOT } from "./build.ts";

const SKIPPED = new Set(["node_modules", "dist", "coverage", ".git"]);

function markdownFiles(dir: string): string[] {
	const files: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (SKIPPED.has(entry.name)) continue;
		const path = join(dir, entry.name);
		if (entry.isDirectory()) files.push(...markdownFiles(path));
		else if (entry.name.endsWith(".md")) files.push(path);
	}
	return files;
}

/** Every `file: target` whose relative link resolves to nothing. */
function brokenLinks(files: readonly string[]): string[] {
	const broken: string[] = [];
	for (const file of files) {
		const text = readFileSync(file, "utf8");
		for (const [, target] of text.matchAll(/\]\(([^)\s]+)\)/g)) {
			if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("#")) continue;
			const path = target.split("#")[0] as string;
			if (!existsSync(join(dirname(file), path))) broken.push(`${relative(ROOT, file)}: ${target}`);
		}
	}
	return broken;
}

describe("the documentation's links", () => {
	it("reads the project's Markdown (non-vacuity)", () => {
		const files = markdownFiles(ROOT).map((file) => relative(ROOT, file));
		expect(files).toEqual(expect.arrayContaining(["README.md", "CLAUDE.md", "SECURITY.md"]));
	});

	it("resolves every relative link", () => {
		expect(brokenLinks(markdownFiles(ROOT))).toEqual([]);
	});

	it("names a link that resolves to nothing", () => {
		const dir = mkdtempSync(join(tmpdir(), "acp-docs-"));
		try {
			const file = join(dir, "page.md");
			writeFileSync(file, "[ok](page.md) [web](https://example.com) [gone](missing.md#part)\n");
			expect(brokenLinks([file])).toEqual([`${relative(ROOT, file)}: missing.md#part`]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
