/**
 * The session's model, set after every open from the settings in force and read back,
 * and what the instance holds per key. The program offers the model as its `model`
 * option, from the catalog the vendor's API answers; the effort is no option, so the
 * configuration file names it, and a model that takes no such effort runs its default.
 */

import type {
	HarnessSession,
	SettingDeclaration,
	SettingInForce,
	SettingsInForce,
} from "@uffici-for-acp/core";

import manifest from "../uffici-plugin.json" with { type: "json" };
import { effortOffered, type GrokSettings } from "./config.ts";

export const MODEL_OPTION_ID = "model";

interface ConfigOption {
	readonly id: string;
	readonly currentValue?: unknown;
	readonly options?: unknown;
}

function configOptionsOf(value: unknown): ConfigOption[] {
	return Array.isArray(value)
		? value.filter(
				(option): option is ConfigOption =>
					typeof option === "object" && option !== null && typeof option.id === "string",
			)
		: [];
}

function offeredValues(option: ConfigOption | undefined): string[] | undefined {
	if (option === undefined || !Array.isArray(option.options)) return undefined;
	return option.options.flatMap((entry: unknown) => {
		if (typeof entry === "string") return [entry];
		if (typeof entry === "object" && entry !== null) {
			const value = (entry as { value?: unknown }).value;
			return typeof value === "string" ? [value] : [];
		}
		return [];
	});
}

function currentOf(options: readonly ConfigOption[], id: string): string | undefined {
	const value = options.find((option) => option.id === id)?.currentValue;
	return typeof value === "string" ? value : undefined;
}

/** What the last alignment found. */
export interface Alignment {
	readonly model: SettingInForce;
}

/** The model, after EVERY open: set when the session offers it, and read back. */
export async function alignSessionOptions(
	session: HarnessSession,
	settings: GrokSettings,
): Promise<Alignment> {
	const options = configOptionsOf(session.modeState.configOptions);
	const option = options.find((candidate) => candidate.id === MODEL_OPTION_ID);
	const offered = offeredValues(option);
	const value = settings.model;
	if (option === undefined || (offered !== undefined && !offered.includes(value))) {
		return { model: { state: "refused", reason: "not_offered", value } };
	}
	if (currentOf(options, MODEL_OPTION_ID) === value) return { model: { state: "in_force", value } };
	const answer = await session.send("session/set_config_option", {
		configId: MODEL_OPTION_ID,
		value,
	});
	const read =
		typeof answer === "object" && answer !== null
			? configOptionsOf((answer as { configOptions?: unknown }).configOptions)
			: [];
	const after = read.length > 0 ? read : configOptionsOf(session.modeState.configOptions);
	const now = currentOf(after, MODEL_OPTION_ID) ?? value;
	return {
		model:
			now === value
				? { state: "in_force", value }
				: { state: "refused", reason: "no_effect", value: now },
	};
}

/** The package's answer per key: concrete values, never a path. */
export function grokSettingsInForce(
	settings: GrokSettings,
	alignment: Alignment | undefined,
): SettingsInForce {
	return {
		revision: 0,
		keys: {
			model: alignment?.model ?? { state: "in_force", value: settings.model },
			reasoningEffort: effortOffered(settings)
				? { state: "in_force", value: settings.reasoningEffort }
				: { state: "refused", reason: "not_offered", value: settings.reasoningEffort },
			"tools.webSearch": { state: "in_force", value: settings["tools.webSearch"] },
			signIn: { state: "in_force", value: settings.signIn },
		},
	};
}

/** The manifest's own declaration: what the core checks a block against. */
export const SETTINGS_DECLARATION: readonly SettingDeclaration[] = (
	manifest as { settings: SettingDeclaration[] }
).settings;
