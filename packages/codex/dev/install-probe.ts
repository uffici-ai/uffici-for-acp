/**
 * The install probe (#3261 requirement 3, its probe step): the staged plugin's
 * `install.js`, run as `uffici setup` runs it, from a clean copy of the plugin
 * directory, against the public registry.
 *
 * It holds four things, and fails naming the one that broke:
 *   - the install brings the adapter and this system's program, and writes
 *     `program.hash` equal to the program's hash;
 *   - it never contacts a registry planted beside it — a loopback marker named by a
 *     `.npmrc` in the plugin directory, its parent and the data directory, and by the
 *     `npm_config_registry` variables;
 *   - a second run changes nothing: every file under the plugin directory keeps its
 *     content;
 *   - with no network (`unshare --user --net`, Linux), the install is exit 20.
 *
 * It runs on Linux in the child's probe step, after the build. On another system it is
 * an owner step: `node packages/codex/dev/install-probe.ts --owner` runs the first three
 * and says the fourth was not run. It needs no credential and signs nothing in.
 */

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { join, relative } from "node:path";

import { hashFile, PROGRAM_HASH_FILE, programPath } from "../src/program.ts";

/**
 * The step's registry exit, as the install step's `INSTALL_EXIT.registry` declares it — restated because the
 * step's module loads the core, which Node cannot run unbuilt; held equal by
 * `install-probe.test.ts`.
 */
export const REGISTRY_EXIT = 20;

const STAGED = join(import.meta.dirname, "..", "..", "..", "dist", "uffici-for-acp-codex");

/** Every file under `dir`, by relative path: a content hash, or a link's target. */
export function snapshot(dir: string): Map<string, string> {
	const out = new Map<string, string>();
	const walk = (current: string): void => {
		for (const name of readdirSync(current)) {
			const path = join(current, name);
			const stat = lstatSync(path);
			const key = relative(dir, path);
			if (stat.isSymbolicLink()) out.set(key, `link:${readlinkSync(path)}`);
			else if (stat.isDirectory()) walk(path);
			else out.set(key, createHash("sha256").update(readFileSync(path)).digest("hex"));
		}
	};
	walk(dir);
	return out;
}

/** What differs between two snapshots, by path. */
export function differences(before: Map<string, string>, after: Map<string, string>): string[] {
	const out: string[] = [];
	for (const [path, value] of before) {
		if (!after.has(path)) out.push(`removed ${path}`);
		else if (after.get(path) !== value) out.push(`changed ${path}`);
	}
	for (const path of after.keys()) if (!before.has(path)) out.push(`added ${path}`);
	return out;
}

interface Place {
	readonly plugin: string;
	readonly home: string;
	readonly data: string;
}

function place(staged: string, root: string, name: string, marker: string): Place {
	const base = join(root, name);
	const plugin = join(base, "plugin");
	// The companion hands the plugin `<Uffici home>/instances/codex`; the step refuses another.
	const home = join(base, "uffici-home", "instances", "codex");
	const data = join(base, "data");
	cpSync(staged, plugin, { recursive: true });
	mkdirSync(home, { recursive: true, mode: 0o700 });
	mkdirSync(data, { recursive: true, mode: 0o700 });
	// The planted registry, everywhere npm looks for a configuration of its own.
	for (const dir of [plugin, base, data]) {
		writeFileSync(join(dir, ".npmrc"), `registry=${marker}\n`);
	}
	return { plugin, home, data };
}

/**
 * One install, awaited on its exit: never a blocking spawn, so the planted registry
 * serving in this process answers at once and every contact is counted while it runs
 * (a blocked loop would leave npm waiting on its own timeout, minutes, and the probe
 * reporting the wrong failure).
 */
async function run(
	at: Place,
	marker: string,
	prefix: readonly string[] = [],
): Promise<{ status: number | null; ms: number }> {
	const started = Date.now();
	const env: Record<string, string> = {
		PATH: process.env.PATH ?? "/usr/bin:/bin",
		HOME: at.data,
		npm_config_registry: marker,
		NPM_CONFIG_REGISTRY: marker,
	};
	// Through a prefix, `env` restates the variables: `sudo` resets them, and a PATH
	// without npm would end the step 20 for the wrong reason.
	const step = [process.execPath, join(at.plugin, "install.js"), at.home, at.data];
	const argv =
		prefix.length === 0
			? step
			: [...prefix, "env", ...Object.entries(env).map(([k, v]) => `${k}=${v}`), ...step];
	const child = spawn(argv[0] as string, argv.slice(1), {
		cwd: at.plugin,
		stdio: ["ignore", "inherit", "inherit"],
		env,
	});
	const status = await new Promise<number | null>((resolve) => {
		child.once("error", () => resolve(null));
		child.once("exit", (code) => resolve(code));
	});
	return { status, ms: Date.now() - started };
}

