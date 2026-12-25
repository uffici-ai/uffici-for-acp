/** The Codex package's own log rules (#3421): the credential store's paths and email shapes. */

import { existsSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
	CREDENTIAL_PATH_MARK,
	codexLogRules,
	EMAIL_MARK,
	SHIP_KIND_STDERR,
} from "../src/log-rules.ts";

const HOME = "/home/agent/.uffici/codex-home";

describe("codexLogRules", () => {
	it("🔴 removes a credential-store path and an email address from a harness line and its attributes", () => {
		const rule = codexLogRules(HOME);
		const out = rule({
			source: "harness",
			level: "info",
			message: `read ${HOME}/auth.json for person@example.com`,
			attrs: { file: `"${HOME}/auth.json"`, count: 2 },
		});
		expect(out).toEqual({
			source: "harness",
			level: "info",
			message: `read ${CREDENTIAL_PATH_MARK} for ${EMAIL_MARK}`,
			attrs: { file: `"${CREDENTIAL_PATH_MARK}"`, count: 2 },
		});
		expect(JSON.stringify(out)).not.toContain("auth.json");
		expect(JSON.stringify(out)).not.toContain("@example.com");
	});

	it("leaves a line naming neither alone, and still removes an email before any start", () => {
		const line = { source: "plugin", level: "warn", message: "the adapter restarted" };
		expect(codexLogRules(HOME)(line)).toEqual(line);
		expect(codexLogRules("")({ source: "harness", message: "a@b.co said" })).toEqual({
			source: "harness",
			message: `${EMAIL_MARK} said`,
		});
	});

	it("🔴 drops every harness line once the stderr switch is off, and keeps the plugin's", () => {
		const off = codexLogRules(HOME, false);
		expect(off({ source: "harness", level: "info", message: "anything" })).toBeNull();
		expect(off({ source: "plugin", level: "info", message: "kept" })).toEqual({
			source: "plugin",
			level: "info",
			message: "kept",
		});
		// The release ships the harness's stderr until #3422's judgement says otherwise.
		expect(SHIP_KIND_STDERR).toBe(true);
	});

	it("removes the store's path as spelled on disk, when the home was typed in another case", (context) => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "log-rules-")));
		const real = join(root, "codex-home");
		mkdirSync(real);
		const typed = join(root, "Codex-Home");
		if (!existsSync(typed)) return context.skip();
		expect(codexLogRules(typed)({ source: "harness", message: `${real}/auth.json` })).toEqual({
			source: "harness",
			message: CREDENTIAL_PATH_MARK,
		});
	});

	it("removes the store's path by its real spelling too, when a link stands on the way", () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "log-rules-")));
		const real = join(root, "real-home");
		mkdirSync(real);
		const linked = join(root, "linked-home");
		symlinkSync(real, linked);
		const rule = codexLogRules(linked);
		expect(rule({ source: "harness", message: `${real}/auth.json and ${linked}/x` })).toEqual({
			source: "harness",
			message: `${CREDENTIAL_PATH_MARK} and ${CREDENTIAL_PATH_MARK}`,
		});
	});
});
