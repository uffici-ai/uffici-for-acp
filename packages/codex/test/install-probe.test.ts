import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
	differences,
	offlineCandidates,
	probeInstall,
	REGISTRY_EXIT,
	snapshot,
} from "../dev/install-probe.ts";
import { PROGRAM_HASH_FILE, programPath } from "../src/program.ts";
import { INSTALL_EXIT } from "../src/steps/install.ts";

const made: string[] = [];
afterEach(() => {
	for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("the install probe (#3261 requirement 3)", () => {
	it("judges the offline install by the step's own registry exit", () => {
		expect(REGISTRY_EXIT).toBe(INSTALL_EXIT.registry);
	});

	it("names every file a second run added, removed or changed, and a moved link", () => {
		const dir = mkdtempSync(join(tmpdir(), "install-probe-"));
		made.push(dir);
		mkdirSync(join(dir, "a"));
		writeFileSync(join(dir, "a", "kept"), "same");
		writeFileSync(join(dir, "a", "changed"), "one");
		writeFileSync(join(dir, "gone"), "x");
		symlinkSync("a/kept", join(dir, "link"));
		const before = snapshot(dir);
		expect(before.size).toBe(4);
		expect(differences(before, snapshot(dir))).toEqual([]);
		writeFileSync(join(dir, "a", "changed"), "two");
		rmSync(join(dir, "gone"));
		writeFileSync(join(dir, "a", "new"), "n");
		rmSync(join(dir, "link"));
		symlinkSync("a/new", join(dir, "link"));
		expect(differences(before, snapshot(dir)).sort()).toEqual([
			"added a/new",
			"changed a/changed",
			"changed link",
			"removed gone",
		]);
	});

	it("cuts the network unprivileged first, and through sudo runs the step back as the user", () => {
		const [own, sudo] = offlineCandidates(1001, 118);
		expect(own).toEqual(["unshare", "--user", "--map-root-user", "--net", "--"]);
		expect(sudo?.slice(0, 2)).toEqual(["sudo", "-n"]);
		expect(sudo).toContain("--reuid=1001");
		expect(sudo).toContain("--regid=118");
		expect(sudo?.at(-1)).toBe("--");
	});

	it("counts a contact the SECOND install made with the planted registry", async () => {
		const staged = mkdtempSync(join(tmpdir(), "install-probe-staged-"));
		made.push(staged);
		const program = relative(staged, programPath(staged));
		const adapter = join("node_modules", "@agentclientprotocol", "codex-acp", "package.json");
		// A stand-in install: the first run lays out what the real one brings; the second
		// changes nothing on disk and asks the registry it was handed, as a leak would.
		writeFileSync(
			join(staged, "install.js"),
			[
				'import { createHash } from "node:crypto";',
				'import { existsSync, mkdirSync, writeFileSync } from "node:fs";',
				'import { dirname, join } from "node:path";',
				"const here = import.meta.dirname;",
				'const flag = join(here, ".installed");',
				"if (existsSync(flag)) {",
				"	await fetch(process.env.npm_config_registry).catch(() => undefined);",
				"	process.exit(0);",
				"}",
				`const program = join(here, ${JSON.stringify(program)});`,
				"mkdirSync(dirname(program), { recursive: true });",
				'writeFileSync(program, "program");',
				`writeFileSync(join(here, ${JSON.stringify(PROGRAM_HASH_FILE)}), createHash("sha256").update("program").digest("hex") + "\\n");`,
				`const adapter = join(here, ${JSON.stringify(adapter)});`,
				"mkdirSync(dirname(adapter), { recursive: true });",
				'writeFileSync(adapter, "{}");',
				'writeFileSync(flag, "");',
				"",
			].join("\n"),
		);
		expect(await probeInstall({ staged, offline: false })).toEqual([
			"the planted registry was contacted 1 time(s)",
		]);
	});
});
