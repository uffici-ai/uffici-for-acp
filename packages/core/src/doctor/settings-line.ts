/**
 * The doctor's `harness_settings` line and its `--reset-settings` flag (#3431
 * requirements 17 and 20): harness-neutral, read from `settings.json` and the
 * package's own declaration. A path never appears: a path list is named by its count.
 */

import type { Instance, SettingDeclaration } from "../harness-package.ts";
import { readLocalPolicy } from "../local-policy.ts";
import {
	defaultSettings,
	readKeptSettings,
	removeKeptSettings,
	validateSettings,
} from "../settings.ts";
import type { DoctorLine } from "./lines.ts";

/** The doctor's flag that removes the kept settings. */
export const RESET_SETTINGS_FLAG = "--reset-settings";

/** The line's text: at the defaults, or each key loosened from them. */
export function harnessSettingsText(
	declaration: readonly SettingDeclaration[],
	dataDir: string,
): string {
	const kept = readKeptSettings(dataDir);
	const settings = validateSettings(
		declaration,
		kept?.settings ?? {},
		readLocalPolicy(dataDir),
	).settings;
	const defaults = defaultSettings(declaration);
	const loosened: string[] = [];
	for (const entry of declaration) {
		const value = settings[entry.key];
		if (JSON.stringify(value) === JSON.stringify(defaults[entry.key])) continue;
		if (Array.isArray(value)) {
			loosened.push(`${entry.key} ${value.length} ${value.length === 1 ? "folder" : "folders"}`);
		} else if (typeof value === "string") {
			loosened.push(`${entry.key} ${value}`);
		} else {
			loosened.push(entry.key);
		}
	}
	return loosened.length === 0
		? "settings: at the defaults"
		: `loosened from the agent's page: ${loosened.join(", ")}`;
}

/** The core's `harness_settings` line for a package's declaration. */
export function harnessSettingsLine(declaration: readonly SettingDeclaration[]): DoctorLine {
	return {
		id: "harness_settings",
		run: async (instance: Instance) => ({
			ok: true,
			text: harnessSettingsText(declaration, instance.dataDir),
		}),
	};
}

/**
 * The doctor program's `--reset-settings`: removes `settings.json` and answers one
 * line. The plugin's next start runs the companion's block, or the defaults.
 */
export function resetSettings(dataDir: string): string {
	const removed = dataDir !== "" && removeKeptSettings(dataDir);
	return removed
		? "The kept harness settings were removed; they take effect at the plugin's next start."
		: "No kept harness settings were found; nothing was removed.";
}
