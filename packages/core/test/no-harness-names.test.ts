/**
 * The core names no harness and no vendor: every harness's knowledge lives in its
 * own package, so the core can serve the next one unchanged.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const SRC = fileURLToPath(new URL("../src", import.meta.url));

/** The words the core never spells, in any case. */
export const FORBIDDEN_WORDS = ["claude", "codex", "anthropic", "openai", "chatgpt"] as const;

/** Every file under `dir`, relative to it. */
function filesUnder(dir: string): string[] {
	return readdirSync(dir, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => relative(dir, join(entry.parentPath, entry.name)))
		.sort();
}

/** Every `file:line names <word>` in the text of `files`. */
export function harnessNameOffences(files: Readonly<Record<string, string>>): string[] {
	const offences: string[] = [];
	for (const [file, text] of Object.entries(files)) {
		text.split("\n").forEach((line, index) => {
			const lower = line.toLowerCase();
			for (const word of FORBIDDEN_WORDS) {
				if (lower.includes(word)) offences.push(`${file}:${index + 1} names ${word}`);
			}
		});
	}
	return offences;
}

describe("the core names no harness and no vendor", () => {
	it("reads every file under the core's src, at least five (non-vacuity)", () => {
		expect(filesUnder(SRC).length).toBeGreaterThanOrEqual(5);
		expect(filesUnder(SRC)).toContain("harness-package.ts");
	});

	it("finds none of the five words in any of them", () => {
		const files = Object.fromEntries(
			filesUnder(SRC).map((file) => [file, readFileSync(join(SRC, file), "utf8")]),
		);
		expect(harnessNameOffences(files)).toEqual([]);
	});

	it.each(FORBIDDEN_WORDS)("fails a file that names %s, in any case", (word) => {
		const planted = `// mirrors ${word.toUpperCase()}'s layout\n`;
		expect(harnessNameOffences({ "planted.ts": planted })).toEqual([`planted.ts:1 names ${word}`]);
	});
});
