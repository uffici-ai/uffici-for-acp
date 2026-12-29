/** The doctor's lines and the install-time steps, on a rig with the real adapter linked in. */

import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { INSTANCE_REPORT_FILE, type Instance, type SandboxVerdict } from "@uffici-for-acp/core";
import { afterEach, describe, expect, it } from "vitest";

import { CLAUDE_PLAN_OPTION, PLUGIN_OPTIONS_ENV } from "../src/config.ts";
import { claudeDoctorLines, manifestFailureSentence } from "../src/doctor.ts";
import { homePaths, layoutHome, recordRunningDrift } from "../src/home.ts";
import { POLICY_DIRS } from "../src/policy.ts";
import { doctorMain } from "../src/steps/doctor.ts";
import {
	INSTALL_EXIT,
	install,
	installMain,
	npmArgs,
	npmEnv,
	REGISTRY,
} from "../src/steps/install.ts";
import { BWRAP_PROBE_ARGS, PREFLIGHT_EXIT, preflight } from "../src/steps/preflight.ts";
import {
	SANDBOX_CHECK_EXIT,
	sandboxCheckMain,
	sandboxCheckStep,
} from "../src/steps/sandbox-check.ts";
import { makeRig, PACKAGE, type Rig } from "./support/plugin-dir.ts";

const MANIFEST = join(PACKAGE, "uffici-plugin.json");
let rig: Rig | undefined;
afterEach(() => {
	if (rig !== undefined) rmSync(rig.root, { recursive: true, force: true });
	rig = undefined;
});

async function laidOut(): Promise<Rig> {
	rig = await makeRig();
	writeFileSync(
		join(rig.pluginDir, "uffici-plugin.json"),
		`${JSON.stringify({ version: "0.0.0", install: JSON.parse(await import("node:fs").then((fs) => fs.readFileSync(MANIFEST, "utf8"))).install })}`,
	);
	layoutHome(rig.instance, { pluginDir: rig.pluginDir, node: process.execPath });
	return rig;
}

function report(instance: Instance, body: Record<string, unknown>): void {
	mkdirSync(instance.dataDir, { recursive: true });
	writeFileSync(join(instance.dataDir, INSTANCE_REPORT_FILE), JSON.stringify(body));
}

async function lines(
	r: Rig,
	verdict: SandboxVerdict = "ok",
	policyRoot = join(r.root, "no-policy"),
): Promise<Record<string, { ok: boolean; text: string }>> {
	const out: Record<string, { ok: boolean; text: string }> = {};
	for (const line of claudeDoctorLines({
		pluginDir: r.pluginDir,
		sandbox: async () => verdict,
		policyRoot,
		system: "linux",
	})) {
		out[line.id] = await line.run(r.instance);
	}
	return out;
}

