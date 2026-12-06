// The `sandbox-check.js` step's process entry: one statement. The asset test runs it as the bundle.
import { pluginDirectory } from "../program.ts";
import { sandboxCheckMain } from "../steps/sandbox-check.ts";

process.exitCode = await sandboxCheckMain(process.argv.slice(2), pluginDirectory(import.meta.url));
