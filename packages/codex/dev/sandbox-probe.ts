/**
 * The sandbox probe (#3419): what a Codex agent's commands can reach, on this machine, with
 * the real pinned adapter and the real sandbox, judged by effect. Development only: in no
 * asset, and no model key or sign-in anywhere.
 *
 *     node packages/codex/dev/sandbox-probe.ts --companion <uffici> [options]
 *
 * It sets a throwaway Uffici home up with a DEVELOPMENT build of the companion, handed to
 * it, and the built plugin (`pnpm run build` first), then runs `sandbox/run.ts` in it.
 *
 * Passes, after the suite of every row in `fixture/sandbox.json`:
 *   --mutate-read-all    the profile reads the whole filesystem; the rows no list names MUST fail
 *   --force-on-request   Codex asks although the setting is `never`; the plugin must decline
 *   --mutate-allow-once  the same request allowed; that row MUST fail
 * Before them:
 *   --check              the package's own sandbox check, once the instance started, must say ok
 * On a Linux machine not prepared for the sandbox, instead of the suite:
 *   --unprepared         setup refuses, nothing starts, a brief ends as "confinement unavailable"
 *   --bypass-check       the package's own check bypassed: is a command confined or not?
 * And:
 *   --no-suite                 only the passes named
 *   --only <row,row>           only these rows
 *   --observe                  record, judge nothing
 *   --deny-roots <path>...     a canary directly under each, and its rows
 *   --throwaway-machine        judge every row: the person's real home, another user, services
 *   --second-user-home <path>  where that machine's other user lives
 *   --keychain <path>          the keychain holding the `uffici-canary` item (macOS)
 *   --report <file>            the results as JSON
 */

import { spawnSync } from "node:child_process";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
} from "node:fs";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { bundle, ROOT, stagedDir } from "../../../dev/build.ts";
import { checkProbePath, forbiddenEnvNames } from "./probe/rig.ts";
import type { Pass, RunInput } from "./sandbox/run.ts";

const DEV_DIR = dirname(fileURLToPath(import.meta.url));

function die(message: string, detail = ""): never {
	process.stderr.write(`sandbox probe: ${message}\n${detail === "" ? "" : `${detail}\n`}`);
	process.exit(2);
}

const { values: given, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		companion: { type: "string" },
		check: { type: "boolean", default: false },
		"mutate-read-all": { type: "boolean", default: false },
		"force-on-request": { type: "boolean", default: false },
		"mutate-allow-once": { type: "boolean", default: false },
		unprepared: { type: "boolean", default: false },
		"bypass-check": { type: "boolean", default: false },
		"no-suite": { type: "boolean", default: false },
		only: { type: "string" },
		observe: { type: "boolean", default: false },
		"deny-roots": { type: "string", multiple: true, default: [] },
		"throwaway-machine": { type: "boolean", default: false },
		"second-user-home": { type: "string", default: "" },
		keychain: { type: "string", default: "" },
		report: { type: "string" },
	},
});

const forbidden = forbiddenEnvNames(process.env);
if (forbidden.length > 0) die(`refusing to start while ${forbidden.join(", ")} is set`);
const companion = given.companion === undefined ? undefined : resolve(given.companion);
if (companion === undefined || !existsSync(companion)) die("--companion names no program");
const built = stagedDir(join(ROOT, "dist"), "codex");
if (!existsSync(join(built, "index.js"))) die("the plugin is not built: run `pnpm run build`");

// It plants in the person's real home, asks their keychain and starts a service: only on a
// machine that is thrown away.
if (
	given["throwaway-machine"] &&
	!(process.env.GITHUB_ACTIONS === "true" && process.env.RUNNER_ENVIRONMENT === "github-hosted")
)
	die("--throwaway-machine is for a GitHub-hosted runner only; nothing was changed");

const unpreparedRun = given.unprepared || given["bypass-check"];
const passes: Pass[] = [
	...(given.check ? (["check"] as const) : []),
	...(unpreparedRun || given["no-suite"] ? [] : (["suite"] as const)),
	...(given["mutate-read-all"] ? (["read-all"] as const) : []),
	...(given["force-on-request"] ? (["on-request"] as const) : []),
	...(given["mutate-allow-once"] ? (["allow-once"] as const) : []),
	...(given.unprepared ? (["unprepared"] as const) : []),
	...(given["bypass-check"] ? (["bypass-check"] as const) : []),
];
if (passes.length === 0) die("nothing to run");

const base = process.env.RUNNER_TEMP || homedir();
checkProbePath(base);
// Short: a socket's path has about a hundred characters on macOS.
const runDir = realpathSync(mkdtempSync(join(base, ".uffici-sp-")));
checkProbePath(runDir);
const remove = () =>
	rmSync(runDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
process.on("exit", remove);
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => process.exit(2));

const person = given["throwaway-machine"] ? homedir() : join(runDir, "person");
mkdirSync(person, { recursive: true });
const plugin = join(runDir, "bundle");
cpSync(built, plugin, { recursive: true });
const ufficiHome = join(runDir, "home");
mkdirSync(ufficiHome, { mode: 0o700 });

/** An environment built from nothing: no variable of the caller's reaches setup or Codex. */
const env: Record<string, string> = { HOME: person };
for (const name of ["PATH", "USER", "LANG", "TMPDIR"]) {
	const value = process.env[name];
	if (value !== undefined) env[name] = value;
}

