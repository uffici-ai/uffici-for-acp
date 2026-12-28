// The bundle's entry: the program the companion starts — the assembled plugin.
import { runPlugin } from "@uffici-for-acp/core";
import { pluginRunOptions } from "@uffici-for-acp/core/kit";
import { codexPackage } from "./index.ts";
import { pluginDirectory } from "./program.ts";

process.exitCode = await runPlugin(codexPackage, pluginRunOptions(pluginDirectory(), process.env));
