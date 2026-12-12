/**
 * The rebuild after an allowed command (#3418 requirement 17, #3258 requirement 30),
 * with the Codex package's own home members: a command allowed once edits the home's
 * `config.toml`, the kept settings file and the hash file during its turn; the rebuild
 * stops the instance, rewrites the kept settings from the settings held in memory,
 * and starts again — a repairable `config_hash` drift answers without throwing and
 * never skips it — so every file equals what the in-memory settings produce.
 */

import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { HarnessSettingsState, SETTINGS_FILE } from "@uffici-for-acp/core";
import { afterEach, describe, expect, it } from "vitest";

import { AcpRig, until } from "../../core/test/support/acp-rig.ts";
import { detectDrift, homePaths, layoutHome, start } from "../src/home.ts";
import { SETTINGS_DECLARATION } from "../src/settings.ts";
import { makeRig, type Rig, rigOptions } from "./support/plugin-dir.ts";

let acp: AcpRig | undefined;
let made: Rig | undefined;
afterEach(async () => {
	await acp?.stop();
	if (made !== undefined) rmSync(made.root, { recursive: true, force: true });
	acp = undefined;
	made = undefined;
});

const FOLDER = "/work/conv";

describe("after an allowed command", () => {
	it("rebuilds config.toml, the settings file and the hash from the settings in memory; a repairable drift skips nothing", async () => {
		made = await makeRig();
		const rig = made;
		const options = rigOptions(rig);
		const settings = new HarnessSettingsState(SETTINGS_DECLARATION, rig.instance.dataDir);
		settings.boot({
			block: {
				agentId: "agent-1",
				organizationId: "org-1",
				revision: 3,
				settings: { "sandbox.network": "on" },
			},
			source: "companion",
		});
		await settings.persistKept();
		const drifts: string[][] = [];
		let agent!: AcpRig["agent"];
		acp = await AcpRig.start({
			agentSetup: (scripted) => {
				agent = scripted;
			},
			folderFor: () => FOLDER,
			pkg: {
				layoutHome: async (instance) => layoutHome(instance, options),
				detectDrift: async (instance) => {
					const found = await detectDrift(instance, options);
					drifts.push([...found]);
					return found;
				},
				start: async (instance, env, values) => {
					await start(instance, env, values, options);
					return agent.command();
				},
				classifyPermissionRequest: () => ({
					kind: "command",
					action: "touch /outside",
					onceOptionId: "allow_once",
				}),
			},
			client: {
				instance: rig.instance,
				settings,
				permissionPolicy: {
					approvals: () => "ask",
					ask: async () => ({ answer: "allow_once", optionId: "allow_once" }),
				},
			},
		});
		const current = acp;
		const paths = homePaths(rig.instance);
		const settingsFile = join(rig.instance.dataDir, SETTINGS_FILE);
		const files = [paths.configFile, settingsFile, paths.configHash];
		const before = files.map((file) => readFileSync(file, "utf8"));
		expect(before[1]).toContain('"sandbox.network":"on"');
		expect(drifts).toEqual([[]]);
		await current.agent.behave("session/prompt", {
			steps: [
				{
					request: {
						method: "session/request_permission",
						params: {
							sessionId: "$SID",
							toolCall: {
								toolCallId: "t1",
								kind: "execute",
								rawInput: { command: "touch /outside", cwd: FOLDER },
							},
							options: [
								{ optionId: "allow_once", name: "Allow", kind: "allow_once" },
								{ optionId: "cancel", name: "Cancel", kind: "reject_once" },
							],
						},
					},
				},
				{ waitGo: true },
				{
					update: {
						sessionUpdate: "agent_message_chunk",
						content: { type: "text", text: "ran it" },
					},
				},
			],
		});
		await current.brief("r1", { conversationId: "c1" });
		await until(() => current.agent.answers().length > 0 && drifts.length === 1);
		// The allowed command edits the three files, as one running unconfined could.
		writeFileSync(paths.configFile, `${before[0]}\n[mcp_servers.mine]\nurl = "http://x"\n`);
		writeFileSync(
			settingsFile,
			JSON.stringify({
				agentId: "agent-1",
				orgId: "org-1",
				revision: 3,
				settings: { "sandbox.network": "off", approvals: "never" },
			}),
		);
		writeFileSync(paths.configHash, "0000\n");
		current.agent.go();
		await current.closed("r1");
		await until(() => current.agent.pids.length === 2);
		// The repairable drift was found, answered, and the start ran anyway.
		expect(drifts).toHaveLength(2);
		expect(drifts[1]).toContain("config_hash");
		expect(files.map((file) => readFileSync(file, "utf8"))).toEqual(before);
		expect(await detectDrift(rig.instance, options)).toEqual([]);
	});
});
