// The bundle's entry: the program the companion starts — the assembled plugin.
import { runPlugin } from "@uffici-for-acp/core";

import { codexPackage } from "./index.ts";
import { pluginRunOptions } from "./local-logs.ts";
import { pluginDirectory } from "./program.ts";

process.exitCode = await runPlugin(codexPackage, pluginRunOptions(pluginDirectory(), process.env));
