/**
 * The build: one bundle per harness package, staged with the files its asset
 * holds in `dist/uffici-for-acp-<kind>/` — the directory `uffici setup
 * --plugin-dir` takes and a release archives.
 *
 * The bundle is the core and the harness package in one ESM file for Node 24.
 * The bundler's input list is written beside the staged directory, never inside
 * it, so the notice test can read which third-party packages went in.
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { build, type Metafile } from "esbuild";

import { ASSET_ENTRIES } from "./asset-entries.ts";

/** The child's root. */
export const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

/** The install-time steps, each its own bundle: the asset's name and its entry in `src/bin/`. */
export const STEP_BUNDLES: Readonly<Record<string, string>> = {
	"preflight.js": "preflight.ts",
	"install.js": "install.ts",
	"sandbox-check.js": "sandbox-check.ts",
	"doctor.js": "doctor.ts",
	"sign-in.js": "sign-in.ts",
	"file-guard.js": "file-guard.ts",
	"mux.js": "mux.ts",
	"uninstall.js": "uninstall.ts",
};

/** The staged directory of `kind` under `out`. */
export function stagedDir(out: string, kind: string): string {
	return join(out, `uffici-for-acp-${kind}`);
}

/** Where the bundler's input list of `kind` is written: beside the staged directory. */
export function metafilePath(out: string, kind: string): string {
	return join(out, `uffici-for-acp-${kind}.meta.json`);
}

/** Bundles `entry` for Node 24 into `outfile`; answers the bundler's input list. */
export async function bundle(entry: string, outfile: string): Promise<Metafile> {
	const result = await build({
		entryPoints: [entry],
		outfile,
		bundle: true,
		format: "esm",
		platform: "node",
		target: "node24",
		metafile: true,
		legalComments: "none",
		logLevel: "silent",
		// The ws library's two optional native helpers: it runs without them.
		external: ["bufferutil", "utf-8-validate"],
		// A bundled CommonJS module may still call `require`; ESM has none of its own.
		banner: {
			js: 'import { createRequire as __ufficiCreateRequire } from "node:module";\nconst require = __ufficiCreateRequire(import.meta.url);',
		},
	});
	return result.metafile;
}

/** Builds and stages every harness package into `out` (the child's `dist` by default). */
export async function buildAll(out = join(ROOT, "dist")): Promise<string[]> {
	const staged: string[] = [];
	for (const kind of Object.keys(ASSET_ENTRIES)) {
		const dir = stagedDir(out, kind);
		rmSync(dir, { recursive: true, force: true });
		mkdirSync(dir, { recursive: true });
		const pkg = join(ROOT, "packages", kind);
		const meta = await bundle(join(pkg, "src", "main.ts"), join(dir, "index.js"));
		writeFileSync(metafilePath(out, kind), `${JSON.stringify(meta, null, "\t")}\n`);
		for (const [name, entry] of Object.entries(STEP_BUNDLES)) {
			if ((ASSET_ENTRIES[kind] ?? []).includes(name)) {
				await bundle(join(pkg, "src", "bin", entry), join(dir, name));
			}
		}
		const sources: Record<string, string> = {
			"uffici-plugin.json": join(pkg, "uffici-plugin.json"),
			"NOTICE.txt": join(pkg, "NOTICE.txt"),
			"program.json": join(pkg, "program.json"),
			"SIGN-IN-NOTICE.txt": join(pkg, "SIGN-IN-NOTICE.txt"),
			"package.json": join(pkg, "install", "package.json"),
			"package-lock.json": join(pkg, "install", "package-lock.json"),
			npmrc: join(pkg, "install", "npmrc"),
			LICENSE: join(ROOT, "LICENSE"),
			"THIRD-PARTY-NOTICES.txt": join(ROOT, "NOTICE"),
			"README.md": join(ROOT, "README.md"),
			// The sandbox's preparation, shipped so nobody fetches a script by hand (#3526).
			"prepare-linux-sandbox.sh": join(ROOT, "dev", "prepare-linux-sandbox.sh"),
		};
		for (const name of ASSET_ENTRIES[kind] ?? []) {
			if (name === "index.js" || name in STEP_BUNDLES) continue;
			const source = sources[name];
			if (source === undefined) throw new Error(`the build has no source for ${name}`);
			copyFileSync(source, join(dir, name));
		}
		staged.push(dir);
	}
	return staged;
}

/** The third-party packages the bundler put into a bundle, from its input list. */
export function bundledPackages(meta: Metafile): string[] {
	const names = new Set<string>();
	for (const input of Object.keys(meta.inputs)) {
		const match = /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)\/(?!.*\/node_modules\/)/.exec(input);
		if (match?.[1] && !match[1].startsWith(".")) names.add(match[1]);
	}
	return [...names].sort();
}

/**
 * Every bundled package the notice's third-party section does not name with its licence,
 * and, when the version is given, with that exact version (a bump that leaves the notice
 * behind ships the wrong version to customers, #4117).
 */
export function noticeOffences(
	packages: readonly { name: string; license: string; version?: string }[],
	notice: string,
): string[] {
	const section = notice.slice(notice.indexOf("Third-party code"));
	if (!notice.includes("Third-party code")) return ["the notice has no third-party section"];
	return packages
		.filter(
			({ name, license, version }) =>
				!new RegExp(
					`^- ${escapeRegExp(name)} ${version === undefined ? "\\S+" : escapeRegExp(version)}, ${escapeRegExp(license)}\\b`,
					"m",
				).test(section),
		)
		.map(({ name, license, version }) =>
			version === undefined
				? `${name} (${license}) is bundled and not named in the notice`
				: `${name} ${version} (${license}) is bundled and not named in the notice`,
		);
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
}

/** A bundled package's declared licence, read from its own manifest in the first package that has it. */
export function packageLicense(name: string, from?: readonly string[]): string {
	return packageManifest(name, from)?.license ?? "UNKNOWN";
}

/** A bundled package's installed version, read from the same manifest as its licence. */
export function packageVersion(name: string, from?: readonly string[]): string {
	return packageManifest(name, from)?.version ?? "UNKNOWN";
}

function packageManifest(
	name: string,
	from: readonly string[] = ["core", "codex", "claude-code", "grok-build"].map((pkg) =>
		join(ROOT, "packages", pkg),
	),
): { license?: string; version?: string } | undefined {
	for (const dir of from) {
		const manifest = join(dir, "node_modules", name, "package.json");
		if (!existsSync(manifest)) continue;
		return JSON.parse(readFileSync(manifest, "utf8")) as { license?: string; version?: string };
	}
	return undefined;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	for (const dir of await buildAll()) process.stdout.write(`staged ${dir}\n`);
}
