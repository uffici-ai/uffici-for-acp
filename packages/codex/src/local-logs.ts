/**
 * The local log files a development build keeps in the plugin's data dir, so a trial
 * on a real machine can be read from the machine itself: the plugin's own lines
 * (`plugin.log`) and the adapter's standard error (`ADAPTER_STDERR_FILE`, named by
 * `start`). A released plugin directory keeps neither: its lines leave only through
 * the companion, as the machine's log-shipping setting allows.
 */

import { join } from "node:path";

import type { PluginOptions } from "@uffici-for-acp/core";

import { isDevelopmentPluginDir, releasedPluginVersion } from "./home.ts";

/** The plugin's own lines, in a development build's data dir. */
export const PLUGIN_LOG_FILE = "plugin.log";

/**
 * The plugin's options for its plugin directory and environment: a release's version,
 * which the hello reports, and a development build's log file — each or neither.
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
