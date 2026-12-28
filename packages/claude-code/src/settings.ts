/**
 * The session's model and effort, set after every open from the settings in force and
 * read back, and what the instance holds per key. The program's catalog is the adapter's
 * `model` option: its values are fixed aliases, never a provider's model list.
 */

import type {
	HarnessSession,
	SettingDeclaration,
	SettingInForce,
	SettingsInForce,
} from "@uffici-for-acp/core";

import manifest from "../uffici-plugin.json" with { type: "json" };
import type { ClaudeSettings } from "./config.ts";

export const MODEL_OPTION_ID = "model";
export const EFFORT_OPTION_ID = "effort";
/** An option the plugin keeps OFF: it lets the program spend far beyond a turn's bound. */
export const ULTRACODE_OPTION_ID = "ultracode";
export const ULTRACODE_OFF = "off";

/** Every model the program offers, by alias: Uffici asks for one by its alias only. */
export const CONTEXT_WINDOW_TOKENS = 200_000;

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

/** What the last alignment found, per key. */
export interface Alignment {
	readonly model: SettingInForce;
	readonly reasoningEffort: SettingInForce;
}

/**
 * Sets one option, when the session offers it and the value, and reads every option
 * back from the answer (or the session's state when the answer carries none).
 */
async function setOption(
	session: HarnessSession,
	options: ConfigOption[],
	id: string,
	value: string,
): Promise<{ readonly options: ConfigOption[]; readonly state: SettingInForce }> {
	const option = options.find((candidate) => candidate.id === id);
	const offered = offeredValues(option);
	if (option === undefined || (offered !== undefined && !offered.includes(value))) {
		return { options, state: { state: "refused", reason: "not_offered", value } };
	}
	const answer = await session.send("session/set_config_option", { configId: id, value });
	const read =
		typeof answer === "object" && answer !== null
			? configOptionsOf((answer as { configOptions?: unknown }).configOptions)
			: [];
	const after = read.length > 0 ? read : configOptionsOf(session.modeState.configOptions);
	const now = currentOf(after, id) ?? value;
	return {
		options: after,
		state:
			now === value
				? { state: "in_force", value }
				: { state: "refused", reason: "no_effect", value: now },
	};
}

/** The model, then its effort, then the long-run switch off, after EVERY open. */
export async function alignSessionOptions(
	session: HarnessSession,
	settings: ClaudeSettings,
): Promise<Alignment> {
	let options = configOptionsOf(session.modeState.configOptions);
	const model = await setOption(session, options, MODEL_OPTION_ID, settings.model);
	options = model.options;
	const effort = await setOption(session, options, EFFORT_OPTION_ID, settings.reasoningEffort);
	options = effort.options;
	if (currentOf(options, ULTRACODE_OPTION_ID) !== undefined) {
		await setOption(session, options, ULTRACODE_OPTION_ID, ULTRACODE_OFF);
	}
	return { model: model.state, reasoningEffort: effort.state };
}

/** The package's answer per key: concrete values, never a path. */
export function claudeSettingsInForce(
	settings: ClaudeSettings,
	alignment: Alignment | undefined,
): SettingsInForce {
	return {
		revision: 0,
		keys: {
			model: alignment?.model ?? { state: "in_force", value: settings.model },
			reasoningEffort: alignment?.reasoningEffort ?? {
				state: "in_force",
				value: settings.reasoningEffort,
			},
			"tools.webSearch": { state: "in_force", value: settings["tools.webSearch"] },
			signIn: { state: "in_force", value: settings.signIn },
		},
	};
}

/** The manifest's own declaration: what the core checks a block against. */
export const SETTINGS_DECLARATION: readonly SettingDeclaration[] = (
	manifest as { settings: SettingDeclaration[] }
).settings;
