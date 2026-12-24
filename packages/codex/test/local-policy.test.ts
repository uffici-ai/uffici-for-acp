/**
 * The local policy against the settings this package really declares (#3687): every setting
 * that widens what the agent may do on the machine is one a policy caps.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { HarnessSettingsState, localPolicyFile } from "@uffici-for-acp/core";
import { expect, it, onTestFinished } from "vitest";

import { SETTINGS_DECLARATION } from "../src/settings.ts";

it("🔴 refuses the network, both folder lists and approvals above the local policy", () => {
	const root = mkdtempSync(join(tmpdir(), "codex-policy-"));
	onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	const dataDir = join(root, "plugin-data", "codex");
	mkdirSync(dataDir, { recursive: true });
	const wide = {
		"sandbox.network": "on",
		"sandbox.extraReadFolders": ["/srv/read"],
		"sandbox.extraWriteFolders": ["/srv/write"],
		approvals: "ask",
	};
	const state = new HarnessSettingsState(SETTINGS_DECLARATION, dataDir);
	state.boot({
		block: { agentId: "a", organizationId: "o", revision: 1, settings: wide },
		source: "companion",
	});
	expect(state.forStart()).toMatchObject(wide);

	const file = localPolicyFile(dataDir);
	expect(dirname(file)).toBe(root);
	writeFileSync(file, JSON.stringify({ version: 1, settings: {} }), { mode: 0o600 });
	expect(state.forStart()).toMatchObject({
		"sandbox.network": "off",
		"sandbox.extraReadFolders": [],
		"sandbox.extraWriteFolders": [],
		approvals: "never",
	});
	expect(
		Object.entries(state.compose(undefined, 0).keys)
			.filter(([, key]) => key.state === "refused")
			.map(([key]) => key)
			.sort(),
	).toEqual(Object.keys(wide).sort());
});