/**
 * The prefixes that run a command with no network, best first: an unprivileged user and
 * network namespace, else — where the system restricts unprivileged namespaces, as a
 * hosted Ubuntu runner may — a network namespace made by `sudo -n` with the command run
 * back as the invoking user. The first whose `true` runs is used; none is a failure.
 */
export function offlineCandidates(uid: number, gid: number): string[][] {
	return [
		["unshare", "--user", "--map-root-user", "--net", "--"],
		[
			"sudo",
			"-n",
			"unshare",
			"--net",
			"--",
			"setpriv",
			`--reuid=${uid}`,
			`--regid=${gid}`,
			"--init-groups",
			"--",
		],
	];
}

function offlinePrefix(): string[] | null {
	const uid = process.getuid?.() ?? 0;
	const gid = process.getgid?.() ?? 0;
	for (const prefix of offlineCandidates(uid, gid)) {
		const probe = spawnSync(prefix[0] as string, [...prefix.slice(1), "true"], { stdio: "ignore" });
		if (probe.status === 0) return prefix;
	}
	return null;
}

export interface ProbeInstallOptions {
	/** The staged plugin directory copied for each install. */
	readonly staged: string;
	/** Whether the offline leg runs: Linux's probe step. */
	readonly offline: boolean;
}

/** The probe's legs; the failures it found, each named, none when the install holds. */
export async function probeInstall(options: ProbeInstallOptions): Promise<string[]> {
	let hits = 0;
	const server = createServer((_request, response) => {
		hits += 1;
		response.statusCode = 503;
		response.end();
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const marker = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
	const root = mkdtempSync(join(process.env.RUNNER_TEMP ?? homedir(), ".uffici-install-probe-"));
	const failures: string[] = [];
	const started = Date.now();
	try {
		const first = place(options.staged, root, "clean", marker);
		const one = await run(first, marker);
		console.log(`install probe: first install exit ${one.status} in ${one.ms} ms`);
		if (one.status !== 0) failures.push(`the clean install ended ${one.status}, not 0`);
		const program = programPath(first.plugin);
		if (!existsSync(program)) failures.push("the clean install brought no program");
		else {
			const recorded = readFileSync(join(first.plugin, PROGRAM_HASH_FILE), "utf8").trim();
			if (recorded !== (await hashFile(program))) {
				failures.push("program.hash is not the program's hash");
			}
		}
		if (!existsSync(join(first.plugin, "node_modules", "@agentclientprotocol", "codex-acp"))) {
			failures.push("the clean install brought no adapter");
		}
		const before = snapshot(first.plugin);
		const two = await run(first, marker);
		console.log(`install probe: second install exit ${two.status} in ${two.ms} ms`);
		if (two.status !== 0) failures.push(`the second install ended ${two.status}, not 0`);
		const changed = differences(before, snapshot(first.plugin));
		if (changed.length > 0) {
			failures.push(
				`the second install changed ${changed.length} file(s): ${changed.slice(0, 5).join(", ")}`,
			);
		}
		if (options.offline) {
			const prefix = offlinePrefix();
			if (prefix === null) {
				failures.push(
					"no way to run the install without a network here (unshare, sudo -n unshare)",
				);
			} else {
				const offline = place(options.staged, root, "offline", marker);
				const cut = await run(offline, marker, prefix);
				console.log(`install probe: offline install exit ${cut.status} in ${cut.ms} ms`);
				if (cut.status !== REGISTRY_EXIT) {
					failures.push(`with no network the install ended ${cut.status}, not ${REGISTRY_EXIT}`);
				}
			}
		} else {
			console.log("install probe: the offline leg runs on Linux only; not run here");
		}
		if (hits > 0) failures.push(`the planted registry was contacted ${hits} time(s)`);
	} finally {
		await new Promise((resolve) => server.close(resolve));
		rmSync(root, { recursive: true, force: true });
	}
	console.log(`install probe: ${Date.now() - started} ms in all`);
	return failures;
}

export async function main(argv: readonly string[]): Promise<number> {
	const owner = argv.includes("--owner");
	if (process.platform !== "linux" && !owner) {
		console.log(
			"install probe: Linux's probe step. On this system it is an owner step: node packages/codex/dev/install-probe.ts --owner",
		);
		return 0;
	}
	if (!existsSync(join(STAGED, "install.js"))) {
		console.error("install probe: no staged plugin; run pnpm run build first");
		return 1;
	}
	const failures = await probeInstall({ staged: STAGED, offline: process.platform === "linux" });
	for (const failure of failures) console.error(`install probe: FAIL ${failure}`);
	if (failures.length === 0) console.log("install probe: ok");
	return failures.length === 0 ? 0 : 1;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
