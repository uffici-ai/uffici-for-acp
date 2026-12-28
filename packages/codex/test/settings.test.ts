/**
 * The Codex package's settings (#3431 requirements 10 to 14 and 19): the extra
 * folders on a real tree, their re-resolution before a prompt, the deny list, the
 * session's model and effort, and the per-key report — which never carries a path.
 */

import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { HarnessSession, Instance } from "@uffici-for-acp/core";
import { afterEach, describe, expect, it } from "vitest";

import { DEFAULT_SETTINGS, TMP_ROOTS } from "../src/config.ts";
import { homePaths } from "../src/home.ts";
import { createCodexPackage } from "../src/index.ts";
import {
	alignSessionOptions,
	checkExtraFolders,
	denyRootsFor,
	expandHome,
	MANIFEST_DENY_ROOTS,
	overlapsDenyRoot,
	SETTINGS_DECLARATION,
} from "../src/settings.ts";
import { makeRig, type Rig, rigOptions } from "./support/plugin-dir.ts";

/** Outside every temporary root on both systems: a folder under `/tmp` is denied by design. */
const BASE = join(
	dirname(dirname(fileURLToPath(import.meta.url))),
	"node_modules",
	".settings-test",
);

const made: string[] = [];
function tree(): string {
	mkdirSync(BASE, { recursive: true });
	const dir = realpathSync(mkdtempSync(join(BASE, "t-")));
	made.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("overlapsDenyRoot (requirement 19)", () => {
	it.each([
		["the root itself", "/a/b", true],
		["inside the root", "/a/b/c", true],
		["holding the root", "/a", true],
		["a sibling", "/a/bc", false],
		["elsewhere", "/x", false],
		["unnormalised, inside", "/a/./b/../b/c", true],
	])("%s", (_name, path, expected) => {
		expect(overlapsDenyRoot(path, ["/a/b"])).toBe(expected);
	});

	it("expands ~ against the person's home, keeps an absolute entry, drops anything else", () => {
		expect(expandHome("~/.codex", "/home/p")).toBe("/home/p/.codex");
		expect(expandHome("~", "/home/p")).toBe("/home/p");
		expect(expandHome("/srv/x/", "/home/p")).toBe("/srv/x");
		expect(expandHome("rel", "/home/p")).toBe(undefined);
	});

	it("carries the manifest's two roots", () => {
		expect(MANIFEST_DENY_ROOTS).toEqual(["~/.codex", "~/.claude"]);
		expect(SETTINGS_DECLARATION.map((entry) => entry.key)).toEqual(Object.keys(DEFAULT_SETTINGS));
	});
});

/** A rig whose Uffici home, person's home and folders sit outside the temporary roots. */
async function folderRig(): Promise<{
	rig: Rig;
	root: string;
	userHome: string;
	instance: Instance;
}> {
	const root = tree();
	const userHome = join(root, "person");
	for (const name of [
		".codex",
		".claude",
		".ssh",
		"projects/site",
		"projects/docs",
		"machine-secret",
	]) {
		mkdirSync(join(userHome, name), { recursive: true });
	}
	const rig = await makeRig();
	return { rig, root, userHome, instance: rig.instance };
}

function placeOf(rig: Rig, root: string) {
	return {
		system: rig.system,
		programDir: join(rig.pluginDir, "program"),
		ufficiHome: rig.ufficiHome,
		instanceHome: rig.instance.home,
		dataDir: rig.instance.dataDir,
		workspace: join(root, "workspace"),
	};
}

describe("checkExtraFolders on a real tree (requirements 10, 11, 19)", () => {
	it("refuses each bad entry by its saved index and its reason, and resolves a good one", async () => {
		const { rig, root, userHome } = await folderRig();
		made.push(rig.root);
		mkdirSync(join(root, "workspace"), { recursive: true });
		writeFileSync(join(root, "a-file"), "");
		mkdirSync(join(root, "real"), { recursive: true });
		symlinkSync(join(root, "real"), join(root, "link"));
		symlinkSync("/", join(root, "to-root"));
		const read = [
			join(root, "missing"), // 0 missing
			join(root, "a-file"), // 1 not a folder
			"/", // 2 the root
			userHome, // 3 the person's home
			"/home/x", // 4 a person's home (missing on most machines: checked by name too)
			join(userHome, ".codex"), // 5 the manifest's deny root
			join(userHome, ".ssh"), // 6 the fixed deny root
			rig.ufficiHome, // 7 holds the instance home
			join(root, "to-root"), // 8 a symlink to the root
		];
		const write = [
			join(root, "link"), // 0 resolves to real
			join(userHome, "projects"), // 1 fine
			TMP_ROOTS[rig.system][0] as string, // 2 a temporary root
			join(userHome, "projects", "site"), // 3 inside an accepted write folder
		];
		const verdicts = checkExtraFolders(
			{ ...DEFAULT_SETTINGS, "sandbox.extraReadFolders": read, "sandbox.extraWriteFolders": write },
			{ place: placeOf(rig, root), userHome },
		);
		expect(verdicts.read.map((v) => (v.state === "refused" ? v.reason : v.state))).toEqual([
			"missing",
			"not_a_folder",
			"denied_root",
			"denied_root",
			expect.stringMatching(/^(missing|denied_root)$/),
			"denied_root",
			"denied_root",
			"denied_root",
			"denied_root",
		]);
		expect(verdicts.write).toEqual([
			{ index: 0, state: "in_force", resolved: join(root, "real") },
			{ index: 1, state: "refused", reason: "nested" },
			{ index: 2, state: "refused", reason: expect.stringMatching(/^(denied_root|missing)$/) },
			{ index: 3, state: "refused", reason: "nested" },
		]);
	});

	it("refuses both entries of a pair where one is, contains or lies inside the other, in either list", async () => {
		const { rig, root, userHome } = await folderRig();
		made.push(rig.root);
		const site = join(userHome, "projects", "site");
		const verdicts = checkExtraFolders(
			{
				...DEFAULT_SETTINGS,
				"sandbox.extraReadFolders": [site, join(userHome, "projects", "docs")],
				"sandbox.extraWriteFolders": [join(userHome, "projects")],
			},
			{ place: placeOf(rig, root), userHome },
		);
		expect(verdicts.read).toEqual([
			{ index: 0, state: "refused", reason: "nested" },
			{ index: 1, state: "refused", reason: "nested" },
		]);
		expect(verdicts.write).toEqual([{ index: 0, state: "refused", reason: "nested" }]);
		const contains = checkExtraFolders(
			{
				...DEFAULT_SETTINGS,
				"sandbox.extraReadFolders": [join(userHome, "projects")],
				"sandbox.extraWriteFolders": [site],
			},
			{ place: placeOf(rig, root), userHome },
		);
		expect(contains.read).toEqual([{ index: 0, state: "refused", reason: "nested" }]);
		expect(contains.write).toEqual([{ index: 0, state: "refused", reason: "nested" }]);
		const sameList = checkExtraFolders(
			{
				...DEFAULT_SETTINGS,
				"sandbox.extraWriteFolders": [
					site,
					join(userHome, "projects"),
					join(userHome, "machine-secret"),
				],
			},
			{ place: placeOf(rig, root), userHome },
		);
		expect(sameList.write).toEqual([
			{ index: 0, state: "refused", reason: "nested" },
			{ index: 1, state: "refused", reason: "nested" },
			{ index: 2, state: "in_force", resolved: join(userHome, "machine-secret") },
		]);
		const both = checkExtraFolders(
			{
				...DEFAULT_SETTINGS,
				"sandbox.extraReadFolders": [site],
				"sandbox.extraWriteFolders": [site],
			},
			{ place: placeOf(rig, root), userHome },
		);
		expect(both.read).toEqual([{ index: 0, state: "refused", reason: "nested" }]);
		expect(both.write).toEqual([{ index: 0, state: "refused", reason: "nested" }]);
	});

	it("refuses the machine's deny roots when the hello names them, and not otherwise", async () => {
		const { rig, root, userHome } = await folderRig();
		made.push(rig.root);
		const secret = join(userHome, "machine-secret");
		const settings = { ...DEFAULT_SETTINGS, "sandbox.extraReadFolders": [secret] };
		const place = placeOf(rig, root);
		expect(checkExtraFolders(settings, { place, userHome }).read[0]?.state).toBe("in_force");
		expect(
			checkExtraFolders(settings, { place, userHome, machineDenyRoots: ["~/machine-secret"] })
				.read[0],
		).toEqual({ index: 0, state: "refused", reason: "denied_root" });
		const roots = denyRootsFor(place, userHome);
		for (const denied of [".codex", ".claude", ".ssh"]) {
			expect(overlapsDenyRoot(join(userHome, denied), roots)).toBe(true);
		}
		expect(overlapsDenyRoot(rig.ufficiHome, roots)).toBe(true);
	});
});

describe("the fixed deny roots (#3673)", () => {
	it("🔴 refuses the folders a program runs from outside the sandbox, and the credential folders, in both lists", async () => {
		const { rig, root, userHome } = await folderRig();
		made.push(rig.root);
		const place = placeOf(rig, root);
		const denied = [
			".local",
			".local/bin",
			".local/share/systemd/user",
			".config",
			".config/systemd/user",
			".config/autostart",
			".config/gcloud",
			"Library/LaunchAgents",
			"Library",
			".aws",
			".kube",
			".docker",
			".gnupg",
		];
		for (const name of denied) mkdirSync(join(userHome, name), { recursive: true });
		for (const name of denied) {
			const path = join(userHome, name);
			const verdicts = checkExtraFolders(
				{
					...DEFAULT_SETTINGS,
					"sandbox.extraReadFolders": [path],
					"sandbox.extraWriteFolders": [path],
				},
				{ place, userHome },
			);
			expect(verdicts.read[0], `read ${name}`).toEqual({
				index: 0,
				state: "refused",
				reason: "denied_root",
			});
			expect(verdicts.write[0], `write ${name}`).toEqual({
				index: 0,
				state: "refused",
				reason: "denied_root",
			});
		}
		// An ordinary project folder still passes.
		const project = join(userHome, "projects", "site");
		expect(
			checkExtraFolders(
				{ ...DEFAULT_SETTINGS, "sandbox.extraWriteFolders": [project] },
				{ place, userHome },
			).write[0]?.state,
		).toBe("in_force");
	});
});

describe("a folder typed in another letter case (#3774)", () => {
	it("🔴 meets its deny root wherever the file system ignores case", async (context) => {
		const { rig, root, userHome } = await folderRig();
		made.push(rig.root);
		// Only such a file system (macOS's) opens the folder by this name at all.
		if (!existsSync(join(userHome, ".SSH"))) return context.skip();
		const verdicts = checkExtraFolders(
			{
				...DEFAULT_SETTINGS,
				"sandbox.extraReadFolders": [join(userHome, "projects", "SITE")],
				"sandbox.extraWriteFolders": [join(userHome, ".SSH"), join(userHome, ".Codex")],
			},
			{ place: placeOf(rig, root), userHome },
		);
		expect(verdicts.write).toEqual([
			{ index: 0, state: "refused", reason: "denied_root" },
			{ index: 1, state: "refused", reason: "denied_root" },
		]);
		// An allowed one reaches the sandbox as it is spelled on disk.
		expect(verdicts.read).toEqual([
			{ index: 0, state: "in_force", resolved: join(userHome, "projects", "site") },
		]);
	});

	it("🔴 is resolved by the native call alone, on every system (static)", () => {
		for (const file of [
			"../src/settings.ts",
			"../../core/src/kit/log-rules.ts",
			"../../core/src/local-policy.ts",
		]) {
			const text = readFileSync(new URL(file, import.meta.url), "utf8");
			expect(text.match(/realpathSync\.native\(/g)?.length ?? 0, file).toBeGreaterThan(0);
			expect(text.match(/realpathSync\(/g), file).toBe(null);
		}
	});
});

describe("the package's settings members (requirements 10 to 14)", () => {
	async function started(extra: Record<string, unknown>) {
		const { rig, root, userHome } = await folderRig();
		made.push(rig.root);
		const pkg = createCodexPackage({ ...rigOptions(rig), userHome });
		await pkg.layoutHome(rig.instance);
		const settings = {
			"sandbox.extraReadFolders": [join(userHome, "projects", "docs"), join(root, "nowhere")],
			"sandbox.extraWriteFolders": [join(userHome, "projects", "site")],
			...extra,
		};
		await pkg.applySettings(rig.instance, settings);
		await pkg.start(rig.instance, { PATH: "/usr/bin" }, settings);
		const config = readFileSync(homePaths(rig.instance).configFile, "utf8");
		return { pkg, rig, root, userHome, config };
	}

	it("writes each accepted folder resolved, leaves a refused one out, and reports by index only", async () => {
		const { pkg, rig, root, userHome, config } = await started({ "sandbox.network": "on" });
		expect(config).toContain(join(userHome, "projects", "docs"));
		expect(config).toContain(join(userHome, "projects", "site"));
		expect(config).not.toContain(join(root, "nowhere"));
		const report = pkg.settingsInForce(rig.instance);
		expect(report.keys["sandbox.extraReadFolders"]).toEqual({
			state: "refused",
			reason: "entry_refused",
			entries: [
				{ index: 0, state: "in_force" },
				{ index: 1, state: "refused", reason: "missing" },
			],
		});
		expect(report.keys["sandbox.extraWriteFolders"]).toEqual({
			state: "in_force",
			entries: [{ index: 0, state: "in_force" }],
		});
		expect(report.keys["sandbox.network"]).toEqual({ state: "in_force", value: "on" });
		expect(report.keys.model).toEqual({ state: "in_force", value: "gpt-6.2-sol" });
		expect(report.keys.reasoningEffort).toEqual({ state: "in_force", value: "low" });
		// No path and no digest of one: the report names keys, states and indexes.
		const text = JSON.stringify(report);
		expect(text).not.toContain(root);
		expect(text).not.toMatch(/[0-9a-f]{32}/);
	});

	it("asks for a restart when a folder moves or vanishes, then refuses it moved", async () => {
		const { pkg, rig, userHome } = await started({});
		expect(await pkg.checkBeforePrompt(rig.instance)).toEqual({ restart: false, changed: [] });
		const docs = join(userHome, "projects", "docs");
		rmSync(docs, { recursive: true });
		mkdirSync(join(userHome, "elsewhere"));
		symlinkSync(join(userHome, "elsewhere"), docs);
		// Requirement 12: the key and the saved index, never the path.
		expect(await pkg.checkBeforePrompt(rig.instance)).toEqual({
			restart: true,
			changed: [{ key: "sandbox.extraReadFolders", index: 0, reason: "moved" }],
		});
		const settings = {
			"sandbox.extraReadFolders": [docs],
			"sandbox.extraWriteFolders": [join(userHome, "projects", "site")],
		};
		await pkg.start(rig.instance, { PATH: "/usr/bin" }, settings);
		expect(pkg.settingsInForce(rig.instance).keys["sandbox.extraReadFolders"]).toEqual({
			state: "refused",
			reason: "entry_refused",
			entries: [{ index: 0, state: "refused", reason: "moved" }],
		});
		const config = readFileSync(homePaths(rig.instance).configFile, "utf8");
		expect(config).not.toContain(join(userHome, "elsewhere"));
		// A write folder removed: a restart, and the next start refuses it missing.
		rmSync(join(userHome, "projects", "site"), { recursive: true });
		expect(await pkg.checkBeforePrompt(rig.instance)).toEqual({
			restart: true,
			changed: [{ key: "sandbox.extraWriteFolders", index: 0, reason: "missing" }],
		});
		await pkg.start(rig.instance, { PATH: "/usr/bin" }, settings);
		expect(pkg.settingsInForce(rig.instance).keys["sandbox.extraWriteFolders"]).toMatchObject({
			entries: [{ index: 0, state: "refused", reason: "missing" }],
		});
		// The next apply forgets the move.
		await pkg.applySettings(rig.instance, settings);
		await pkg.start(rig.instance, { PATH: "/usr/bin" }, settings);
		expect(pkg.settingsInForce(rig.instance).keys["sandbox.extraReadFolders"]).toEqual({
			state: "in_force",
			entries: [{ index: 0, state: "in_force" }],
		});
	});

	it("answers not_a_folder for an accepted folder replaced by a file", async () => {
		const { pkg, rig, userHome } = await started({});
		const docs = join(userHome, "projects", "docs");
		rmSync(docs, { recursive: true });
		writeFileSync(docs, "");
		expect(await pkg.checkBeforePrompt(rig.instance)).toEqual({
			restart: true,
			changed: [{ key: "sandbox.extraReadFolders", index: 0, reason: "not_a_folder" }],
		});
	});

	it("answers not_a_folder, never moved, for an accepted folder's link pointed at a file", async () => {
		const { pkg, rig, root, userHome } = await started({});
		const docs = join(userHome, "projects", "docs");
		rmSync(docs, { recursive: true });
		writeFileSync(join(root, "a-file"), "");
		symlinkSync(join(root, "a-file"), docs);
		expect(await pkg.checkBeforePrompt(rig.instance)).toEqual({
			restart: true,
			changed: [{ key: "sandbox.extraReadFolders", index: 0, reason: "not_a_folder" }],
		});
		// Not kept as a move: the next start refuses it for what it is.
		await pkg.start(
			rig.instance,
			{ PATH: "/usr/bin" },
			{
				"sandbox.extraReadFolders": [docs],
			},
		);
		expect(pkg.settingsInForce(rig.instance).keys["sandbox.extraReadFolders"]).toMatchObject({
			entries: [{ index: 0, state: "refused", reason: "not_a_folder" }],
		});
	});

	it("withholds Uffici's web_search unless the setting is uffici", async () => {
		for (const [value, withheld] of [
			["uffici", []],
			["codex", ["web_search"]],
			["none", ["web_search"]],
		] as const) {
			const { pkg, rig } = await started({ "tools.webSearch": value });
			expect(pkg.withheldPlatformTools(rig.instance)).toEqual(withheld);
		}
	});

	it("checks a block on apply: an invalid value throws, a valid one writes nothing", async () => {
		const { pkg, rig } = await started({});
		await expect(pkg.applySettings(rig.instance, { "sandbox.network": "maybe" })).rejects.toThrow();
		const before = readFileSync(homePaths(rig.instance).configFile, "utf8");
		await pkg.applySettings(rig.instance, { "sandbox.network": "on" });
		expect(readFileSync(homePaths(rig.instance).configFile, "utf8")).toBe(before);
	});

	it("names the model the instance runs in its versions", async () => {
		const { pkg, rig } = await started({ model: "gpt-5.5" });
		expect((await pkg.versions(rig.instance)).model).toBe("gpt-5.5");
	});
});

/** A scripted session: its options, and every set it was sent, in order. */
function scripted(
	options: { id: string; currentValue: string }[] | undefined,
	ignore: string[] = [],
) {
	const sent: { configId: string; value: string }[] = [];
	let current = options === undefined ? undefined : options.map((option) => ({ ...option }));
	const session: HarnessSession = {
		sessionId: "s",
		get modeState() {
			return { modes: null, configOptions: current ?? null };
		},
		send: async (method, params) => {
			expect(method).toBe("session/set_config_option");
			const { configId, value } = params as { configId: string; value: string };
			sent.push({ configId, value });
			if (!ignore.includes(configId) && current !== undefined) {
				current = current.map((option) =>
					option.id === configId ? { ...option, currentValue: value } : option,
				);
			}
			return { configOptions: current };
		},
	};
	return { session, sent };
}

const DEFAULTS = [
	{ id: "model", currentValue: "gpt-6.2-sol" },
	{ id: "reasoning_effort", currentValue: "low" },
];

describe("alignSession (requirement 13)", () => {
	it("sets the model, then the effort, after every open, even when they already match", async () => {
		for (const options of [
			DEFAULTS,
			[
				{ id: "model", currentValue: "gpt-5.5" },
				{ id: "reasoning_effort", currentValue: "high" },
			],
		]) {
			const { session, sent } = scripted(options);
			const answer = await alignSessionOptions(
				session,
				{ ...DEFAULT_SETTINGS, model: "gpt-5.5", reasoningEffort: "high" },
				"gpt-5.5",
			);
			expect(sent).toEqual([
				{ configId: "model", value: "gpt-5.5" },
				{ configId: "reasoning_effort", value: "high" },
			]);
			expect(answer).toEqual({
				model: { state: "in_force", value: "gpt-5.5" },
				reasoningEffort: { state: "in_force", value: "high" },
			});
		}
	});

	it("sets the default model for one not offered, and reports not_offered", async () => {
		const { session, sent } = scripted(DEFAULTS);
		const answer = await alignSessionOptions(
			session,
			{ ...DEFAULT_SETTINGS, model: "gpt-9" },
			"gpt-9",
		);
		expect(sent[0]).toEqual({ configId: "model", value: "gpt-6.2-sol" });
		expect(answer.model).toEqual({ state: "refused", reason: "not_offered", value: "gpt-6.2-sol" });
	});

	it("falls back to the default effort a model takes, and reports not_offered", async () => {
		const { session, sent } = scripted(DEFAULTS);
		const answer = await alignSessionOptions(
			session,
			{ ...DEFAULT_SETTINGS, model: "gpt-5.5", reasoningEffort: "ultra" },
			"gpt-5.5",
		);
		expect(sent).toEqual([
			{ configId: "model", value: "gpt-5.5" },
			{ configId: "reasoning_effort", value: "low" },
		]);
		expect(answer.reasoningEffort).toEqual({
			state: "refused",
			reason: "not_offered",
			value: "low",
		});
	});

	it("reports no_effect with the session's value when a set does not take", async () => {
		const { session } = scripted(DEFAULTS, ["reasoning_effort"]);
		const answer = await alignSessionOptions(
			session,
			{ ...DEFAULT_SETTINGS, reasoningEffort: "high" },
			"gpt-6.2-sol",
		);
		expect(answer.reasoningEffort).toEqual({ state: "refused", reason: "no_effect", value: "low" });
	});

	it("sends nothing to a session offering no model option, and reports the configured model not_offered", async () => {
		const { session, sent } = scripted([]);
		const answer = await alignSessionOptions(session, DEFAULT_SETTINGS, "gpt-6.2-sol");
		expect(sent).toEqual([]);
		expect(answer.model).toEqual({ state: "refused", reason: "not_offered", value: "gpt-6.2-sol" });
	});

	it("honours the session's offered list when it gives one", async () => {
		const { session, sent } = scripted([
			{ id: "model", currentValue: "gpt-6.2-sol", options: [{ value: "gpt-6.2-sol" }] } as never,
			{ id: "reasoning_effort", currentValue: "low" },
		]);
		const answer = await alignSessionOptions(
			session,
			{ ...DEFAULT_SETTINGS, model: "gpt-5.5" },
			"gpt-5.5",
		);
		expect(sent[0]).toEqual({ configId: "model", value: "gpt-6.2-sol" });
		expect(answer.model.reason).toBe("not_offered");
	});

	it("is the package's member: the report carries the session's answer", async () => {
		const { rig } = await folderRig();
		made.push(rig.root);
		const pkg = createCodexPackage(rigOptions(rig));
		const { session } = scripted(DEFAULTS, ["model"]);
		await pkg.layoutHome(rig.instance);
		await pkg.start(rig.instance, { PATH: "/usr/bin" }, { model: "gpt-5.5" });
		await pkg.alignSession(session);
		expect(pkg.settingsInForce(rig.instance).keys.model).toEqual({
			state: "refused",
			reason: "no_effect",
			value: "gpt-6.2-sol",
		});
		expect((await pkg.versions(rig.instance)).model).toBe("gpt-6.2-sol");
	});
});