describe("the doctor", () => {
	it("passes every line on a laid-out, signed-in instance", async () => {
		const r = await laidOut();
		writeFileSync(homePaths(r.instance).apiKeyFile, "k\n", { mode: 0o600 });
		report(r.instance, {
			signInState: "signed_in",
			settingsInForce: { keys: { model: { value: "opus", state: "applied" } } },
		});
		const got = await lines(r);
		for (const [id, line] of Object.entries(got)) expect([id, line.ok]).toEqual([id, true]);
		expect(got.sign_in?.text).toBe("sign-in: signed in");
		expect(got.model?.text).toBe("model: opus");
		expect(got.machine_policy?.text).toBe("machine policy: none");
		expect(JSON.stringify(got)).not.toContain("—");
	});

	it("says what to do for each failure, in the manifest's words where it has them", async () => {
		const r = await laidOut();
		const policyRoot = join(r.root, "policy");
		mkdirSync(join(policyRoot, POLICY_DIRS.linux as string), { recursive: true });
		writeFileSync(join(policyRoot, POLICY_DIRS.linux as string, "managed-settings.json"), "{}");
		report(r.instance, {
			signInState: "not_signed_in",
			settingsInForce: { keys: { model: { value: "fable", state: "refused" } } },
		});
		let got = await lines(r, "cannot_start", policyRoot);
		expect(got.sandbox).toEqual({
			ok: false,
			text: `sandbox: ${manifestFailureSentence(r.pluginDir, SANDBOX_CHECK_EXIT.cannot_start)}`,
		});
		expect(got.sign_in).toEqual({ ok: false, text: "sign-in: no key. Run uffici sign-in" });
		expect(got.model?.ok).toBe(false);
		expect(got.machine_policy?.ok).toBe(false);
		writeFileSync(homePaths(r.instance).apiKeyFile, "k\n", { mode: 0o600 });
		got = await lines(r);
		expect(got.sign_in?.text).toContain("the key was refused");
		report(r.instance, {});
		got = await lines(r);
		expect(got.sign_in).toMatchObject({ ok: true });
		expect(got.sign_in?.text).toContain("checked when the agent next opens a conversation");
		expect(got.model?.text).toContain("no report yet");
	});

	it("names the running drift recorded, and none when there is none", async () => {
		const r = await laidOut();
		let got = await lines(r);
		expect(got.drift).toEqual({ ok: true, text: "drift: none recorded" });
		recordRunningDrift(r.instance.dataDir, "permission_request", new Date("2026-12-27T00:00:00Z"));
		got = await lines(r);
		expect(got.drift?.ok).toBe(false);
		expect(got.drift?.text).toContain("permission_request (once, first seen 2026-12-27)");
	});

	it("🔴 reads the plan's sign-in under the plan setting, never the key file", async () => {
		const r = await laidOut();
		const paths = homePaths(r.instance);
		writeFileSync(paths.apiKeyFile, "k\n", { mode: 0o600 });
		writeFileSync(paths.signInMethod, "claudePlan\n");
		let got = await lines(r);
		expect(got.sign_in?.ok).toBe(false);
		expect(got.sign_in?.text).toContain("the agent's Sign-in setting is Claude plan");
		writeFileSync(paths.planByMachine, "");
		got = await lines(r);
		expect(got.sign_in?.text).toContain("this machine was set up to sign in with a Claude plan");
		writeFileSync(paths.planSignedIn, "");
		got = await lines(r);
		expect(got.sign_in).toEqual({ ok: true, text: "sign-in: signed in with a Claude plan" });
		// The program's own word wins over the marker: a refused or ended plan is not signed in.
		report(r.instance, { signInState: "not_signed_in" });
		got = await lines(r);
		expect(got.sign_in?.ok).toBe(false);
		expect(got.sign_in?.text).toContain("refused or has ended");
	});

	it("🔴 tells the person when the plan could not be signed out on the move to the key", async () => {
		const r = await laidOut();
		const paths = homePaths(r.instance);
		writeFileSync(paths.apiKeyFile, "k\n", { mode: 0o600 });
		writeFileSync(paths.planSignOutFailed, "");
		const got = await lines(r);
		expect(got.sign_in?.ok).toBe(false);
		expect(got.sign_in?.text).toContain("your Claude account's settings");
	});

	it("names a missing home and versions the release does not lock", async () => {
		const r = await laidOut();
		rmSync(homePaths(r.instance).settingsFile);
		rmSync(join(r.pluginDir, "node_modules", "@agentclientprotocol", "claude-agent-acp"));
		const got = await lines(r, "does_not_confine");
		expect(got.instance_home?.ok).toBe(false);
		expect(got.instance_home?.text).toContain("missing. Run uffici setup again");
		expect(got.versions?.ok).toBe(false);
		expect(got.versions?.text).toContain("adapter not installed");
		expect(got.sandbox?.ok).toBe(false);
	});

	it("🔴 says the account's own connectors are off, and not when the settings file lost it", async () => {
		const r = await laidOut();
		let got = await lines(r);
		expect(got.connectors).toEqual({ ok: true, text: "account connectors: off" });
		const file = homePaths(r.instance).settingsFile;
		const settings = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
		writeFileSync(file, JSON.stringify({ ...settings, disableClaudeAiConnectors: false }));
		got = await lines(r);
		expect(got.connectors?.ok).toBe(false);
		// Setup keeps an existing settings file and only a start rewrites it, after the
		// sign-in: an unsigned machine is told to sign in.
		expect(got.connectors?.text).toContain("run uffici sign-in if it is not signed in");
		writeFileSync(file, "not json");
		expect((await lines(r)).connectors?.ok).toBe(false);
	});

	it("has no sentence for a code or a manifest it cannot read", () => {
		expect(manifestFailureSentence("/definitely/not/here", 21)).toBeUndefined();
		expect(manifestFailureSentence(PACKAGE, 99)).toBeUndefined();
	});

	it("prints the core's lines then the package's through its step", async () => {
		const r = await laidOut();
		const printed: string[] = [];
		const code = await doctorMain([r.instance.home, r.instance.dataDir], r.pluginDir, {
			env: {},
			policyRoot: join(r.root, "no-policy"),
			system: "linux",
			arch: "x64",
			write: (line) => printed.push(line),
		});
		expect(printed.length).toBeGreaterThan(5);
		expect(printed.some((line) => line.includes("instance home:"))).toBe(true);
		expect(code).not.toBe(0); // no key yet
	});
});

