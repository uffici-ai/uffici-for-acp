import { defineConfig } from "vitest/config";

/** The floor every package's source holds, on each of the four measures. */
const FLOOR = { lines: 90, functions: 90, branches: 90, statements: 90 };

export default defineConfig({
	test: {
		include: ["packages/*/test/**/*.test.ts", "packages/*/dev/**/*.test.ts", "dev/**/*.test.ts"],
		testTimeout: 30_000,
		hookTimeout: 60_000,
		coverage: {
			provider: "v8",
			reporter: ["text-summary", "text"],
			include: ["packages/*/src/**/*.ts"],
			exclude: [
				// The process entry of a harness package: one statement handing the
				// package to the core's entry. The asset test runs it as the bundle.
				"packages/*/src/main.ts",
				// An install-time step's process entry, the same: one statement handing the
				// argv to the step. The asset test runs each as its bundle.
				"packages/*/src/bin/*.ts",
			],
			// Per package: one package's surplus never hides another's gap.
			thresholds: {
				"**/core/src/**": FLOOR,
				"**/codex/src/**": FLOOR,
			},
		},
	},
});