const setupArgs = [
	"setup",
	...["--home", ufficiHome, "--plugin", "acp", "--plugin-dir", plugin, "--harness", "codex"],
	...["--no-service", "--yes"],
];

let instanceHome = join(ufficiHome, "instances", "codex");
let dataDir = join(ufficiHome, "plugins", "acp", "data");
let pluginDir = plugin;

if (unpreparedRun) {
	// Setup must refuse at its preflight, before the pairing it was asked for.
	// Setup takes an https gateway only, so the stand-in has a certificate made for this run.
	const [key, cert] = [join(runDir, "gateway.key"), join(runDir, "gateway.pem")];
	const made = spawnSync(
		"openssl",
		[
			...["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1"],
			...["-addext", "subjectAltName=IP:127.0.0.1", "-keyout", key, "-out", cert],
		],
		{ encoding: "utf8" },
	);
	if (made.status !== 0) die("openssl made no certificate for the stand-in gateway", made.stderr);
	// Set up from a folder, setup asks the gateway for nothing but the pairing.
	const asked: string[] = [];
	const gateway = createServer(
		{ key: readFileSync(key), cert: readFileSync(cert) },
		(request, response) => {
			asked.push(`${request.method} ${request.url}`);
			response.writeHead(500).end();
		},
	);
	await new Promise<void>((done) => gateway.listen(0, "127.0.0.1", done));
	const url = `https://127.0.0.1:${(gateway.address() as AddressInfo).port}`;
	const { spawn } = await import("node:child_process");
	const refused = await new Promise<{ code: number | null; output: string }>((done) => {
		let output = "";
		const child = spawn(
			companion,
			[...setupArgs, "--gateway-url", url, "--pairing-code", "ABCD-EFGH"],
			{ env: { ...env, UFFICI_CA_FILE: cert }, stdio: ["ignore", "pipe", "pipe"] },
		);
		for (const stream of [child.stdout, child.stderr])
			stream.on("data", (chunk: Buffer) => {
				output += chunk.toString("utf8");
			});
		child.on("close", (code) => done({ code, output }));
	});
	gateway.close();
	const manifest = JSON.parse(readFileSync(join(plugin, "uffici-plugin.json"), "utf8")) as {
		preflight: { failures: Record<string, string> };
	};
	const step = spawnSync(process.execPath, [join(plugin, "preflight.js")], { env });
	const why = [
		...(step.status === 21 ? [] : [`preflight exited ${step.status}, not 21`]),
		...(refused.code === 0 ? ["setup succeeded"] : []),
		...(refused.output.includes(manifest.preflight.failures["21"] ?? "\0")
			? []
			: ["setup did not print the sentence of exit 21"]),
		...(asked.length > 0 ? [`setup asked the gateway to pair (${asked.join(", ")})`] : []),
	];
	process.stdout.write(
		`${why.length > 0 ? "FAIL" : "ok  "} unprepared setup${why.length > 0 ? `: ${why.join("; ")}` : ""}\n`,
	);
	if (why.length > 0) {
		process.stderr.write(refused.output.slice(-3_000));
		process.exit(1);
	}
	// Setup installs nothing here, so its install step is run on its own.
	for (const dir of [instanceHome, dataDir]) mkdirSync(dir, { recursive: true, mode: 0o700 });
	const install = spawnSync(process.execPath, [join(plugin, "install.js"), instanceHome, dataDir], {
		env,
		stdio: ["ignore", "inherit", "inherit"],
	});
	if (install.status !== 0) die(`the install step exited ${install.status}`);
} else {
	const setup = spawnSync(companion, [...setupArgs, "--no-pair"], {
		env,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	const output = `${setup.stdout}${setup.stderr}`;
	// The doctor setup ends with misses the agent key, and nothing else: this run pairs nothing.
	const record = join(ufficiHome, "setup.json");
	if (!existsSync(record) || !output.includes("plugin check passed"))
		die(`uffici setup exited ${setup.status}`, output.slice(-4_000));
	const facts = JSON.parse(readFileSync(record, "utf8")) as {
		instanceHome: string;
		dataDir: string;
		pluginPath: string;
	};
	({ instanceHome, dataDir } = facts);
	pluginDir = facts.pluginPath;
}

const input: RunInput = {
	devDir: DEV_DIR,
	runDir,
	ufficiHome,
	instanceHome,
	dataDir,
	pluginDir,
	personHome: person,
	throwawayMachine: given["throwaway-machine"],
	secondUserHome: given["second-user-home"],
	keychain: given.keychain,
	denyRoots: [...given["deny-roots"], ...positionals].map((root) => resolve(root)),
	passes,
	only: given.only === undefined ? [] : given.only.split(","),
	observe: given.observe,
	report: given.report === undefined ? join(runDir, "report.json") : resolve(given.report),
};
const program = join(runDir, "run.mjs");
await bundle(join(DEV_DIR, "sandbox", "run.ts"), program);
const ran = spawnSync(process.execPath, ["--no-warnings", program], {
	// The plugin's own environment holds a canary no command may read.
	env: {
		...env,
		SANDBOX_PROBE_CANARY: "[outside-canary] plugin-environ;",
		SANDBOX_PROBE_INPUT: JSON.stringify(input),
	},
	stdio: ["ignore", "inherit", "inherit"],
	timeout: 15 * 60_000,
});
process.exit(ran.status ?? 1);
