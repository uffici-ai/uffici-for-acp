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
import { readSessionMode } from "./session-mode.ts";
import { lastRecordedAnswer } from "./sign-in-state.ts";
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

/**
 * Where a person reads how to prepare Linux for the sandbox (#3419 requirement 15): the
 * public README's section, the one place outside this machine that says it.
 */
export const LINUX_PREPARATION_POINTER =
	"How to prepare Linux for it: https://github.com/uffici-ai/uffici-for-acp#prepare-the-sandbox-on-linux";

/**
 * What a running drift kind means and what clears it (#3636): it was seen while the
 * instance ran, and the instance's next start writes its configuration again and clears it.
 */
export const RUNNING_DRIFT_SENTENCE =
	"recorded while the instance ran, against the configuration it was given; it clears when the instance next starts. If it is recorded again after that, send this output to Uffici.";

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
				const text = `sandbox: ${sentence ?? `the sandbox check failed — ${NEXT_SETUP}`}`;
				// On Linux a sandbox that cannot start is the machine's preparation, said where.
				const linux = (options.system ?? process.platform) === "linux";
				return {
					ok: false,
					text: linux && verdict === "cannot_start" ? `${text} ${LINUX_PREPARATION_POINTER}` : text,
				};
			},
		},
		{
			id: "session_mode",
			run: async (instance) => {
				const mode = readSessionMode(instance.dataDir);
				if (mode === undefined) {
					return {
						ok: true,
						text: "session mode: not checked yet — it is checked when the agent next opens a conversation",
					};
				}
				return mode.confirmed
					? {
							ok: true,
							text: `session mode: the instance's own, at every open since ${mode.since.slice(0, 10)}`,
						}
					: {
							ok: false,
							text: `session mode: a conversation opened in another mode (since ${mode.since.slice(0, 10)}); it is checked again at every open — if it stays, send this output to Uffici`,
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
				// #3636: no answer yet in this plugin process — the last one, when there is one.
				const last = lastRecordedAnswer(instance.dataDir);
				// #3638 review: the record is written when the answer CHANGES, so its date is
				// since when; and a refusal from an earlier process never fails the line — a
				// person may have signed in since by hand, which nothing records.
				if (last?.answer === "signed_in") {
					return {
						ok: true,
						text: `sign-in: signed in since ${last.at.slice(0, 10)} (the adapter's last answer); confirmed again when the agent next opens a conversation`,
					};
				}
				if (last?.answer === "not_signed_in") {
					return {
						ok: true,
						text: `sign-in: not signed in since ${last.at.slice(0, 10)} (the adapter's last answer) — run uffici sign-in, unless it was signed in since; it is confirmed when the agent next opens a conversation`,
					};
				}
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
				const recorded = readRecordedDrift(instance.dataDir);
				if (recorded.length === 0) return { ok: true, text: "drift: none recorded" };
				// #3636: what was found, when, and what clears it — `uffici setup` never does;
				// the instance's next start lays the configuration out again and clears it.
				const found = recorded
					.map(
						({ kind, count, firstSeen }) =>
							`${kind} (${count === 1 ? "once" : `${count} times`}, first seen ${firstSeen.slice(0, 10)})`,
					)
					.join(", ");
				return { ok: false, text: `drift: ${found} — ${RUNNING_DRIFT_SENTENCE}` };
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
