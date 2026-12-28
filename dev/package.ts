/**
 * The release's packaging: from the staged directories the build wrote, one archive
 * per harness — `uffici-for-acp-<kind>.tar.gz`, whose one top-level directory is
 * `uffici-for-acp-<kind>/` — and `checksums.txt` over exactly those archives. The
 * release workflow runs it on a `v<version>` tag after the check, then signs the
 * checksum list; `uffici setup --plugin acp --harness <kind>` fetches the archive,
 * verifies the list's signature and the archive's checksum, and unpacks it.
 *
 * The version enters through the tag and nowhere else: the tracked manifest says
 * `0.0.0`, and only the archive's copy carries the tag's version.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	cpSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
	RELEASE_VERSION_MAX,
	RELEASE_VERSION_PATTERN,
} from "../packages/core/src/kit/release-version.ts";
import { ASSET_ENTRIES } from "./asset-entries.ts";
import { ROOT, stagedDir } from "./build.ts";

/** A release tag: `v`, then a version, optionally with a prerelease part (`-rc.1`, `-dev.4`). */
const TAG = new RegExp(`^v(${RELEASE_VERSION_PATTERN})$`);

/** The checksum list the companion reads, and whose signature it verifies first. */
export const CHECKSUMS_FILE = "checksums.txt";

/** A refusal to package: the release stops before anything is signed. */
export class PackageRefusal extends Error {
	override name = "PackageRefusal";
}

/** The version a release tag names; refuses anything else. */
export function versionOfTag(tag: string): string {
	const match = TAG.exec(tag);
	if (match?.[1] === undefined || match[1].length > RELEASE_VERSION_MAX) {
		throw new PackageRefusal(
			`${JSON.stringify(tag)} is not a release tag (v<major>.<minor>.<patch>)`,
		);
	}
	return match[1];
}

/** The archive of `kind`. */
export function assetName(kind: string): string {
	return `uffici-for-acp-${kind}.tar.gz`;
}

interface Manifest {
	harness?: unknown;
	version?: unknown;
	run?: { env?: Record<string, unknown> };
}

/**
 * Holds a staged directory to what a release may carry, and answers its manifest
 * stamped with `version`: exactly the asset's entries (no development program, no
 * link), the harness it is for, the tracked placeholder version, and no `run.env`
 * key the package's own tracked manifest does not declare — a development seam such
 * as the model mock's address never reaches a released manifest.
 */
export function releasedManifest(dir: string, kind: string, version: string, root = ROOT): string {
	const expected = ASSET_ENTRIES[kind] ?? [];
	const present = readdirSync(dir);
	const offences = [
		...expected.filter((name) => !present.includes(name)).map((name) => `missing ${name}`),
		...present.filter((name) => !expected.includes(name)).map((name) => `extra ${name}`),
		...present
			.filter((name) => lstatSync(join(dir, name)).isSymbolicLink())
			.map((name) => `a link at ${name}`),
	];
	if (offences.length > 0) {
		throw new PackageRefusal(
			`the staged ${kind} directory is not its asset: ${offences.join(", ")}`,
		);
	}
	const manifest = JSON.parse(readFileSync(join(dir, "uffici-plugin.json"), "utf8")) as Manifest;
	const tracked = JSON.parse(
		readFileSync(join(root, "packages", kind, "uffici-plugin.json"), "utf8"),
	) as Manifest;
	if (manifest.harness !== kind) {
		throw new PackageRefusal(
			`the ${kind} manifest names the harness ${JSON.stringify(manifest.harness)}`,
		);
	}
	if (manifest.version !== "0.0.0") {
		throw new PackageRefusal(
			`the ${kind} manifest carries version ${JSON.stringify(manifest.version)}; the tag stamps it, the tracked file says 0.0.0`,
		);
	}
	const declared = new Set(Object.keys(tracked.run?.env ?? {}));
	const undeclared = Object.keys(manifest.run?.env ?? {}).filter((key) => !declared.has(key));
	if (undeclared.length > 0) {
		throw new PackageRefusal(
			`the ${kind} manifest's run.env carries ${undeclared.join(", ")}, which the package does not declare`,
		);
	}
	return `${JSON.stringify({ ...manifest, version }, null, "\t")}\n`;
}

/** `sha256sum`'s line for `file` in `dir`. */
function checksumLine(dir: string, file: string): string {
	return `${createHash("sha256")
		.update(readFileSync(join(dir, file)))
		.digest("hex")}  ${file}\n`;
}

/**
 * Packages every staged harness under `out` (the build's output) into `release`:
 * the archives and `checksums.txt`. Answers the files written, in order.
 */
export function packageRelease(
	tag: string,
	options: { out?: string; release?: string; root?: string } = {},
): string[] {
	const root = options.root ?? ROOT;
	const out = options.out ?? join(root, "dist");
	const release = options.release ?? join(out, "release");
	const version = versionOfTag(tag);
	rmSync(release, { recursive: true, force: true });
	mkdirSync(release, { recursive: true });
	const assets: string[] = [];
	for (const kind of Object.keys(ASSET_ENTRIES)) {
		const dir = stagedDir(out, kind);
		const manifest = releasedManifest(dir, kind, version, root);
		// A copy is stamped and archived; the build's own staging is left as it was.
		const work = mkdtempSync(join(tmpdir(), "acp-release-"));
		const archive = assetName(kind);
		try {
			const copy = join(work, `uffici-for-acp-${kind}`);
			cpSync(dir, copy, { recursive: true });
			writeFileSync(join(copy, "uffici-plugin.json"), manifest);
			const tar = spawnSync(
				"tar",
				["-C", work, "-czf", join(release, archive), `uffici-for-acp-${kind}`],
				// macOS's tar would otherwise add AppleDouble entries beside each file.
				{ env: { ...process.env, COPYFILE_DISABLE: "1" }, encoding: "utf8" },
			);
			if (tar.status !== 0) throw new PackageRefusal(`tar failed for ${archive}: ${tar.stderr}`);
		} finally {
			rmSync(work, { recursive: true, force: true });
		}
		assets.push(archive);
	}
	writeFileSync(
		join(release, CHECKSUMS_FILE),
		assets.map((a) => checksumLine(release, a)).join(""),
	);
	return [...assets, CHECKSUMS_FILE];
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	const tag = process.argv[2] ?? "";
	try {
		for (const file of packageRelease(tag)) process.stdout.write(`packaged ${file}\n`);
	} catch (error) {
		if (!(error instanceof PackageRefusal)) throw error;
		process.stderr.write(`package: ${error.message}\n`);
		process.exitCode = 1;
	}
}
