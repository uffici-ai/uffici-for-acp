/**
 * The instance home and the start (#3261 requirements 5, 8, 10, 11, 12, 16, 19), over
 * a plugin directory as the install leaves it, with a stand-in program.
 */

import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { InstanceNotReady } from "@uffici-for-acp/core";
import { PLUGIN_LOG_FILE, pluginRunOptions } from "@uffici-for-acp/core/kit";
import { afterEach, describe, expect, it } from "vitest";
import { buildInstanceConfig, DEFAULT_SETTINGS, FIXED_MODE } from "../src/config.ts";
import { HOME_OWN_NAMES } from "../src/drift.ts";
import { ADAPTER_ENV_NAMES } from "../src/env.ts";
import {
	ADAPTER_STDERR_FILE,
	CONFIG_HASH_FILE,
	DRIFT_FILE,
	detectDrift,
	devModelSeam,
	disableOwnMemory,
	homePaths,
	instancePlace,
	isDevelopmentPluginDir,
	layoutHome,
	MOCK_PROVIDER_ID,
	readRecordedDrift,
	recordRunningDrift,
	releasedPluginVersion,
	start,
	ufficiHomeOf,
} from "../src/home.ts";
import { MANAGED_PREFERENCE, POLICY_DIR } from "../src/policy.ts";
import {
	adapterEntry,
	hashFile,
	PROGRAM_HASH_FILE,
	programDir,
	programPath,
} from "../src/program.ts";
import { CANARY_NAME } from "../src/sandbox-check.ts";
import { configHash, parseConfig } from "../src/toml.ts";
import { makeRig, type Rig, rigOptions } from "./support/plugin-dir.ts";

const rigs: Rig[] = [];
async function rig(options: Parameters<typeof makeRig>[0] = {}): Promise<Rig> {
	const made = await makeRig(options);
	rigs.push(made);
	return made;
}
afterEach(() => {
	for (const made of rigs.splice(0)) rmSync(made.root, { recursive: true, force: true });
});

const ENV = { PATH: "/usr/bin:/bin", USER: "svc", LANG: "C.UTF-8" };

describe("the Uffici home, from the instance home", () => {
	it("strips the manifest's instanceHome and refuses a home that is not there", () => {
		expect(ufficiHomeOf("/srv/u/instances/codex")).toBe("/srv/u");
		expect(() => ufficiHomeOf("/srv/u/instances/other")).toThrow(InstanceNotReady);
		expect(() => ufficiHomeOf("/instances/codex")).toThrow(InstanceNotReady);
	});
});

describe("layoutHome", () => {
	it("makes the two homes at 0700, the notice, and the default configuration with its hash", async () => {
		const made = await rig();
		layoutHome(made.instance, rigOptions(made));
		const paths = homePaths(made.instance);
		expect(readdirSync(made.instance.home).sort()).toEqual(["NOTICE.txt", "codex-home", "os-home"]);
		for (const dir of [made.instance.home, paths.codexHome, paths.osHome]) {
			expect(statSync(dir).mode & 0o777).toBe(0o700);
		}
		expect(readdirSync(paths.codexHome)).toEqual(["config.toml"]);
		const text = readFileSync(paths.configFile, "utf8");
		expect(parseConfig(text)).toEqual(
			buildInstanceConfig(DEFAULT_SETTINGS, instancePlace(made.instance, rigOptions(made))).config,
		);
		expect(readFileSync(join(made.instance.dataDir, CONFIG_HASH_FILE), "utf8").trim()).toBe(
			configHash(text),
		);
	});

	it("keeps a configuration already written: only a start rewrites it", async () => {
		const made = await rig();
		layoutHome(made.instance, rigOptions(made));
		writeFileSync(homePaths(made.instance).configFile, 'model = "kept"\n');
		layoutHome(made.instance, rigOptions(made));
		expect(readFileSync(homePaths(made.instance).configFile, "utf8")).toBe('model = "kept"\n');
	});
});

