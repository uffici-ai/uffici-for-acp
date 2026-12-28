import { defineConfig } from "vitest/config";

/**
 * The tests that run the REAL program inside its command sandbox: only on a machine
 * `dev/prepare-linux-sandbox.sh` prepared (pr.yml's `uffici-acp` job). The default config
 * excludes them; coverage is the default run's.
 */
export default defineConfig({
	test: {
		include: ["packages/*/test/**/*.sandbox.test.ts"],
		testTimeout: 60_000,
		hookTimeout: 60_000,
	},
});
