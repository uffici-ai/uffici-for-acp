import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

/**
 * The contract probe's own test (#3290), apart from `pnpm run check`'s suite: it
 * starts the probe against the stub adapter some forty times.
 */
export default defineConfig({
	root: fileURLToPath(new URL("../..", import.meta.url)),
	test: {
		include: ["dev/probe/contract.probe-test.ts"],
		testTimeout: 120_000,
		maxConcurrency: 6,
	},
});