describe("start", () => {
	it("writes config.toml whole from the settings it is passed and answers the adapter's command", async () => {
		const made = await rig();
		const options = rigOptions(made);
		layoutHome(made.instance, options);
		const command = await start(
			made.instance,
			ENV,
			{ model: "gpt-5.5", "sandbox.network": "on" },
			options,
		);
		const paths = homePaths(made.instance);
		const written = parseConfig(readFileSync(paths.configFile, "utf8"));
		expect(written).toEqual(
			buildInstanceConfig(
				{ ...DEFAULT_SETTINGS, model: "gpt-5.5", "sandbox.network": "on" },
				instancePlace(made.instance, options),
			).config,
		);
		expect(command).toEqual({
			command: "/usr/bin/node-stand-in",
			args: [adapterEntry(made.pluginDir)],
			env: {
				...ENV,
				CODEX_HOME: paths.codexHome,
				HOME: paths.osHome,
				INITIAL_AGENT_MODE: FIXED_MODE,
				NO_BROWSER: "1",
				DISABLE_MCP_CONFIG_FILTERING: "true",
			},
			cwd: paths.osHome,
		});
		expect(Object.keys(command.env).sort()).toEqual([...ADAPTER_ENV_NAMES].sort());
	});

	it("names the adapter's stderr file in the data dir for a development build, and none for a release", async () => {
		const development = await rig({ version: "0.0.0" });
		const options = rigOptions(development);
		layoutHome(development.instance, options);
		const command = await start(development.instance, ENV, {}, options);
		expect(command.stderrFile).toBe(join(development.instance.dataDir, ADAPTER_STDERR_FILE));
		const released = await rig();
		const releasedOptions = rigOptions(released);
		layoutHome(released.instance, releasedOptions);
		expect((await start(released.instance, ENV, {}, releasedOptions)).stderrFile).toBeUndefined();
	});

	it("keeps the plugin's own log in the data dir for a development build, and none for a release or without a data dir", async () => {
		const development = await rig({ version: "0.0.0" });
		const env = { UFFICI_PLUGIN_DATA: development.instance.dataDir };
		expect(pluginRunOptions(development.pluginDir, env)).toEqual({
			logFile: join(development.instance.dataDir, PLUGIN_LOG_FILE),
		});
		expect(pluginRunOptions(development.pluginDir, {})).toEqual({});
		const released = await rig();
		expect(pluginRunOptions(released.pluginDir, env)).toEqual({ pluginVersion: "1.0.0" });
	});

	it("reports the version a release stamped, and none for a source build or a value that is not a version", async () => {
		const made = await rig({ version: "0.31.0-dev.12" });
		expect(releasedPluginVersion(made.pluginDir)).toBe("0.31.0-dev.12");
		for (const version of ["0.0.0", "latest", "1.0", 7, "1.0.0-.", `1.0.0-${"x".repeat(64)}`]) {
			writeFileSync(join(made.pluginDir, "uffici-plugin.json"), JSON.stringify({ version }));
			expect(releasedPluginVersion(made.pluginDir)).toBeUndefined();
		}
		rmSync(join(made.pluginDir, "uffici-plugin.json"));
		expect(releasedPluginVersion(made.pluginDir)).toBeUndefined();
	});

	it("reads a plugin directory whose manifest is corrupt as a release's, never a crash", async () => {
		const made = await rig({ version: "0.0.0" });
		writeFileSync(join(made.pluginDir, "uffici-plugin.json"), "{ not json");
		expect(isDevelopmentPluginDir(made.pluginDir)).toBe(false);
		expect(pluginRunOptions(made.pluginDir, { UFFICI_PLUGIN_DATA: made.instance.dataDir })).toEqual(
			{},
		);
	});

	it("narrows a configuration left readable by others to the owner, on every start", async () => {
		const made = await rig();
		const options = rigOptions(made);
		layoutHome(made.instance, options);
		const paths = homePaths(made.instance);
		chmodSync(paths.configFile, 0o644);
		await start(made.instance, ENV, {}, options);
		expect(statSync(paths.configFile).mode & 0o777).toBe(0o600);
	});

	it("removes a sandbox check's leftover canary before it judges the home's names", async () => {
		const made = await rig();
		const options = rigOptions(made);
		layoutHome(made.instance, options);
		const paths = homePaths(made.instance);
		writeFileSync(join(paths.codexHome, CANARY_NAME), "canary\n");
		await start(made.instance, ENV, {}, options);
		expect(existsSync(join(paths.codexHome, CANARY_NAME))).toBe(false);
	});

	it("rewrites a configuration someone changed, and its hash, from the settings alone", async () => {
		const made = await rig();
		const options = rigOptions(made);
		layoutHome(made.instance, options);
		const paths = homePaths(made.instance);
		writeFileSync(paths.configFile, 'approval_policy = "on-request"\n');
		expect(await detectDrift(made.instance, options)).toContain("config_hash");
		await start(made.instance, ENV, {}, options);
		expect(parseConfig(readFileSync(paths.configFile, "utf8")).approval_policy).toBe("never");
		expect(await detectDrift(made.instance, options)).toEqual([]);
	});

	it("empties os-home and removes configuration entries from codex-home, never Codex's own", async () => {
		const made = await rig();
		const options = rigOptions(made);
		layoutHome(made.instance, options);
		const paths = homePaths(made.instance);
		mkdirSync(join(paths.osHome, ".codex"));
		writeFileSync(join(paths.osHome, ".profile"), "x");
		writeFileSync(join(paths.codexHome, "AGENTS.md"), "x");
		mkdirSync(join(paths.codexHome, "memories"));
		writeFileSync(join(paths.codexHome, "history.jsonl"), "x");
		writeFileSync(join(paths.codexHome, "auth.json"), "kept");
		mkdirSync(join(paths.codexHome, "sessions"));
		expect(await detectDrift(made.instance, options)).toEqual([
			"history_file",
			"instruction_file",
			"memory_file",
			"os_home_entry",
		]);
		await start(made.instance, ENV, {}, options);
		expect(readdirSync(paths.osHome)).toEqual([]);
		expect(readdirSync(paths.codexHome).sort()).toEqual(["auth.json", "config.toml", "sessions"]);
		expect(readFileSync(join(paths.codexHome, "auth.json"), "utf8")).toBe("kept");
	});

	it("unlinks a configuration name that is a link, never what it points at", async () => {
		const made = await rig();
		const options = rigOptions(made);
		layoutHome(made.instance, options);
		const victim = join(made.root, "victim");
		mkdirSync(victim);
		writeFileSync(join(victim, "keep"), "x");
		symlinkSync(victim, join(homePaths(made.instance).codexHome, "skills"));
		expect(disableOwnMemory(made.instance)).toBe(1);
		expect(readFileSync(join(victim, "keep"), "utf8")).toBe("x");
	});

	it("starts again over the home a real run leaves: SQLite's sidecars and its maintenance lock are Codex's own (#3460)", async () => {
		const made = await rig();
		const options = rigOptions(made);
		layoutHome(made.instance, options);
		const { codexHome } = homePaths(made.instance);
		const left = [".sqlite-maintenance.lock"];
		for (const store of HOME_OWN_NAMES.filter((name) => name.endsWith(".sqlite"))) {
			left.push(store, `${store}-wal`, `${store}-shm`);
		}
		for (const name of left) writeFileSync(join(codexHome, name), "x");
		expect(await detectDrift(made.instance, options)).toEqual([]);
		await start(made.instance, ENV, {}, options);
		for (const name of left) expect(existsSync(join(codexHome, name))).toBe(true);
	});

	it("starts, restarts and re-checks the home a SIGNED-IN Codex leaves after real turns, with no drift (#3515)", async () => {
		const made = await rig();
		const options = rigOptions(made);
		layoutHome(made.instance, options);
		await start(made.instance, ENV, {}, options);
		const { codexHome } = homePaths(made.instance);
		// What the first real install's home held after six answered conversations, by name.
		const files = [
			"auth.json",
			"auth.lock",
			".sandbox_migration",
			"session_index.jsonl",
			"session_index.jsonl.lock",
			"models_cache.json",
			"installation_id",
			"version.json",
			".login.lock",
		];
		for (const name of files) writeFileSync(join(codexHome, name), "x");
		for (const store of HOME_OWN_NAMES.filter((name) => name.endsWith(".sqlite"))) {
			writeFileSync(join(codexHome, store), "x");
			writeFileSync(join(codexHome, `${store}-wal`), "x");
			writeFileSync(join(codexHome, `${store}-shm`), "x");
		}
		for (const [dir, file] of [
			["sessions/2026/12/09", "rollout.jsonl"],
			["cache", "entry"],
			["log", "codex-tui.log"],
			["thread-writer-locks", "lock"],
			["shell_snapshots", "snapshot.sh"],
			["tmp", "scratch"],
		] as const) {
			mkdirSync(join(codexHome, dir), { recursive: true });
			writeFileSync(join(codexHome, dir, file), "x");
		}
		expect(await detectDrift(made.instance, options)).toEqual([]);
		await start(made.instance, ENV, {}, options);
		expect(await detectDrift(made.instance, options)).toEqual([]);
		await start(made.instance, ENV, {}, options);
		for (const name of files) expect(existsSync(join(codexHome, name))).toBe(true);
		expect(readFileSync(join(codexHome, "log", "codex-tui.log"), "utf8")).toBe("x");
	});

	it("refuses a name in neither list, as drift it cannot repair", async () => {
		const made = await rig();
		const options = rigOptions(made);
		layoutHome(made.instance, options);
		writeFileSync(join(homePaths(made.instance).codexHome, "surprise.toml"), "x");
		// It names the kind for the doctor (#3515), never the name.
		const refused = { reason: "drift", detail: "unknown_file" };
		await expect(detectDrift(made.instance, options)).rejects.toMatchObject(refused);
		await expect(start(made.instance, ENV, {}, options)).rejects.toMatchObject(refused);
	});

	it("starts both versions after an upgrade to another program and a forced rollback", async () => {
		const made = await rig();
		const older = rigOptions(made);
		layoutHome(made.instance, older);
		await start(made.instance, ENV, {}, older);
		// The upgrade: another version's directory beside it, another program, its own record.
		const newerDir = join(dirname(made.pluginDir), "1.1.0");
		cpSync(made.pluginDir, newerDir, { recursive: true });
		const newerProgram = programPath(newerDir, made.system, made.arch);
		writeFileSync(newerProgram, `${readFileSync(newerProgram, "utf8")}# 1.1.0\n`);
		writeFileSync(join(newerDir, PROGRAM_HASH_FILE), `${await hashFile(newerProgram)}\n`);
		const newer = { ...older, pluginDir: newerDir };
		for (const options of [newer, older, newer]) {
			expect(await detectDrift(made.instance, options)).toEqual([]);
			await start(made.instance, ENV, {}, options);
		}
		// Each version's record is its own: the newer record beside the older program refuses.
		writeFileSync(
			join(made.pluginDir, PROGRAM_HASH_FILE),
			readFileSync(join(newerDir, PROGRAM_HASH_FILE)),
		);
		await expect(start(made.instance, ENV, {}, older)).rejects.toMatchObject({
			reason: "drift",
			detail: "program_changed",
		});
	});

	it("refuses a changed program, a missing program, a missing record and a missing adapter", async () => {
		for (const breakIt of [
			(made: Rig) => writeFileSync(programPath(made.pluginDir, made.system, made.arch), "changed"),
			(made: Rig) => rmSync(programPath(made.pluginDir, made.system, made.arch)),
			(made: Rig) => rmSync(join(made.pluginDir, PROGRAM_HASH_FILE)),
			(made: Rig) => rmSync(adapterEntry(made.pluginDir)),
		]) {
			const made = await rig();
			const options = rigOptions(made);
			layoutHome(made.instance, options);
			breakIt(made);
			await expect(start(made.instance, ENV, {}, options)).rejects.toMatchObject({
				reason: "drift",
				message: expect.stringContaining("Run setup again"),
			});
		}
	});

	it("refuses on Linux when the program's directory holds anything but the program", async () => {
		const made = await rig({ system: "linux", arch: "x64" });
		const options = rigOptions(made);
		layoutHome(made.instance, options);
		await start(made.instance, ENV, {}, options);
		const written = parseConfig(readFileSync(homePaths(made.instance).configFile, "utf8")) as {
			permissions: { conversation: { filesystem: Record<string, unknown> } };
		};
		expect(
			written.permissions.conversation.filesystem[programDir(made.pluginDir, "linux", "x64")],
		).toBe("read");
		writeFileSync(join(programDir(made.pluginDir, "linux", "x64"), "planted"), "x");
		await expect(start(made.instance, ENV, {}, options)).rejects.toMatchObject({ reason: "drift" });
	});

	it("refuses under machine policy, with the policy's reason", async () => {
		const made = await rig();
		const options = rigOptions(made);
		layoutHome(made.instance, options);
		mkdirSync(join(options.policyRoot, POLICY_DIR), { recursive: true });
		writeFileSync(join(options.policyRoot, POLICY_DIR, "requirements.toml"), "");
		await expect(start(made.instance, ENV, {}, options)).rejects.toMatchObject({
			reason: "machine_policy",
		});
		await expect(detectDrift(made.instance, options)).rejects.toMatchObject({
			reason: "machine_policy",
		});
		rmSync(join(options.policyRoot, "etc"), { recursive: true });
		mkdirSync(join(options.policyRoot, MANAGED_PREFERENCE, ".."), { recursive: true });
		writeFileSync(join(options.policyRoot, MANAGED_PREFERENCE), "");
		await expect(start(made.instance, ENV, {}, options)).rejects.toMatchObject({
			reason: "machine_policy",
		});
	});

	it("refuses an invalid setting and an extra folder the check would refuse, as drift", async () => {
		const made = await rig();
		const options = rigOptions(made);
		layoutHome(made.instance, options);
		await expect(
			start(made.instance, ENV, { approvals: "sometimes" }, options),
		).rejects.toMatchObject({
			reason: "drift",
		});
		await expect(
			start(made.instance, ENV, { "sandbox.extraReadFolders": [made.ufficiHome] }, options),
		).rejects.toMatchObject({ reason: "drift" });
	});

	it("refuses the companion's workspace outside the Uffici home as an extra folder, through start", async () => {
		const made = await rig();
		const options = rigOptions(made);
		layoutHome(made.instance, options);
		// UFFICI_WORKSPACE may place the conversations' folders outside the Uffici home.
		// A fixed path outside every temporary root: the rig's own root sits under /tmp on
		// Linux, which the check refuses for that reason alone, so a workspace there would
		// leave the refusals below vacuous and the control after them failing.
		const workspace = "/srv/uffici-test-workspace/work";
		const withWorkspace = { ...made.instance, machine: { workspace } };
		for (const entry of [
			workspace,
			"/srv/uffici-test-workspace",
			join(workspace, "conversations"),
		]) {
			await expect(
				start(withWorkspace, ENV, { "sandbox.extraWriteFolders": [entry] }, options),
			).rejects.toMatchObject({ reason: "drift" });
		}
		// The same entry is only refused because the hello named the workspace.
		await expect(
			start(made.instance, ENV, { "sandbox.extraWriteFolders": [workspace] }, options),
		).resolves.toMatchObject({ args: [adapterEntry(options.pluginDir)] });
	});

	it("refuses an instance home that is not at the manifest's place", async () => {
		const made = await rig();
		const options = rigOptions(made);
		const elsewhere = { ...made.instance, home: join(made.ufficiHome, "instances", "other") };
		await expect(start(elsewhere, ENV, {}, options)).rejects.toMatchObject({
			reason: "drift",
			message: expect.stringContaining("instances/codex"),
		});
	});

	it("never reads a file for the settings: a settings.json beside the data is ignored", async () => {
		const made = await rig();
		const options = rigOptions(made);
		layoutHome(made.instance, options);
		writeFileSync(
			join(made.instance.dataDir, "settings.json"),
			JSON.stringify({ model: "gpt-5.5" }),
		);
		await start(made.instance, ENV, {}, options);
		expect(parseConfig(readFileSync(homePaths(made.instance).configFile, "utf8")).model).toBe(
			DEFAULT_SETTINGS.model,
		);
	});
});

