// The `doctor.js` step's process entry: one statement. The asset test runs it as the bundle.
import { pluginDirectory } from "../program.ts";
import { doctorMain } from "../steps/doctor.ts";

process.exitCode = await doctorMain(process.argv.slice(2), pluginDirectory(import.meta.url));