describe("the preflight step", () => {
	const bin = (r: Rig, names: string[]) => {
		const dir = join(r.root, "bin");
		mkdirSync(dir, { recursive: true });
		for (const name of names) {
			writeFileSync(join(dir, name), "#!/bin/sh\nexit 0\n");
			chmodSync(join(dir, name), 0o755);
		}
		return dir;
	};
	const ubuntu = {
		arch: "x64",
		osReleaseText: 'ID=ubuntu\nVERSION_ID="24.04"',
		kernelRelease: "6.8",
	} as const;

	it("passes with bubblewrap that starts and socat on the path", async () => {
		rig = await makeRig();
		const env = { PATH: bin(rig, ["bwrap", "socat"]) };
		const seen: string[][] = [];
		const run = (_b: string, args: readonly string[]) => {
			seen.push([...args]);
			return 0;
		};
		expect(
			preflight({
				system: "linux",
				env,
				policyRoot: join(rig.root, "none"),
				runBwrap: run,
				systemFacts: ubuntu,
			}),
		).toBe(0);
		expect(seen).toEqual([BWRAP_PROBE_ARGS]);
	});

	it("exits 21 without bubblewrap, without socat, or with a bubblewrap that cannot start", async () => {
		rig = await makeRig();
		const policyRoot = join(rig.root, "none");
		const base = { system: "linux", policyRoot, systemFacts: ubuntu, runBwrap: () => 0 } as const;
		expect(preflight({ ...base, env: { PATH: bin(rig, []) } })).toBe(PREFLIGHT_EXIT.sandbox);
		expect(preflight({ ...base, env: { PATH: bin(rig, ["bwrap"]) } })).toBe(PREFLIGHT_EXIT.sandbox);
		expect(
			preflight({ ...base, env: { PATH: bin(rig, ["bwrap", "socat"]) }, runBwrap: () => 1 }),
		).toBe(PREFLIGHT_EXIT.sandbox);
	});

	it("exits 23 on an unsupported system and 24 under machine policy", async () => {
		rig = await makeRig();
		expect(preflight({ system: "win32", systemFacts: { arch: "x64" } })).toBe(
			PREFLIGHT_EXIT.unsupportedSystem,
		);
		const policyRoot = join(rig.root, "policy");
		mkdirSync(join(policyRoot, POLICY_DIRS.darwin as string), { recursive: true });
		writeFileSync(join(policyRoot, POLICY_DIRS.darwin as string, "x"), "");
		expect(preflight({ system: "darwin", policyRoot, systemFacts: { arch: "arm64" } })).toBe(
			PREFLIGHT_EXIT.machinePolicy,
		);
		expect(
			preflight({
				system: "darwin",
				policyRoot: join(rig.root, "none"),
				systemFacts: { arch: "arm64" },
			}),
		).toBe(0);
	});
});

