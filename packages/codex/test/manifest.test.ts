/**
 * The plugin's install manifest: a valid version 2 manifest, and exactly the
 * surface this package declares — so a widening is a reviewed change here.
 *
 * The rules are a copy of what the companion's own schema requires of version 2
 * (the required keys, the closed key set, the placeholders a command may use);
 * the companion's real schema is applied to this file where both are visible.
 */

import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { PROFILE_READ_ROOTS, TMP_ROOTS } from "../src/config.ts";
import { MACHINE_POLICY_SENTENCE } from "../src/policy.ts";
import { SANDBOX_SENTENCES } from "../src/sandbox-check.ts";
import { SIGN_IN_EXIT, SIGN_IN_WAYS } from "../src/sign-in.ts";
import { INSTALL_EXIT } from "../src/steps/install.ts";
import { PREFLIGHT_EXIT } from "../src/steps/preflight.ts";
import { SANDBOX_CHECK_EXIT } from "../src/steps/sandbox-check.ts";
import { UNSUPPORTED_SYSTEM_SENTENCE } from "../src/systems.ts";

const MANIFEST_PATH = new URL("../uffici-plugin.json", import.meta.url);
const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8")) as Record<string, unknown>;
const SIGN_IN_COMMAND_HINT = manifest.signInCommandHint as string[];

/** Every key a version 2 manifest must carry. */
export const V2_REQUIRED = [
	"manifestVersion",
	"harness",
	"name",
	"version",
	"requires",
	"install",
	"run",
	"notice",
	"instanceHome",
] as const;

/** Every key a version 2 manifest may carry: anything else is refused. */
export const V2_KEYS = [
	...V2_REQUIRED,
	"preflight",
	"signIn",
	"signInNotice",
	"signInCommandHint",
	"refuseHomeUnder",
	"doctor",
	"confinesCommands",
	"settings",
	"denyRoots",
] as const;

/** The placeholders a command or a value may use. */
export const PLACEHOLDERS = ["pluginDir", "dataDir", "instanceHome", "workspace"] as const;

/** Every reason `m` is not a version 2 manifest by the copied rules. */
export function manifestProblems(m: Record<string, unknown>): string[] {
	const problems: string[] = [];
	for (const key of V2_REQUIRED) if (!(key in m)) problems.push(`missing ${key}`);
	for (const key of Object.keys(m)) {
		if (!(V2_KEYS as readonly string[]).includes(key)) problems.push(`unknown key ${key}`);
	}
	if (m.manifestVersion !== 2) problems.push("manifestVersion is not 2");
	const strings = JSON.stringify(m).matchAll(/\$\{([A-Za-z]+)\}/g);
	for (const [, name] of strings) {
		if (!(PLACEHOLDERS as readonly string[]).includes(name as string)) {
			problems.push(`unknown placeholder ${name}`);
		}
	}
	const run = m.run as { command?: unknown[]; env?: unknown; passEnv?: unknown } | undefined;
	const tools = ((m.requires as { tool: string }[] | undefined) ?? []).map((r) => r.tool);
	const first = String(run?.command?.[0] ?? "");
	if (!tools.includes(first) && !first.startsWith("${pluginDir}/")) {
		problems.push("run.command starts with neither a required tool nor a path in the plugin");
	}
	return problems;
}

