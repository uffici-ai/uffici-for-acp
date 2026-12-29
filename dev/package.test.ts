/** The release's packaging: what an archive holds, the version it carries, and what it refuses. */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { SANDBOX_SENTENCES } from "../packages/codex/src/sandbox-check.ts";
import { ASSET_ENTRIES } from "./asset-entries.ts";
import { buildAll, ROOT, stagedDir } from "./build.ts";
import {
	assetName,
	CHECKSUMS_FILE,
	PackageRefusal,
	packageRelease,
	releasedManifest,
	versionOfTag,
} from "./package.ts";

let built: string;
beforeAll(async () => {
	built = mkdtempSync(join(tmpdir(), "acp-package-"));
	await buildAll(built);
}, 120_000);
afterAll(() => rmSync(built, { recursive: true, force: true }));

/** A copy of the build's output, for a case that plants something in it. */
function copyOfBuild(): string {
	const out = mkdtempSync(join(tmpdir(), "acp-package-copy-"));
	cpSync(built, out, { recursive: true });
	return out;
}

function tarList(archive: string): string[] {
	const run = spawnSync("tar", ["-tzf", archive], { encoding: "utf8" });
	expect(run.status).toBe(0);
	return run.stdout.split("\n").filter((line) => line !== "");
}

function tarRead(archive: string, entry: string): string {
	const run = spawnSync("tar", ["-xzOf", archive, entry], { encoding: "utf8" });
	expect(run.status).toBe(0);
	return run.stdout;
}

describe("a release tag", () => {
	it("names the version, a prerelease part included", () => {
		expect(versionOfTag("v0.31.0")).toBe("0.31.0");
		expect(versionOfTag("v0.31.0-dev.12")).toBe("0.31.0-dev.12");
		expect(versionOfTag("v1.0.0-rc.1")).toBe("1.0.0-rc.1");
	});

	it("refuses anything that is not one", () => {
		for (const tag of [
			"",
			"0.31.0",
			"v0.31",
			"main",
			"v0.31.0/x",
			"v1.0.0-.",
			"v1.0.0--",
			"v1.0.0-rc..1",
			`v1.0.0-${"x".repeat(64)}`,
		]) {
			expect(() => versionOfTag(tag)).toThrow(PackageRefusal);
		}
	});
});

describe("the packaged release", () => {
	let release: string;
	let files: string[];
	beforeAll(() => {
		release = mkdtempSync(join(tmpdir(), "acp-release-out-"));
		files = packageRelease("v0.31.0-dev.12", { out: built, release });
	});
	afterAll(() => rmSync(release, { recursive: true, force: true }));

	it("writes one archive per harness and the checksum list, nothing else", () => {
		expect(files).toEqual([
			assetName("codex"),
			assetName("claude-code"),
			assetName("grok-build"),
			CHECKSUMS_FILE,
		]);
		expect(assetName("codex")).toBe("uffici-for-acp-codex.tar.gz");
		expect(assetName("claude-code")).toBe("uffici-for-acp-claude-code.tar.gz");
	});

	it("holds one top-level directory named for the asset, with exactly ASSET_ENTRIES in it", () => {
		const entries = tarList(join(release, assetName("codex")));
		const top = new Set(entries.map((entry) => entry.split("/")[0]));
		expect([...top]).toEqual(["uffici-for-acp-codex"]);
		const inside = entries
			.map((entry) => entry.replace(/^uffici-for-acp-codex\/?/, ""))
			.filter((entry) => entry !== "");
		expect(inside.sort()).toEqual([...(ASSET_ENTRIES.codex ?? [])].sort());
	});

	it("🔴 ships the sandbox's preparation script, byte for byte, and the sandbox sentence names it (#3526)", () => {
		expect(
			tarRead(join(release, assetName("codex")), "uffici-for-acp-codex/prepare-linux-sandbox.sh"),
		).toBe(readFileSync(join(ROOT, "dev", "prepare-linux-sandbox.sh"), "utf8"));
		const manifest = JSON.parse(
			readFileSync(join(ROOT, "packages", "codex", "uffici-plugin.json"), "utf8"),
		) as {
			preflight: { failures: Record<string, string> };
			install: { command: string[]; failures?: Record<string, string> }[];
		};
		expect(SANDBOX_SENTENCES.cannot_start).toContain(
			"prepare-linux-sandbox.sh, in this plugin's release archive",
		);
		expect(manifest.preflight.failures["21"]).toBe(SANDBOX_SENTENCES.cannot_start);
		const check = manifest.install.find((step) =>
			step.command.some((arg) => arg.endsWith("sandbox-check.js")),
		);
		expect(check?.failures?.["21"]).toBe(SANDBOX_SENTENCES.cannot_start);
	});

	it("stamps the tag's version into the archive's manifest and leaves the build's own copy alone", () => {
		const manifest = JSON.parse(
			tarRead(join(release, assetName("codex")), "uffici-for-acp-codex/uffici-plugin.json"),
		) as { version: string; harness: string };
		expect(manifest).toMatchObject({ version: "0.31.0-dev.12", harness: "codex" });
		const staged = JSON.parse(
			readFileSync(join(stagedDir(built, "codex"), "uffici-plugin.json"), "utf8"),
		) as { version: string };
		expect(staged.version).toBe("0.0.0");
		// Everything else in the manifest is the tracked file's.
		const tracked = JSON.parse(
			readFileSync(join(ROOT, "packages", "codex", "uffici-plugin.json"), "utf8"),
		) as Record<string, unknown>;
		expect({ ...manifest, version: "0.0.0" }).toEqual(tracked);
	});

	it("lists each archive's sha256 in sha256sum's format", () => {
		const lines = ["codex", "claude-code", "grok-build"].map((kind) => {
			const archive = assetName(kind);
			const sum = createHash("sha256")
				.update(readFileSync(join(release, archive)))
				.digest("hex");
			return `${sum}  ${archive}\n`;
		});
		expect(readFileSync(join(release, CHECKSUMS_FILE), "utf8")).toBe(lines.join(""));
	});
});

