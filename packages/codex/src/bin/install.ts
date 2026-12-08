// The `install` step's process entry: one statement. The asset test runs it as the bundle.
import { pluginDirectory } from "../program.ts";
import { installMain } from "../steps/install.ts";

process.exitCode = await installMain(process.argv.slice(2), pluginDirectory(import.meta.url));
