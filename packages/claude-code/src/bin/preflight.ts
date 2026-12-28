// The `preflight` step's process entry: one statement. The asset test runs it as the bundle.
import { preflight } from "../steps/preflight.ts";

process.exitCode = preflight();