describe("the tool server entry", () => {
	it("reports a second server, and an entry that differs from the two keys written", async () => {
		const made = await rig();
		const options = rigOptions(made);
		layoutHome(made.instance, options);
		const paths = homePaths(made.instance);
		const base = readFileSync(paths.configFile, "utf8");
		const write = (text: string) => {
			writeFileSync(paths.configFile, text);
			writeFileSync(paths.configHash, `${configHash(text)}\n`);
		};
		write(`${base}\n[mcp_servers.other]\nurl = "http://x"\n`);
		expect(await detectDrift(made.instance, options)).toEqual(["tool_server"]);
		write(
			base.replace(
				'default_tools_approval_mode = "approve"',
				'default_tools_approval_mode = "prompt"',
			),
		);
		expect(await detectDrift(made.instance, options)).toEqual(["tool_server"]);
		write(base.replace(/\[mcp_servers\.uffici\][^[]*/, ""));
		expect(await detectDrift(made.instance, options)).toEqual(["tool_server"]);
		write("not = [toml");
		expect(await detectDrift(made.instance, options)).toEqual(["config_hash"]);
		rmSync(paths.configFile);
		expect(await detectDrift(made.instance, options)).toEqual(["config_hash"]);
	});
});

describe("the drift raised while running", () => {
	it("is kept as kind, first seen and count, reported at the next check and cleared by a start", async () => {
		const made = await rig();
		const options = rigOptions(made);
		layoutHome(made.instance, options);
		recordRunningDrift(made.instance.dataDir, "mode", new Date("2026-12-05T00:00:00Z"));
		recordRunningDrift(made.instance.dataDir, "mode");
		recordRunningDrift(made.instance.dataDir, "permission_request");
		expect(readRecordedDrift(made.instance.dataDir)).toEqual([
			{ kind: "mode", firstSeen: "2026-12-05T00:00:00.000Z", count: 2 },
			{ kind: "permission_request", firstSeen: expect.any(String), count: 1 },
		]);
		expect(await detectDrift(made.instance, options)).toEqual(["mode", "permission_request"]);
		await start(made.instance, ENV, {}, options);
		expect(existsSync(join(made.instance.dataDir, DRIFT_FILE))).toBe(false);
		expect(() => recordRunningDrift(made.instance.dataDir, "config_hash")).toThrow();
	});

	it("reads an unreadable or foreign drift file as none", async () => {
		const made = await rig();
		mkdirSync(made.instance.dataDir, { recursive: true });
		const file = join(made.instance.dataDir, DRIFT_FILE);
		writeFileSync(file, "{");
		expect(readRecordedDrift(made.instance.dataDir)).toEqual([]);
		writeFileSync(file, JSON.stringify({ kind: "mode" }));
		expect(readRecordedDrift(made.instance.dataDir)).toEqual([]);
		writeFileSync(file, JSON.stringify([{ kind: "config_hash" }, null]));
		expect(readRecordedDrift(made.instance.dataDir)).toEqual([]);
	});
});

describe("the development model seam", () => {
	it("is honoured only in a development directory and only for a loopback origin", async () => {
		const dev = await rig({ version: "0.0.0" });
		const released = await rig();
		const url = "http://127.0.0.1:4100";
		expect(devModelSeam({}, dev.pluginDir)).toEqual({ kind: "none" });
		expect(devModelSeam({ ACP_DEV_MODEL_BASE_URL: url }, dev.pluginDir)).toEqual({
			kind: "honoured",
			keys: {
				model_provider: MOCK_PROVIDER_ID,
				model_providers: {
					[MOCK_PROVIDER_ID]: {
						name: MOCK_PROVIDER_ID,
						base_url: `${url}/v1`,
						wire_api: "responses",
					},
				},
			},
		});
		expect(devModelSeam({ ACP_DEV_MODEL_BASE_URL: "http://localhost:9" }, dev.pluginDir).kind).toBe(
			"honoured",
		);
		for (const refused of [
			"https://127.0.0.1:4100",
			"http://10.0.0.1:4100",
			"http://127.0.0.1:4100/v1",
			"http://127.0.0.1:99999",
			"http://127.0.0.1",
		]) {
			expect(devModelSeam({ ACP_DEV_MODEL_BASE_URL: refused }, dev.pluginDir).kind).toBe("refused");
		}
		expect(devModelSeam({ ACP_DEV_MODEL_BASE_URL: url }, released.pluginDir).kind).toBe("refused");
		rmSync(join(dev.pluginDir, "uffici-plugin.json"));
		expect(devModelSeam({ ACP_DEV_MODEL_BASE_URL: url }, dev.pluginDir).kind).toBe("refused");
	});

	it("honoured, it is written into config.toml and reported; refused, every start ends", async () => {
		const dev = await rig({ version: "0.0.0" });
		const options = rigOptions(dev, { env: { ACP_DEV_MODEL_BASE_URL: "http://127.0.0.1:4100" } });
		layoutHome(dev.instance, options);
		await start(dev.instance, ENV, {}, options);
		const written = parseConfig(readFileSync(homePaths(dev.instance).configFile, "utf8"));
		expect(written.model_provider).toBe(MOCK_PROVIDER_ID);
		expect(await detectDrift(dev.instance, options)).toEqual(["dev_model_seam"]);

		const released = await rig();
		const refused = rigOptions(released, {
			env: { ACP_DEV_MODEL_BASE_URL: "http://127.0.0.1:4100" },
		});
		layoutHome(released.instance, refused);
		await expect(start(released.instance, ENV, {}, refused)).rejects.toMatchObject({
			reason: "drift",
		});
		await expect(detectDrift(released.instance, refused)).rejects.toMatchObject({
			reason: "drift",
		});
	});
});
