/**
 * The doctor's `local_policy` line (#3687): what this machine's owner lets Uffici set, and
 * which kept settings that refuses now. A folder is named by its count, never its path.
 */

import type { Instance, SettingDeclaration } from "../harness-package.ts";
import {
	LOCAL_POLICY_FILE,
	type LocalPolicy,
	policyAllows,
	readLocalPolicy,
	type SettingCap,
} from "../local-policy.ts";
import { readKeptSettings, validateSettings } from "../settings.ts";
import type { DoctorLine } from "./lines.ts";

function capText(declaration: SettingDeclaration, cap: SettingCap | undefined): string {
	if (cap !== undefined && "allow" in cap && declaration.type === "enum") {
		const { valuePattern } = declaration;
		const allowed = (declaration.values ?? []).filter(
			(value) => value === declaration.default || cap.allow.includes(value),
		);
		// A setting that takes values past its list (a model): the cap's own are allowed too.
		for (const value of cap.allow) {
			if (valuePattern?.test(value) === true && !allowed.includes(value)) allowed.push(value);
		}
		return `${declaration.key} ${allowed.join(" or ")}`;
	}
	if (cap !== undefined && "under" in cap && declaration.type === "pathList") {
		const count = cap.under.length;
		if (count > 0) {
			return `${declaration.key} inside ${count} ${count === 1 ? "folder" : "folders"}`;
		}
	}
	return `${declaration.key} at its default only`;
}

/** The line's answer for a policy and the settings kept on this machine. */
export function localPolicyText(
	declaration: readonly SettingDeclaration[],
	policy: LocalPolicy,
	kept: Readonly<Record<string, unknown>>,
): { readonly ok: boolean; readonly text: string } {
	if (policy.state === "none") {
		return {
			ok: true,
			text: `local policy: none — nothing on this machine caps what the agent's page sets (${LOCAL_POLICY_FILE} in the Uffici home would)`,
		};
	}
	const refused = validateSettings(declaration, kept, policy).capped;
	const refusedText = refused.length === 0 ? "" : `; refused now: ${refused.join(", ")}`;
	if (policy.state === "untrusted") {
		return {
			ok: false,
			text: `local policy: ${LOCAL_POLICY_FILE} cannot be used, so every setting runs its default — it must be valid, a regular file, yours, and writable by you alone${refusedText}`,
		};
	}
	const caps = declaration
		.filter((entry) => policy.caps.has(entry.key) || !policyAllows(policy, entry, undefined))
		.map((entry) => capText(entry, policy.caps.get(entry.key)));
	// A mistyped key caps nothing: said, or the owner believes a setting is held.
	const unknown = [...policy.caps.keys()].filter(
		(key) => !declaration.some((entry) => entry.key === key),
	);
	const unknownText =
		unknown.length === 0
			? ""
			: `; no setting here is named ${unknown.map((key) => JSON.stringify(key)).join(", ")} — correct it in ${LOCAL_POLICY_FILE}`;
	return {
		ok: unknown.length === 0,
		text: `local policy: ${caps.length === 0 ? "caps no setting" : caps.join(", ")}${refusedText}${unknownText}`,
	};
}

/** The core's `local_policy` line for a package's declaration. */
export function localPolicyLine(declaration: readonly SettingDeclaration[]): DoctorLine {
	return {
		id: "local_policy",
		run: async (instance: Instance) =>
			localPolicyText(
				declaration,
				readLocalPolicy(instance.dataDir),
				readKeptSettings(instance.dataDir)?.settings ?? {},
			),
	};
}