describe("uffici-plugin.json", () => {
	it("is a version 2 manifest by the copied rules", () => {
		expect(manifestProblems(manifest)).toEqual([]);
	});

	it("gives each step's exit codes, and only those, a sentence", () => {
		const m = manifest as {
			preflight: { failures: Record<string, string> };
			install: { failures: Record<string, string> }[];
		};
		const codes = (failures: Record<string, string>) => Object.keys(failures).map(Number).sort();
		expect(codes(m.preflight.failures)).toEqual(Object.values(PREFLIGHT_EXIT).sort());
		expect(codes(m.install[0]?.failures ?? {})).toEqual([INSTALL_EXIT.registry]);
		expect(codes(m.install[1]?.failures ?? {})).toEqual(
			Object.values(SANDBOX_CHECK_EXIT)
				.filter((code) => code !== 0)
				.sort(),
		);
	});

	it("gives the sign-in step's exit codes, and only those, a sentence (#3387)", () => {
		const failures = (manifest as { signIn: { failures: Record<string, string> } }).signIn.failures;
		expect(Object.keys(failures).map(Number).sort()).toEqual(Object.values(SIGN_IN_EXIT).sort());
	});

	it("🔴 renders the four sign-in commands exactly, holding only the manifest's placeholders and no key (#3387 requirement 4)", () => {
		const render = (line: string) =>
			line
				.replaceAll("${instanceHome}", "/INSTANCE-MARK")
				.replaceAll("${pluginDir}", "/PLUGIN-MARK");
		const launcher = `env -i PATH="$PATH" CODEX_HOME="/INSTANCE-MARK/codex-home" HOME="/INSTANCE-MARK/os-home" "/PLUGIN-MARK/node_modules/.bin/codex" -c cli_auth_credentials_store=file`;
		expect(SIGN_IN_COMMAND_HINT.map(render)).toEqual([
			`${launcher} login`,
			`${launcher} login --device-auth`,
			`printenv OPENAI_API_KEY | ${launcher} login --with-api-key`,
			`printenv CODEX_ACCESS_TOKEN | ${launcher} login --with-access-token`,
		]);
		// One line per way, in the menu's order, each line the way's own arguments.
		expect(SIGN_IN_COMMAND_HINT.map((line) => line.split('codex" ')[1])).toEqual(
			SIGN_IN_WAYS.map((way) => way.args.join(" ")),
		);
		for (const line of SIGN_IN_COMMAND_HINT) {
			for (const [, name] of line.matchAll(/\$\{([A-Za-z]+)\}/g)) {
				expect(["instanceHome", "pluginDir"]).toContain(name);
			}
			expect(line).not.toMatch(/sk-[A-Za-z0-9]|[A-Za-z0-9_-]{32,}/);
		}
	});

	it("declares exactly this surface", () => {
		expect(manifest).toEqual({
			manifestVersion: 2,
			harness: "codex",
			name: "uffici-for-acp",
			version: "0.0.0",
			confinesCommands: true,
			requires: [
				{ tool: "node", minVersion: "24.0.0", versionArgv: ["--version"] },
				{ tool: "npm", minVersion: "11.0.0", versionArgv: ["--version"] },
			],
			preflight: {
				command: ["node", "${pluginDir}/preflight.js"],
				failures: {
					"21": SANDBOX_SENTENCES.cannot_start,
					"23": UNSUPPORTED_SYSTEM_SENTENCE,
					"24": MACHINE_POLICY_SENTENCE,
				},
			},
			install: [
				{
					command: ["node", "${pluginDir}/install.js", "${instanceHome}", "${dataDir}"],
					failures: {
						"20": "The install from the public package registry failed. Check this machine can reach registry.npmjs.org, then run setup again.",
					},
				},
				{
					command: ["node", "${pluginDir}/sandbox-check.js", "${instanceHome}", "${dataDir}"],
					failures: {
						"21": SANDBOX_SENTENCES.cannot_start,
						"22": SANDBOX_SENTENCES.does_not_confine,
					},
				},
			],
			refuseHomeUnder: {
				linux: [...PROFILE_READ_ROOTS.linux, ...TMP_ROOTS.linux],
				darwin: [...PROFILE_READ_ROOTS.darwin, ...TMP_ROOTS.darwin],
			},
			// `USER` and `LANG` alone: no `HOME`, no proxy or certificate variable.
			run: { command: ["node", "${pluginDir}/index.js"], env: {}, passEnv: ["USER", "LANG"] },
			// #3387: `uffici sign-in` runs it on the person's terminal.
			signIn: {
				command: ["node", "${pluginDir}/sign-in.js"],
				failures: {
					"30": "Sign-in did not complete. Run uffici sign-in again and choose a way; a device code needs the account's security settings to allow device-code sign-in.",
					"31": "This step is run by uffici sign-in, not by hand.",
					"32": "A key or token can only be pasted in a terminal window: run uffici sign-in there.",
				},
			},
			signInNotice: "SIGN-IN-NOTICE.txt",
			signInCommandHint: SIGN_IN_COMMAND_HINT,
			// #3421: `uffici doctor` runs it and prints its lines under `plugin`.
			doctor: { command: ["node", "${pluginDir}/doctor.js", "${instanceHome}", "${dataDir}"] },
			notice: "NOTICE.txt",
			instanceHome: "instances/codex",
			// The folders under the person's home the harness keeps credentials in (#3431).
			denyRoots: ["~/.codex", "~/.claude"],
			// The settings a person may change on the agent's page; `approvals` offers `never`
			// alone until the approval path is released.
			settings: [
				{
					key: "model",
					type: "enum",
					values: [
						"gpt-6.2-sol",
						"gpt-6.2-astra",
						"gpt-6.1-terra",
						"gpt-6.1-sol",
						"gpt-6-astra",
						"gpt-6-sol",
						"gpt-6-luna",
						"gpt-5.6-sol",
						"gpt-5.6-terra",
						"gpt-5.6-luna",
						"gpt-5.5",
					],
					default: "gpt-6.2-sol",
					group: "general",
					restart: true,
				},
				{
					key: "reasoningEffort",
					type: "enum",
					values: ["low", "medium", "high", "xhigh", "max", "ultra"],
					default: "low",
					group: "general",
					restart: true,
				},
				{
					key: "tools.webSearch",
					type: "enum",
					values: ["uffici", "codex", "none"],
					default: "uffici",
					group: "general",
					restart: true,
				},
				{
					key: "sandbox.network",
					type: "enum",
					values: ["off", "on"],
					default: "off",
					group: "advanced",
					restart: true,
				},
				{
					key: "sandbox.extraReadFolders",
					type: "pathList",
					maxItems: 8,
					default: [],
					group: "advanced",
					restart: true,
				},
				{
					key: "sandbox.extraWriteFolders",
					type: "pathList",
					maxItems: 8,
					default: [],
					group: "advanced",
					restart: true,
				},
				{
					key: "approvals",
					type: "enum",
					values: ["never", "ask"],
					default: "never",
					group: "advanced",
					restart: true,
				},
			],
		});
	});

	it("refuses a key the rules do not name, a missing key and an unknown placeholder", () => {
		expect(manifestProblems({ ...manifest, extra: true })).toEqual(["unknown key extra"]);
		const { notice: _notice, ...missing } = manifest;
		expect(manifestProblems(missing)).toEqual(["missing notice"]);
		expect(
			manifestProblems({ ...manifest, run: { command: ["${home}/x"], env: {}, passEnv: [] } }),
		).toEqual([
			"unknown placeholder home",
			"run.command starts with neither a required tool nor a path in the plugin",
		]);
		expect(manifestProblems({ ...manifest, manifestVersion: 1 })).toEqual([
			"manifestVersion is not 2",
		]);
	});

	it("names a notice the package ships: one warning per line, none empty", () => {
		// The wording and its lines are held equal to the portal's at the source; how many
		// lines there are is whatever the platform's warnings are, so no count is pinned here.
		const text = readFileSync(new URL(`../${manifest.notice}`, import.meta.url), "utf8");
		expect(text.endsWith("\n")).toBe(true);
		const lines = text.trimEnd().split("\n");
		expect(lines.length).toBeGreaterThan(0);
		for (const line of lines) expect(line).toMatch(/^\S.*\.$/);
	});
});
