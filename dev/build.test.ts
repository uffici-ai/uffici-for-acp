/** The build's output: the staged asset, its notice, and a core that builds alone. */

import { spawnSync } from "node:child_process";
import {
	cpSync,
	existsSync,
	lstatSync,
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

import type { Metafile } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ASSET_ENTRIES } from "./asset-entries.ts";
import {
	buildAll,
	bundle,
	bundledPackages,
	metafilePath,
	noticeOffences,
	packageLicense,
	packageVersion,
	ROOT,
	stagedDir,
} from "./build.ts";

/** Every way `dir` differs from the asset's list: a missing entry, an extra one, a link. */
function stagedEntryOffences(dir: string, kind: string): string[] {
	const expected = ASSET_ENTRIES[kind] ?? [];
	const present = readdirSync(dir);
	return [
		...expected.filter((name) => !present.includes(name)).map((name) => `missing ${name}`),
		...present.filter((name) => !expected.includes(name)).map((name) => `extra ${name}`),
		...present
			.filter((name) => lstatSync(join(dir, name)).isSymbolicLink())
			.map((name) => `symlink ${name}`),
	];
}

let out: string;
beforeAll(async () => {
	out = mkdtempSync(join(tmpdir(), "acp-build-"));
	await buildAll(out);
}, 120_000);
afterAll(() => rmSync(out, { recursive: true, force: true }));

describe("the staged asset", () => {
	it("holds exactly ASSET_ENTRIES for every kind", () => {
		expect(Object.keys(ASSET_ENTRIES)).toEqual(["codex", "claude-code", "grok-build"]);
		for (const kind of Object.keys(ASSET_ENTRIES)) {
			expect(stagedEntryOffences(stagedDir(out, kind), kind)).toEqual([]);
		}
	});

	it("fails on a missing entry, on an extra one and on a link", () => {
		const dir = mkdtempSync(join(tmpdir(), "acp-stage-"));
		try {
			cpSync(stagedDir(out, "codex"), dir, { recursive: true });
			rmSync(join(dir, "README.md"));
			writeFileSync(join(dir, "stray.txt"), "");
			symlinkSync("index.js", join(dir, "linked.js"));
			mkdirSync(join(dir, "node_modules"));
			expect(stagedEntryOffences(dir, "codex")).toEqual([
				"missing README.md",
				"extra linked.js",
				"extra node_modules",
				"extra stray.txt",
				"symlink linked.js",
			]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("stages the install manifest byte for byte, with no workspace specifier", () => {
		const staged = readFileSync(join(stagedDir(out, "codex"), "package.json"));
		expect(
			staged.equals(readFileSync(join(ROOT, "packages", "codex", "install", "package.json"))),
		).toBe(true);
		expect(staged.toString()).not.toContain("workspace:");
	});

	it("stages the child's notice unchanged as the third-party notices", () => {
		expect(readFileSync(join(stagedDir(out, "codex"), "THIRD-PARTY-NOTICES.txt"), "utf8")).toBe(
			readFileSync(join(ROOT, "NOTICE"), "utf8"),
		);
	});

	it("stages the install lock and the empty package-manager configuration byte for byte", () => {
		for (const [staged, source] of [
			["package-lock.json", "package-lock.json"],
			["npmrc", "npmrc"],
		] as const) {
			expect(
				readFileSync(join(stagedDir(out, "codex"), staged)).equals(
					readFileSync(join(ROOT, "packages", "codex", "install", source)),
				),
			).toBe(true);
		}
		expect(readFileSync(join(stagedDir(out, "codex"), "npmrc"), "utf8")).toBe("");
	});

	it("bundles the three install-time steps as programs that run with nothing installed", () => {
		const run = (name: string, args: string[] = []) =>
			spawnSync(process.execPath, [join(stagedDir(out, "codex"), name), ...args], {
				env: { PATH: process.env.PATH },
				encoding: "utf8",
			});
		const preflight = run("preflight.js");
		// 0 here, a missing sandbox prerequisite, or a system Codex is not offered on: never a crash.
		expect([0, 21, 23, 24]).toContain(preflight.status);
		expect(preflight.stdout).toBe("");
		expect(preflight.stderr).toBe("");
		expect(run("install.js").status).toBe(2);
		expect(run("sandbox-check.js", ["/only-one"]).status).toBe(2);
	});

	it("bundles a program that starts and, with no companion, exits non-zero naming the socket", () => {
		const run = spawnSync(process.execPath, [join(stagedDir(out, "codex"), "index.js")], {
			env: { PATH: process.env.PATH },
			encoding: "utf8",
		});
		expect(run.status).toBe(2);
		expect(run.stderr.trim().split("\n")).toHaveLength(1);
		expect(run.stderr).toContain("UFFICI_WIRE_SOCKET");
	});
});

describe("the notice's third-party section", () => {
	const meta = () => JSON.parse(readFileSync(metafilePath(out, "codex"), "utf8")) as Metafile;
	const notice = () => readFileSync(join(ROOT, "NOTICE"), "utf8");

	it("names every package the bundler put into index.js, with its installed version and licence", () => {
		const packages = bundledPackages(meta());
		expect(packages).toContain("ws");
		expect(
			noticeOffences(
				packages.map((name) => ({
					name,
					license: packageLicense(name),
					version: packageVersion(name),
				})),
				notice(),
			),
		).toEqual([]);
	});

	it("fails on a bundled package it does not name, and on a missing section", () => {
		expect(noticeOffences([{ name: "left-pad", license: "WTFPL" }], notice())).toEqual([
			"left-pad (WTFPL) is bundled and not named in the notice",
		]);
		expect(noticeOffences([], "no section")).toEqual(["the notice has no third-party section"]);
		// #4117: a bump that leaves the notice on the old version is refused.
		const stale = "Third-party code bundled into index.js:\n\n- ws 8.23.1, MIT License\n";
		expect(noticeOffences([{ name: "ws", license: "MIT", version: "8.23.4" }], stale)).toEqual([
			"ws 8.23.4 (MIT) is bundled and not named in the notice",
		]);
		expect(noticeOffences([{ name: "ws", license: "MIT", version: "8.23.1" }], stale)).toEqual([]);
		expect(
			bundledPackages({
				inputs: {
					"node_modules/.pnpm/ws@8.23.1/node_modules/ws/lib/x.js": { bytes: 1, imports: [] },
					"node_modules/@scope/pkg/index.js": { bytes: 1, imports: [] },
					"src/index.ts": { bytes: 1, imports: [] },
				},
				outputs: {},
			}),
		).toEqual(["@scope/pkg", "ws"]);
	});
});

describe("the core", () => {
	it("builds with the harness package's directory absent", async () => {
		const tree = mkdtempSync(join(tmpdir(), "acp-core-"));
		try {
			const core = join(tree, "packages", "core");
			cpSync(join(ROOT, "packages", "core", "src"), join(core, "src"), { recursive: true });
			cpSync(join(ROOT, "packages", "core", "package.json"), join(core, "package.json"));
			symlinkSync(join(ROOT, "packages", "core", "node_modules"), join(core, "node_modules"));
			expect(existsSync(join(tree, "packages", "codex"))).toBe(false);
			const meta = await bundle(join(core, "src", "index.ts"), join(tree, "out", "core.js"));
			expect(Object.keys(meta.inputs).some((input) => input.includes("codex"))).toBe(false);
			expect(existsSync(join(tree, "out", "core.js"))).toBe(true);
		} finally {
			rmSync(tree, { recursive: true, force: true });
		}
	});
});
