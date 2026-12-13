/**
 * The Codex package's doctor lines (#3387 requirement 14, #3421 requirement 8), printed by
 * `doctor.js` after the core's. Each reads what the running plugin left in its data
 * directory, the plugin directory or the machine — never a sign-in file, and it starts no
 * adapter. Every failing line ends with what the person does next.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import {
	type DoctorLine,
	type Instance,
	readInstanceReport,
	type SandboxVerdict,
} from "@uffici-for-acp/core";

import { DEFAULT_MODEL_ID } from "./config.ts";
import { homePaths, readRecordedDrift } from "./home.ts";
import { MACHINE_POLICY_SENTENCE, machinePolicy } from "./policy.ts";
import { ADAPTER_PACKAGE, installedVersion, lockedVersions, PROGRAM_PACKAGE } from "./program.ts";
import { SANDBOX_CHECK_EXIT } from "./steps/sandbox-check.ts";

/** What the lines read beyond the instance. */
export interface CodexDoctorOptions {
	readonly pluginDir: string;
	/** Runs the sandbox check (#3261); the package's own by default. */
	readonly sandbox: (instance: Instance) => Promise<SandboxVerdict>;
	/** Where machine policy is looked for; `/` on a machine. */
	readonly policyRoot?: string;
	readonly system?: NodeJS.Platform;
}

const NEXT_SETUP = "run uffici setup again";

/** The manifest's sentence for a step's exit code, read from the plugin's own manifest. */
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

/** The lines, in the order they print. */
export function codexDoctorLines(options: CodexDoctorOptions): readonly DoctorLine[] {
	return [
		{
			id: "sandbox",
			run: async (instance) => {
				const verdict = await options.sandbox(instance);
				if (verdict === "ok") return { ok: true, text: "sandbox: confines a command" };
				const sentence = manifestFailureSentence(options.pluginDir, SANDBOX_CHECK_EXIT[verdict]);
				return {
					ok: false,
					text: `sandbox: ${sentence ?? `the sandbox check failed — ${NEXT_SETUP}`}`,
				};
			},
		},
		{
			id: "sign_in",
			run: async (instance) => {
				const state = readInstanceReport(instance.dataDir)?.signInState;
				if (state === "not_signed_in") {
					return { ok: false, text: "sign-in: not signed in — run uffici sign-in" };
				}
				if (state === "signed_in") return { ok: true, text: "sign-in: signed in" };
				return {
					ok: true,
					text: "sign-in: not known yet — it is found when the agent next opens a conversation",
				};
			},
		},
		{
			id: "instance_home",
			run: async (instance) => {
				const paths = homePaths(instance);
				const missing = [instance.home, paths.codexHome, paths.osHome].filter(
					(path) => !existsSync(path),
				);
				return missing.length === 0
					? { ok: true, text: `instance home: ${instance.home}` }
					: { ok: false, text: `instance home: ${missing.join(", ")} missing — ${NEXT_SETUP}` };
			},
		},
		{
			id: "model",
			run: async (instance) => {
				const key = readInstanceReport(instance.dataDir)?.settingsInForce?.keys?.model;
				if (key === undefined) {
					return {
						ok: true,
						text: "model: no report yet — the companion must be running for the plugin to report one",
					};
				}
				if (key.state === "refused" && key.reason === "not_offered") {
					return {
						ok: true,
						text: `model: the chosen model is not offered on this machine — running the default, ${DEFAULT_MODEL_ID}`,
					};
				}
				if (typeof key.value !== "string") {
					return { ok: true, text: "model: no model reported yet" };
				}
				return {
					ok: true,
					text: `model: ${key.value}${key.value === DEFAULT_MODEL_ID ? " (default)" : ""}`,
				};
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
					: { ok: false, text: `versions: ${off.join(", ")} — ${NEXT_SETUP}` };
			},
		},
		{
			id: "drift",
			run: async (instance) => {
				const kinds = readRecordedDrift(instance.dataDir).map((entry) => entry.kind);
				return kinds.length === 0
					? { ok: true, text: "drift: none recorded" }
					: { ok: false, text: `drift: ${kinds.join(", ")} — ${NEXT_SETUP}` };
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
