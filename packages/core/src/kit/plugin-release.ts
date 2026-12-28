/**
 * What a plugin directory says about its build, read the same way by every harness
 * package: a release's stamped version (which the hello reports), whether it is a
 * development build (`0.0.0`), and the plugin's run options that follow from both, with
 * a development build's local log file (`plugin.log` in the plugin's data dir). A released
 * plugin keeps no local log: its lines leave only through the companion.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { PluginOptions } from "../plugin.ts";
import { RELEASE_VERSION_MAX, RELEASE_VERSION_PATTERN } from "./release-version.ts";

/** The plugin's own lines, in a development build's data dir. */
export const PLUGIN_LOG_FILE = "plugin.log";

const RELEASED_VERSION = new RegExp(`^${RELEASE_VERSION_PATTERN}$`);

/** The version a release stamped into the plugin's manifest; none for a development build. */
export function releasedPluginVersion(pluginDir: string): string | undefined {
	let version: unknown;
	try {
		version = (
			JSON.parse(readFileSync(join(pluginDir, "uffici-plugin.json"), "utf8")) as {
				version?: unknown;
			}
		).version;
	} catch {
		return undefined;
	}
	if (typeof version !== "string" || version === "0.0.0" || version.length > RELEASE_VERSION_MAX)
		return undefined;
	return RELEASED_VERSION.test(version) ? version : undefined;
}

/** Whether the plugin directory is a development build's: its manifest says `0.0.0`. */
export function isDevelopmentPluginDir(pluginDir: string): boolean {
	const manifest = join(pluginDir, "uffici-plugin.json");
	if (!existsSync(manifest)) return false;
	try {
		return (JSON.parse(readFileSync(manifest, "utf8")) as { version?: string }).version === "0.0.0";
	} catch {
		// An unreadable manifest is not a development build's: the start reads as a release's.
		return false;
	}
}

/**
 * The plugin's options for its plugin directory and environment: a release's version,
 * which the hello reports, and a development build's log file, each or neither.
 */
export function pluginRunOptions(
	pluginDir: string,
	env: Readonly<Record<string, string | undefined>>,
): PluginOptions {
	const pluginVersion = releasedPluginVersion(pluginDir);
	if (pluginVersion !== undefined) return { pluginVersion };
	const dataDir = env.UFFICI_PLUGIN_DATA ?? "";
	if (dataDir === "" || !isDevelopmentPluginDir(pluginDir)) return {};
	return { logFile: join(dataDir, PLUGIN_LOG_FILE) };
}
