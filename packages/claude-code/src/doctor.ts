/**
 * The package's `uffici doctor` lines, after the core's: each answers ok or not with one
 * sentence that says what to do. No line reads the key file's content.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import {
	type DoctorLine,
	type Instance,
	readInstanceReport,
	type SandboxVerdict,
} from "@uffici-for-acp/core";

import { runningDriftDoctorLine } from "@uffici-for-acp/core/kit";
import {
	hasKeyFile,
	hasPlanLogin,
	homePaths,
	planByMachine,
	planSignOutFailed,
	readRecordedDrift,
	signInMethodOf,
} from "./home.ts";
import { MACHINE_POLICY_SENTENCE, machinePolicy } from "./policy.ts";
import { ADAPTER_PACKAGE, installedVersion, lockedVersions, PROGRAM_PACKAGE } from "./program.ts";
import { SANDBOX_CHECK_EXIT } from "./steps/sandbox-check.ts";

export interface ClaudeDoctorOptions {
	readonly pluginDir: string;
	readonly sandbox: (instance: Instance) => Promise<SandboxVerdict>;
	readonly policyRoot?: string;
	readonly system?: NodeJS.Platform;
}

const NEXT_SETUP = "Run uffici setup again";

/** A manifest failure sentence for an install step's exit code. */
export function manifestFailureSentence(pluginDir: string, code: number): string | undefined {
	try {
		const manifest = JSON.parse(readFileSync(join(pluginDir, "uffici-plugin.json"), "utf8")) as {
			install?: { failures?: Record<string, string> }[];
		};
		for (const step of manifest.install ?? []) {
			const sentence = step.failures?.[String(code)];
			if (sentence !== undefined) return sentence;
		}
	} catch {
		// An unreadable manifest has no sentence; the line says what to do anyway.
	}
	return undefined;
}

/** Whether the instance's settings file switches the account's own connectors off. */
export function accountConnectorsOff(settingsFile: string): boolean {
	try {
		const parsed = JSON.parse(readFileSync(settingsFile, "utf8")) as Record<string, unknown>;
		return parsed.disableClaudeAiConnectors === true;
	} catch {
		return false;
	}
}

export function claudeDoctorLines(options: ClaudeDoctorOptions): readonly DoctorLine[] {
	return [
		{
			id: "sandbox",
			run: async (instance) => {
				const verdict = await options.sandbox(instance);
				if (verdict === "ok") return { ok: true, text: "sandbox: confines a command" };
				const sentence = manifestFailureSentence(options.pluginDir, SANDBOX_CHECK_EXIT[verdict]);
				return {
					ok: false,
					text: `sandbox: ${sentence ?? `the sandbox check failed. ${NEXT_SETUP}`}`,
				};
			},
		},
		{
			id: "sign_in",
			run: async (instance) => {
				const state = readInstanceReport(instance.dataDir)?.signInState;
				if (signInMethodOf(instance) === "claudePlan") {
					if (!hasPlanLogin(instance)) {
						return {
							ok: false,
							text: planByMachine(instance)
								? "sign-in: this machine was set up to sign in with a Claude plan and the plan is not signed in. Run uffici sign-in"
								: "sign-in: the agent's Sign-in setting is Claude plan and the plan is not signed in. Run uffici sign-in",
						};
					}
					return state === "not_signed_in"
						? {
								ok: false,
								text: "sign-in: the Claude plan's sign-in was refused or has ended. Run uffici sign-in",
							}
						: { ok: true, text: "sign-in: signed in with a Claude plan" };
				}
				if (planSignOutFailed(instance)) {
					return {
						ok: false,
						text: "sign-in: the Claude plan could not be signed out when it stopped being this agent's sign-in. End this machine's sign-in in your Claude account's settings, then run uffici sign-in",
					};
				}
				if (!hasKeyFile(instance)) {
					return { ok: false, text: "sign-in: no key. Run uffici sign-in" };
				}
				if (state === "not_signed_in") {
					return {
						ok: false,
						text: "sign-in: the key was refused. Run uffici sign-in with a valid key",
					};
				}
				return state === "signed_in"
					? { ok: true, text: "sign-in: signed in" }
					: {
							ok: true,
							text: "sign-in: a key is in place; it is checked when the agent next opens a conversation",
						};
			},
		},
		{
			id: "drift",
			run: async (instance) => runningDriftDoctorLine(readRecordedDrift(instance.dataDir)),
		},
		{
			id: "connectors",
			run: async (instance) =>
				accountConnectorsOff(homePaths(instance).settingsFile)
					? { ok: true, text: "account connectors: off" }
					: {
							ok: false,
							text: `account connectors: the settings file does not switch the Claude account's own connectors off. The agent's next start writes it again: run uffici sign-in if it is not signed in, else run uffici setup again`,
						},
		},
		{
			id: "instance_home",
			run: async (instance) => {
				const paths = homePaths(instance);
				const missing = [instance.home, paths.claudeHome, paths.settingsFile].filter(
					(path) => !existsSync(path),
				);
				return missing.length === 0
					? { ok: true, text: `instance home: ${instance.home}` }
					: { ok: false, text: `instance home: ${missing.join(", ")} missing. ${NEXT_SETUP}` };
			},
		},
		{
			id: "model",
			run: async (instance) => {
				const key = readInstanceReport(instance.dataDir)?.settingsInForce?.keys?.model;
				if (key === undefined || typeof key.value !== "string") {
					return {
						ok: true,
						text: "model: no report yet. The companion must be running for the plugin to report one",
					};
				}
				return key.state === "refused"
					? {
							ok: false,
							text: `model: ${key.value} is not offered by this instance. Choose another model`,
						}
					: { ok: true, text: `model: ${key.value}` };
			},
		},
		{
			id: "versions",
			run: async () => {
				const locked = lockedVersions(options.pluginDir);
				const adapter = installedVersion(options.pluginDir, ADAPTER_PACKAGE);
				const harness = installedVersion(options.pluginDir, PROGRAM_PACKAGE);
				const off: string[] = [];
				if (adapter !== locked.adapter) {
					off.push(`adapter ${adapter ?? "not installed"} (the release locks ${locked.adapter})`);
				}
				if (harness !== locked.program) {
					off.push(`harness ${harness ?? "not installed"} (the release locks ${locked.program})`);
				}
				return off.length === 0
					? {
							ok: true,
							text: `versions: adapter ${locked.adapter}, harness ${locked.program}, as the release locks them`,
						}
					: { ok: false, text: `versions: ${off.join(", ")}. ${NEXT_SETUP}` };
			},
		},
		{
			id: "machine_policy",
			run: async () =>
				machinePolicy(options.policyRoot, options.system)
					? {
							ok: false,
							text: `machine policy: ${MACHINE_POLICY_SENTENCE} Remove the policy, or run this agent on another machine.`,
						}
					: { ok: true, text: "machine policy: none" },
		},
	];
}
