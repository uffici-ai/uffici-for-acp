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

import { hasKeyFile, homePaths, readRecordedDrift, signInMethodOf } from "./home.ts";
import {
	hasPlanSession,
	PLAN_SIGN_OUT_REMEDY,
	planRefused,
	planSignOutFailed,
} from "./plan-session.ts";
import { MACHINE_POLICY_SENTENCE, machinePolicy } from "./policy.ts";
import { pinnedVersion, programState } from "./program.ts";
import { SANDBOX_CHECK_EXIT } from "./steps/sandbox-check.ts";

export interface GrokDoctorOptions {
	readonly pluginDir: string;
	readonly sandbox: (instance: Instance) => Promise<SandboxVerdict>;
	readonly policyRoot?: string;
	readonly system?: NodeJS.Platform | undefined;
	readonly arch?: string | undefined;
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

/** A plan's sign-in Uffici could not end at xAI: the person ends it there. */
const SIGN_OUT_FAILED_LINE = {
	ok: false,
	text: `sign-in: the Grok plan's sign-in could not be ended. ${PLAN_SIGN_OUT_REMEDY}`,
};

/** The sign-in line under a Grok plan: never a token, an address or a name. */
function planSignInLine(instance: Instance): { ok: boolean; text: string } {
	if (planSignOutFailed(instance.home)) return SIGN_OUT_FAILED_LINE;
	if (!hasPlanSession(instance.home)) {
		return { ok: false, text: "sign-in: no Grok plan sign-in. Run uffici sign-in" };
	}
	if (planRefused(instance.home)) {
		return {
			ok: false,
			text: "sign-in: the Grok plan's sign-in has ended. Run uffici sign-in again",
		};
	}
	const state = readInstanceReport(instance.dataDir)?.signInState;
	return state === "not_signed_in"
		? { ok: false, text: "sign-in: the Grok plan's sign-in was refused. Run uffici sign-in again" }
		: { ok: true, text: "sign-in: a Grok plan (a personal subscription), kept on this machine" };
}

export function grokDoctorLines(options: GrokDoctorOptions): readonly DoctorLine[] {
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
				if (signInMethodOf(instance) === "grokPlan") return planSignInLine(instance);
				if (planSignOutFailed(instance.home)) return SIGN_OUT_FAILED_LINE;
				if (!hasKeyFile(instance))
					return { ok: false, text: "sign-in: no key. Run uffici sign-in" };
				const state = readInstanceReport(instance.dataDir)?.signInState;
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
			id: "instance_home",
			run: async (instance) => {
				const paths = homePaths(instance);
				const missing = [instance.home, paths.template, paths.notice].filter(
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
				let version: string;
				try {
					version = pinnedVersion(options.pluginDir);
				} catch {
					return { ok: false, text: `versions: the release's pin is unreadable. ${NEXT_SETUP}` };
				}
				const state = await programState(options.pluginDir, options.system, options.arch);
				if (state === "ok") {
					return { ok: true, text: `versions: harness ${version}, as the release pins it` };
				}
				return {
					ok: false,
					text:
						state === "missing"
							? `versions: harness not installed (the release pins ${version}). ${NEXT_SETUP}`
							: `versions: harness changed since setup (the release pins ${version}). ${NEXT_SETUP}`,
				};
			},
		},
		{
			id: "machine_policy",
			run: async () =>
				machinePolicy(options.policyRoot)
					? {
							ok: false,
							text: `machine policy: ${MACHINE_POLICY_SENTENCE} Remove the policy, or run this agent on another machine.`,
						}
					: { ok: true, text: "machine policy: none" },
		},
	];
}
