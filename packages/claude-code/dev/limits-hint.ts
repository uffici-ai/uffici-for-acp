/**
 * The limits hint under the default settings, printed for the root's first-conversation
 * runner, which hands it to the mock to find on the system side of every turn:
 * `node packages/claude-code/dev/limits-hint.ts`.
 */

import { DEFAULT_SETTINGS } from "../src/config.ts";
import { buildLimitsHint } from "../src/hint.ts";

process.stdout.write(`${buildLimitsHint(DEFAULT_SETTINGS)}\n`);