describe("the install step", () => {
	it("runs the frozen, script-free install from the one registry with an environment from nothing", async () => {
		rig = await makeRig();
		const npmDir = join(rig.root, "npm-bin");
		mkdirSync(npmDir);
		writeFileSync(join(npmDir, "npm"), "#!/bin/sh\nexit 0\n");
		chmodSync(join(npmDir, "npm"), 0o755);
		const calls: { args: readonly string[]; cwd: string; env: Record<string, string> }[] = [];
		const code = await install({
			pluginDir: rig.pluginDir,
			instanceHome: rig.instance.home,
			dataDir: rig.instance.dataDir,
			env: { PATH: npmDir, LANG: "C.UTF-8", npm_config_strict_ssl: "false" },
			runNpm: (_npm, args, cwd, env) => {
				calls.push({ args, cwd, env: { ...env } });
				return 0;
			},
		});
		expect(code).toBe(0);
		expect(calls[0]?.args).toEqual(npmArgs(rig.pluginDir, rig.instance.dataDir));
		expect(calls[0]?.args).toContain(`--registry=${REGISTRY}`);
		expect(calls[0]?.args).toContain("--ignore-scripts");
		expect(calls[0]?.env).toEqual({ HOME: rig.instance.dataDir, PATH: npmDir, LANG: "C.UTF-8" });
		expect(existsSync(homePaths(rig.instance).settingsFile)).toBe(true);
	});

	it("🔴 lays a plan machine's home out as the machine's plan, from the step's own environment", async () => {
		rig = await makeRig();
		const npmDir = join(rig.root, "npm-bin");
		mkdirSync(npmDir);
		writeFileSync(join(npmDir, "npm"), "#!/bin/sh\nexit 0\n");
		chmodSync(join(npmDir, "npm"), 0o755);
		const code = await install({
			pluginDir: rig.pluginDir,
			instanceHome: rig.instance.home,
			dataDir: rig.instance.dataDir,
			env: { PATH: npmDir, [PLUGIN_OPTIONS_ENV]: CLAUDE_PLAN_OPTION },
			runNpm: () => 0,
		});
		expect(code).toBe(0);
		const paths = homePaths(rig.instance);
		expect(readFileSync(paths.signInMethod, "utf8").trim()).toBe("claudePlan");
		expect(existsSync(paths.planByMachine)).toBe(true);
	});

	it("exits 20 with no package manager, a failed one, or no program after it", async () => {
		rig = await makeRig();
		const options = {
			pluginDir: rig.pluginDir,
			instanceHome: rig.instance.home,
			dataDir: rig.instance.dataDir,
		};
		expect(await install({ ...options, env: { PATH: join(rig.root, "nothing") } })).toBe(
			INSTALL_EXIT.registry,
		);
		const npmDir = join(rig.root, "npm-bin");
		mkdirSync(npmDir);
		writeFileSync(join(npmDir, "npm"), "#!/bin/sh\nexit 0\n");
		chmodSync(join(npmDir, "npm"), 0o755);
		expect(await install({ ...options, env: { PATH: npmDir }, runNpm: () => 1 })).toBe(
			INSTALL_EXIT.registry,
		);
		expect(
			await install({
				...options,
				env: { PATH: npmDir },
				runNpm: () => 0,
				system: "linux",
				arch: "arm64",
			}),
		).toBe(INSTALL_EXIT.registry);
		expect(npmEnv({ PATH: "", LANG: undefined }, "/d")).toEqual({ HOME: "/d" });
	});

	it("answers 2 when an argument is missing", async () => {
		expect(await installMain([], "/p")).toBe(INSTALL_EXIT.usage);
		expect(await sandboxCheckMain(["only-one"], "/p")).toBe(2);
	});
});

describe("the sandbox-check step", () => {
	it("maps each verdict to its exit code and hands the check the instance's paths", async () => {
		rig = await makeRig();
		for (const verdict of ["ok", "cannot_start", "does_not_confine"] as const) {
			let seen: Record<string, unknown> | undefined;
			const code = await sandboxCheckStep({
				pluginDir: rig.pluginDir,
				instanceHome: rig.instance.home,
				env: { PATH: "/usr/bin" },
				system: "linux",
				arch: "x64",
				check: async (input) => {
					seen = { ...input };
					return verdict;
				},
			});
			expect(code).toBe(SANDBOX_CHECK_EXIT[verdict]);
			expect(seen).toMatchObject({
				instanceHome: rig.instance.home,
				system: "linux",
				path: "/usr/bin",
			});
		}
	});
});
