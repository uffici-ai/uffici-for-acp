/** A harness package defined only for the core's own tests: every member answers something plain. */

import type { HarnessPackage } from "../../src/harness-package.ts";

export function testPackage(overrides: Partial<HarnessPackage> = {}): HarnessPackage {
	return {
		kind: "testkit",
		start: async () => ({ command: process.execPath, args: ["-e", ""], env: {} }),
		clearInstance: async () => {},
		layoutHome: async () => {},
		disableOwnMemory: async () => {},
		versions: async () => ({ harness: "1.2.3" }),
		detectDrift: async () => [],
		doctorChecks: () => [],
		sandboxCheck: async () => "ok",
		maxOpenSessions: 4,
		sessionOptions: () => ({ toolSeam: "acp" }),
		confirmMode: async () => ({ confirmed: true }),
		reservedFolderNames: ["/settings.toml"],
		prepareFolder: async () => ({ removed: 0 }),
		ignoredNotifications: [],
		applySettings: async () => {},
		settingsInForce: () => ({ revision: 0, keys: {} }),
		checkBeforePrompt: async () => ({ restart: false }),
		alignSession: async () => {},
		withheldPlatformTools: () => [],
		turnLimitMs: () => 60_000,
		signInState: async () => "unknown",
		contextWindowTokens: async () => 200_000,
		beforeFirstPrompt: async () => {},
		removeSession: async () => {},
		stopTurn: async () => {},
		classifyPermissionRequest: () => ({ kind: "other" }),
		answerUnexpectedRequest: () => ({ endTurn: true }),
		classifyFailure: () => "model_error",
		activityKind: () => null,
		limitsHint: "",
		reservedPromptPrefixes: [],
		mapQuestion: () => undefined,
		...overrides,
	};
}
