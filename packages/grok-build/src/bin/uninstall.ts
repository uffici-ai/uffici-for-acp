// The `uninstall.js` step's process entry: one statement.
import { pluginDirectory } from "../program.ts";
import { uninstallMain } from "../steps/uninstall.ts";

process.exitCode = await uninstallMain(process.argv.slice(2), pluginDirectory(import.meta.url));