describe("what packaging refuses", () => {
	const outs: string[] = [];
	afterAll(() => {
		for (const out of outs) rmSync(out, { recursive: true, force: true });
	});
	function planted(change: (dir: string) => void): string {
		const out = copyOfBuild();
		outs.push(out);
		change(stagedDir(out, "codex"));
		return out;
	}
	function manifestEdit(edit: (manifest: Record<string, unknown>) => void) {
		return (dir: string) => {
			const file = join(dir, "uffici-plugin.json");
			const manifest = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
			edit(manifest);
			writeFileSync(file, JSON.stringify(manifest));
		};
	}
	function refusal(out: string): string {
		try {
			packageRelease("v1.0.0", { out, release: join(out, "release") });
		} catch (error) {
			expect(error).toBeInstanceOf(PackageRefusal);
			return (error as Error).message;
		}
		throw new Error("packaged what it should have refused");
	}

	it("a development program planted beside the asset's entries", () => {
		const out = planted((dir) => {
			mkdirSync(join(dir, "dev"));
			writeFileSync(join(dir, "dev", "e2e.js"), "");
		});
		expect(refusal(out)).toMatch(/extra dev/);
	});

	it("a listed entry missing", () => {
		const out = planted((dir) => rmSync(join(dir, "THIRD-PARTY-NOTICES.txt")));
		expect(refusal(out)).toMatch(/missing THIRD-PARTY-NOTICES\.txt/);
	});

	it("a link in place of an entry", () => {
		const out = planted((dir) => {
			rmSync(join(dir, "README.md"));
			symlinkSync("/etc/hosts", join(dir, "README.md"));
		});
		expect(refusal(out)).toMatch(/a link at README\.md/);
	});

	it("a manifest for another harness", () => {
		const out = planted(manifestEdit((m) => (m.harness = "other")));
		expect(refusal(out)).toMatch(/names the harness "other"/);
	});

	it("a manifest whose version is not the tracked placeholder", () => {
		const out = planted(manifestEdit((m) => (m.version = "9.9.9")));
		expect(refusal(out)).toMatch(/carries version "9\.9\.9"/);
	});

	it("a manifest carrying the development model address, or any undeclared run.env key", () => {
		const out = planted(
			manifestEdit((m) => {
				const run = m.run as { env: Record<string, string> };
				run.env = { ...run.env, ACP_DEV_MODEL_BASE_URL: "http://127.0.0.1:1" };
			}),
		);
		expect(refusal(out)).toMatch(/run\.env carries ACP_DEV_MODEL_BASE_URL/);
	});

	it("a bad tag, before anything is written", () => {
		expect(() => releasedManifest(stagedDir(built, "codex"), "codex", "1.0.0")).not.toThrow();
		expect(() => packageRelease("latest", { out: built, release: join(built, "nope") })).toThrow(
			PackageRefusal,
		);
		expect(existsSync(join(built, "nope"))).toBe(false);
	});

	it("leaves no work directory behind when archiving fails", () => {
		const out = planted(() => {});
		const before = readdirSync(tmpdir()).filter((name) => name.startsWith("acp-release-")).length;
		const release = join(out, "release");
		const saved = process.env.PATH;
		process.env.PATH = "/nonexistent";
		try {
			expect(() => packageRelease("v1.0.0", { out, release })).toThrow(PackageRefusal);
		} finally {
			process.env.PATH = saved;
		}
		const after = readdirSync(tmpdir()).filter((name) => name.startsWith("acp-release-")).length;
		expect(after).toBe(before);
	});
});

describe("the release workflow's command under plain node", () => {
	it("runs dev/package.ts with no TypeScript loader and refuses a bad tag by its own sentence", () => {
		// The workflow runs `node dev/package.ts "$TAG"`: Node strips types only, so one
		// module in the script's graph with a parameter property or an enum fails it
		// before a line runs. Vitest transpiles everything, so only a real spawn sees it.
		const run = spawnSync(process.execPath, ["dev/package.ts", "nope"], {
			cwd: ROOT,
			encoding: "utf8",
		});
		expect(run.stderr).not.toContain("ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX");
		expect(run.stderr).toContain('package: "nope" is not a release tag');
		expect(run.status).toBe(1);
	});
});

describe("the release workflow", () => {
	const workflow = readFileSync(join(ROOT, ".github", "workflows", "release.yml"), "utf8");

	it("packages with this script from the tag, and signs the checksum list it wrote", () => {
		expect(workflow).toContain('node dev/package.ts "$TAG"');
		expect(workflow).toContain(
			"cosign sign-blob --yes --bundle dist/release/checksums.txt.sigstore.json dist/release/checksums.txt",
		);
	});

	it("publishes exactly the archives, the list and its signature", () => {
		expect(workflow).toMatch(
			/gh release create [^\n]*\\\n\s+dist\/release\/\*\.tar\.gz dist\/release\/checksums\.txt dist\/release\/checksums\.txt\.sigstore\.json\n/,
		);
	});
});
