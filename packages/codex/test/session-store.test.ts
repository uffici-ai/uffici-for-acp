/**
 * The instance's session store (#3388 requirement 6, #3427): removing one session removes
 * the whole store — every listed name, each database's WAL, shared memory and journal,
 * `archived_sessions/` included — and never the sign-in file or the configuration.
 */

import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { HOME_OWN_NAMES } from "../src/drift.ts";
import { homePaths } from "../src/home.ts";
import { codexPackage } from "../src/index.ts";
import { SESSION_STORE_NAMES, sessionStorePaths } from "../src/session-store.ts";

const made: string[] = [];
afterEach(() => {
	for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function instance() {
	const home = mkdtempSync(join(tmpdir(), "uffici-store-"));
	made.push(home);
	return { home, dataDir: join(home, "data"), machine: { os: "linux", arch: "arm64" } } as never;
}

/** Every file under `dir`, recursively, with its text. */
function files(dir: string): [string, string][] {
	const out: [string, string][] = [];
	for (const name of readdirSync(dir)) {
		const path = join(dir, name);
		if (statSync(path).isDirectory()) out.push(...files(path));
		else out.push([path, readFileSync(path, "utf8")]);
	}
	return out;
}

/** A Codex home holding two sessions' canaries in every store entry, and a sign-in. */
function seed(codexHome: string): void {
	mkdirSync(codexHome, { recursive: true });
	for (const path of sessionStorePaths(codexHome)) {
		const name = path.slice(codexHome.length + 1);
		if (name.includes(".") || name.endsWith("-wal")) {
			writeFileSync(path, "canary-one canary-two");
		} else {
			mkdirSync(join(path, "2026", "12"), { recursive: true });
			writeFileSync(join(path, "2026", "12", "rollout.jsonl"), "canary-one");
			writeFileSync(join(path, "other.jsonl"), "canary-two");
		}
	}
	writeFileSync(join(codexHome, "auth.json"), "sign-in");
	writeFileSync(join(codexHome, "config.toml"), "model = 'x'");
}

describe("the session store", () => {
	it("lists only names Codex itself keeps, never the sign-in file", () => {
		for (const name of SESSION_STORE_NAMES) expect(HOME_OWN_NAMES).toContain(name);
		expect(SESSION_STORE_NAMES).not.toContain("auth.json");
		expect(SESSION_STORE_NAMES).toContain("archived_sessions");
	});

	it("removes the whole store, sidecars included, and keeps the sign-in and the configuration", async () => {
		const at = instance();
		const { codexHome } = homePaths(at);
		seed(codexHome);
		await codexPackage.removeSession("session-1", at);
		for (const [path, text] of files(codexHome)) {
			expect(text, path).not.toMatch(/canary/);
		}
		for (const path of sessionStorePaths(codexHome)) expect(existsSync(path), path).toBe(false);
		expect(readFileSync(join(codexHome, "auth.json"), "utf8")).toBe("sign-in");
		expect(readFileSync(join(codexHome, "config.toml"), "utf8")).toBe("model = 'x'");
		// Nothing left to remove: a second call succeeds.
		await codexPackage.removeSession("session-1", at);
	});

	it("removes a link in the store's place, never what it points at", async () => {
		const at = instance();
		const { codexHome } = homePaths(at);
		mkdirSync(codexHome, { recursive: true });
		const outside = mkdtempSync(join(tmpdir(), "uffici-outside-"));
		made.push(outside);
		writeFileSync(join(outside, "keep.txt"), "keep");
		symlinkSync(outside, join(codexHome, "sessions"));
		await codexPackage.removeSession("session-1", at);
		expect(existsSync(join(codexHome, "sessions"))).toBe(false);
		expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("keep");
	});
});
