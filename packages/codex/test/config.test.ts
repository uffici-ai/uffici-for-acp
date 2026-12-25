/**
 * The instance configuration (#3261 requirements 9, 23 and 24): every key of the table
 * and no other, the keys that must be absent under any settings, and each setting
 * changing only its own rows.
 */

import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
	ASK_APPROVAL_POLICY,
	buildInstanceConfig,
	type CodexSettings,
	type ConfigTable,
	codexSettings,
	DEFAULT_MODEL_ID,
	DEFAULT_REASONING_EFFORT,
	DEFAULT_SETTINGS,
	FIXED_MODE,
	INSTANCE_CONFIG,
	type InstancePlace,
	InvalidSettings,
	MUST_BE_ABSENT,
	PROFILE_READ_ROOTS,
	RefusedExtraFolder,
	TMP_ROOTS,
	withheldFor,
} from "../src/config.ts";
import { configText, parseConfig } from "../src/toml.ts";

const LINUX: InstancePlace = {
	system: "linux",
	programDir: "/srv/uffici/plugins/codex/1.0.0/node_modules/@openai/codex-linux-x64/vendor/bin",
	ufficiHome: "/srv/uffici",
	instanceHome: "/srv/uffici/instances/codex",
	dataDir: "/srv/uffici/plugins/codex/data",
	workspace: "/srv/work",
};
const DARWIN: InstancePlace = { ...LINUX, system: "darwin" };

/** Every leaf of a table as a dotted path (a quoted segment where it has a dot or a colon). */
function leaves(table: ConfigTable, prefix = ""): string[] {
	const out: string[] = [];
	for (const [key, value] of Object.entries(table)) {
		const segment = /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
		const path = prefix === "" ? segment : `${prefix}.${segment}`;
		if (typeof value === "object" && value !== null && !Array.isArray(value)) {
			out.push(...leaves(value as ConfigTable, path));
		} else {
			out.push(path);
		}
	}
	return out.sort();
}

const FS = "permissions.conversation.filesystem";

/** Requirement 9's table under the default settings, as dotted leaves — written here, never derived. */
function expectedLeaves(place: InstancePlace): string[] {
	const system =
		place.system === "darwin"
			? [
					`${FS}."/System/Library/OpenSSL"`,
					`${FS}."/Library/Developer/CommandLineTools"`,
					`${FS}."/private/etc/ssh"`,
				]
			: [`${FS}.${JSON.stringify(place.programDir)}`];
	return [
		"approval_policy",
		"approvals_reviewer",
		"model",
		"model_reasoning_effort",
		"default_permissions",
		`${FS}.":minimal"`,
		`${FS}."/tmp"`,
		`${FS}."/var/tmp"`,
		`${FS}."/etc/ssh"`,
		...system,
		`${FS}.":workspace_roots"."."`,
		"permissions.conversation.network.enabled",
		"web_search",
		"features.shell_snapshot",
		"shell_environment_policy.inherit",
		"project_doc_max_bytes",
		"project_root_markers",
		"cli_auth_credentials_store",
		"mcp_oauth_credentials_store",
		"check_for_update_on_startup",
		"analytics.enabled",
		"feedback.enabled",
		"otel.metrics_exporter",
		"features.memories",
		"agents.enabled",
		"features.plugins",
		"features.goals",
		"tools.experimental_request_user_input.enabled",
		"skills.bundled.enabled",
		"mcp_servers.uffici.url",
		"mcp_servers.uffici.default_tools_approval_mode",
		"suppress_unstable_features_warning",
	].sort();
}

/** Every reason `config` breaks a must-be-absent rule. */
function absenceOffences(config: ConfigTable, place: InstancePlace): string[] {
	const offences: string[] = [];
	for (const key of MUST_BE_ABSENT) if (key in config) offences.push(key);
	const servers = (config.mcp_servers ?? {}) as ConfigTable;
	if (Object.keys(servers).join() !== "uffici") offences.push("a second tool server");
	const uffici = (servers.uffici ?? {}) as ConfigTable;
	if (Object.keys(uffici).sort().join() !== "default_tools_approval_mode,url") {
		offences.push("the uffici entry's keys");
	}
	const permissions = (config.permissions ?? {}) as ConfigTable;
	if (Object.keys(permissions).join() !== "conversation") offences.push("a second profile");
	const fs = ((permissions.conversation as ConfigTable)?.filesystem ?? {}) as ConfigTable;
	for (const key of Object.keys(fs)) {
		if (key === ":tmpdir" || key === ":slash_tmp") offences.push(key);
		if (key === "/") offences.push("an entry for /");
		// The one exception: on Linux the folder holding the locked program, which sits in
		// the plugin's directory under the Uffici home and holds Codex's programs alone.
		if (place.system === "linux" && key === place.programDir) continue;
		for (const kept of [place.ufficiHome, place.instanceHome]) {
			if (key === kept || key.startsWith(`${kept}/`)) offences.push(`an entry inside ${kept}`);
		}
	}
	if (config.web_search === "live") offences.push('web_search = "live"');
	if (config.approval_policy === "untrusted") offences.push('approval_policy = "untrusted"');
	if ("multi_agent" in ((config.features ?? {}) as ConfigTable))
		offences.push("features.multi_agent");
	if ("allow_login_shell" in config) offences.push("allow_login_shell");
	return offences;
}

describe("the instance configuration", () => {
	it.each([LINUX, DARWIN])("holds every key of the table and no other ($system)", (place) => {
		expect(leaves(buildInstanceConfig(DEFAULT_SETTINGS, place).config)).toEqual(
			expectedLeaves(place),
		);
	});

	it("is INSTANCE_CONFIG plus the per-system read entries under the default settings", () => {
		const built = buildInstanceConfig(DEFAULT_SETTINGS, LINUX).config;
		const { permissions: _p, ...rest } = built;
		const { permissions: _q, ...base } = INSTANCE_CONFIG;
		expect(rest).toEqual(base);
		const fs = ((built.permissions as ConfigTable).conversation as ConfigTable)
			.filesystem as ConfigTable;
		expect(fs[LINUX.programDir]).toBe("read");
	});

	it("writes the defaults' values for the security rows", () => {
		const config = buildInstanceConfig(DEFAULT_SETTINGS, DARWIN).config;
		expect(config.approval_policy).toBe("never");
		expect(config.approvals_reviewer).toBe("user");
		expect(config.default_permissions).toBe("conversation");
		expect(FIXED_MODE).toBe("permission-profile:conversation");
		// An agent asks with `uffici_ask`, never with the program's own tools (#3766).
		expect(config.tools).toEqual({ experimental_request_user_input: { enabled: false } });
		const profile = (config.permissions as ConfigTable).conversation as ConfigTable;
		expect(profile.network).toEqual({ enabled: false });
		const fs = profile.filesystem as ConfigTable;
		expect(fs[":minimal"]).toBe("read");
		expect(fs["/tmp"]).toBe("deny");
		expect(fs["/var/tmp"]).toBe("deny");
		expect(fs[":workspace_roots"]).toEqual({ ".": "write" });
		expect(config.mcp_servers).toEqual({
			uffici: { url: "http://127.0.0.1:1", default_tools_approval_mode: "approve" },
		});
		expect(absenceOffences(config, DARWIN)).toEqual([]);
	});

	it("reads back from config.toml as the object written", () => {
		const config = buildInstanceConfig(DEFAULT_SETTINGS, LINUX).config;
		expect(parseConfig(configText(config))).toEqual(config);
	});

	it("names the profile's read roots and the denied temporary roots per system", () => {
		expect(PROFILE_READ_ROOTS.linux).toEqual(["/etc", "/usr"]);
		expect(PROFILE_READ_ROOTS.darwin).not.toContain("/");
		expect(TMP_ROOTS.darwin).toEqual(["/tmp", "/private/tmp", "/var/tmp", "/private/var/tmp"]);
		expect(TMP_ROOTS.linux).toEqual(["/tmp", "/var/tmp"]);
	});
});

describe("the absence rules", () => {
	const base = buildInstanceConfig(DEFAULT_SETTINGS, LINUX).config;
	it.each([
		["sandbox_mode", { ...base, sandbox_mode: "workspace-write" }],
		[
			"a second server",
			{ ...base, mcp_servers: { ...(base.mcp_servers as ConfigTable), x: { url: "u" } } },
		],
		["a removed uffici entry", { ...base, mcp_servers: {} }],
		["untrusted", { ...base, approval_policy: "untrusted" }],
		[
			"multi_agent",
			{ ...base, features: { ...(base.features as ConfigTable), multi_agent: false } },
		],
		["allow_login_shell", { ...base, allow_login_shell: false }],
		["live", { ...base, web_search: "live" }],
	])("catch %s", (_name, config) => {
		expect(absenceOffences(config as ConfigTable, LINUX)).not.toEqual([]);
	});
});

describe("buildInstanceConfig", () => {
	const DEFAULT = buildInstanceConfig(DEFAULT_SETTINGS, LINUX).config;
	const changed = (settings: Partial<CodexSettings>): string[] => {
		const config = buildInstanceConfig({ ...DEFAULT_SETTINGS, ...settings }, LINUX).config;
		const all = new Set([...leaves(config), ...leaves(DEFAULT)]);
		const get = (table: ConfigTable, path: string): unknown =>
			JSON.stringify(
				path
					.match(/"[^"]*"|[^.]+/g)
					?.reduce<unknown>(
						(at, seg) =>
							(at as ConfigTable | undefined)?.[seg.startsWith('"') ? JSON.parse(seg) : seg],
						table,
					),
			);
		return [...all].filter((path) => get(config, path) !== get(DEFAULT, path)).sort();
	};

	it("changes only `model` for the model", () => {
		expect(changed({ model: "gpt-6.2-astra" })).toEqual(["model"]);
	});
	it("changes only `model_reasoning_effort` for the effort", () => {
		expect(changed({ reasoningEffort: "high" })).toEqual(["model_reasoning_effort"]);
	});
	it.each([
		["uffici", []],
		["none", []],
		["codex", ["web_search"]],
	] as const)("maps tools.webSearch %s to its row", (value, rows) => {
		expect(changed({ "tools.webSearch": value })).toEqual(rows);
	});
	it("writes cached for codex, never live, and disabled otherwise", () => {
		const of = (value: CodexSettings["tools.webSearch"]) =>
			buildInstanceConfig({ ...DEFAULT_SETTINGS, "tools.webSearch": value }, LINUX).config
				.web_search;
		expect([of("uffici"), of("codex"), of("none")]).toEqual(["disabled", "cached", "disabled"]);
	});
	it("turns the network on alone", () => {
		expect(changed({ "sandbox.network": "on" })).toEqual([
			"permissions.conversation.network.enabled",
		]);
	});
	it("adds one entry per extra folder", () => {
		expect(
			changed({
				"sandbox.extraReadFolders": ["/data/in"],
				"sandbox.extraWriteFolders": ["/data/out"],
			}),
		).toEqual([`${FS}."/data/in"`, `${FS}."/data/out"`]);
	});
	it("writes the ask policy and keeps the reviewer for approvals: ask", () => {
		const config = buildInstanceConfig({ ...DEFAULT_SETTINGS, approvals: "ask" }, LINUX).config;
		expect(changed({ approvals: "ask" })).toEqual(["approval_policy"]);
		expect(config.approval_policy).toBe(ASK_APPROVAL_POLICY);
		expect(ASK_APPROVAL_POLICY).toBe("on-request");
		expect(config.approvals_reviewer).toBe("user");
	});
	it.each([
		["/", "the root"],
		["data/in", "a relative path"],
		[LINUX.instanceHome, "the instance home"],
		[`${LINUX.ufficiHome}/state`, "a folder inside the Uffici home"],
		["/srv", "a folder holding the Uffici home"],
		[`${LINUX.workspace}/c`, "a folder inside the workspace"],
		["/tmp/x", "a temporary folder"],
		["/var/tmp/x", "a folder in the other temporary folder"],
		["/var", "a folder holding it"],
		["/etc/ssh", "a folder the profile denies"],
		["/etc/ssh/keys", "a folder inside a denied one"],
		["/etc", "a folder holding a denied one"],
	])("throws for %s (%s) as a read or a write folder", (entry) => {
		for (const key of ["sandbox.extraReadFolders", "sandbox.extraWriteFolders"] as const) {
			expect(() => buildInstanceConfig({ ...DEFAULT_SETTINGS, [key]: [entry] }, LINUX)).toThrow(
				RefusedExtraFolder,
			);
		}
	});
	it.each([
		["/private/etc/ssh", "the real path of a denied folder"],
		["/private/etc/ssh/keys", "a folder inside it"],
		["/private/etc", "a folder holding it"],
	])("throws on macOS for %s (%s)", (entry) => {
		for (const key of ["sandbox.extraReadFolders", "sandbox.extraWriteFolders"] as const) {
			expect(() => buildInstanceConfig({ ...DEFAULT_SETTINGS, [key]: [entry] }, DARWIN)).toThrow(
				RefusedExtraFolder,
			);
		}
	});
	it("never rewrites a row the profile already holds: a read row stays a read row", () => {
		expect(() =>
			buildInstanceConfig(
				{ ...DEFAULT_SETTINGS, "sandbox.extraWriteFolders": ["/System/Library/OpenSSL"] },
				DARWIN,
			),
		).toThrow(RefusedExtraFolder);
		// A folder beside the rows is still an extra folder.
		const { config } = buildInstanceConfig(
			{ ...DEFAULT_SETTINGS, "sandbox.extraReadFolders": ["/srv/data"] },
			LINUX,
		);
		expect(JSON.stringify(config)).toContain("/srv/data");
	});
	it("refuses each kept folder on its own, with the folders apart", () => {
		const apart: InstancePlace = {
			system: "linux",
			programDir: "/opt/p/bin",
			ufficiHome: "/u",
			instanceHome: "/i",
			dataDir: "/d",
			workspace: "/w",
		};
		for (const entry of ["/u", "/i/x", "/d", "/w/c"]) {
			expect(() =>
				buildInstanceConfig({ ...DEFAULT_SETTINGS, "sandbox.extraWriteFolders": [entry] }, apart),
			).toThrow(RefusedExtraFolder);
		}
		expect(() =>
			buildInstanceConfig({ ...DEFAULT_SETTINGS, "sandbox.extraWriteFolders": ["/data"] }, apart),
		).not.toThrow();
	});
	it.each(["/private/tmp/a", "/private/var/tmp/a", "/private/var"])(
		"throws for %s on macOS",
		(entry) => {
			expect(() =>
				buildInstanceConfig({ ...DEFAULT_SETTINGS, "sandbox.extraReadFolders": [entry] }, DARWIN),
			).toThrow(RefusedExtraFolder);
		},
	);

	it("never writes a must-be-absent key under any combination of settings", () => {
		const values = {
			"tools.webSearch": ["uffici", "codex", "none"],
			"sandbox.network": ["off", "on"],
			approvals: ["never", "ask"],
			reasoningEffort: ["low", "high"],
			folders: [[], ["/data/a"]],
		} as const;
		for (const web of values["tools.webSearch"])
			for (const net of values["sandbox.network"])
				for (const approvals of values.approvals)
					for (const effort of values.reasoningEffort)
						for (const folders of values.folders)
							for (const place of [LINUX, DARWIN]) {
								const config = buildInstanceConfig(
									{
										...DEFAULT_SETTINGS,
										"tools.webSearch": web,
										"sandbox.network": net,
										approvals,
										reasoningEffort: effort,
										"sandbox.extraReadFolders": folders,
										"sandbox.extraWriteFolders": folders,
									},
									place,
								).config;
								expect(absenceOffences(config, place)).toEqual([]);
							}
	});
});

describe("the settings", () => {
	it("read a missing key as its default and {} as the defaults", () => {
		expect(codexSettings({})).toEqual(DEFAULT_SETTINGS);
		expect(codexSettings({ approvals: "ask" })).toEqual({ ...DEFAULT_SETTINGS, approvals: "ask" });
	});
	it.each([
		["tools.webSearch", "live"],
		["sandbox.network", true],
		["approvals", "untrusted"],
		["model", ""],
		["sandbox.extraReadFolders", "/data"],
		["sandbox.extraWriteFolders", ["/a", "/b", "/c", "/d", "/e", "/f", "/g", "/h", "/i"]],
	])("throw on %s = %j", (key, value) => {
		expect(() => codexSettings({ [key]: value })).toThrow(InvalidSettings);
	});
	it("withhold Uffici's web_search unless the instance uses it", () => {
		expect(withheldFor({ ...DEFAULT_SETTINGS, "tools.webSearch": "codex" })).toEqual([
			"web_search",
		]);
		expect(withheldFor({ ...DEFAULT_SETTINGS, "tools.webSearch": "none" })).toEqual(["web_search"]);
		expect(withheldFor(DEFAULT_SETTINGS)).toEqual([]);
	});
});

describe("the default model and effort", () => {
	const facts = JSON.parse(
		readFileSync(new URL("../dev/probe-facts.json", import.meta.url), "utf8"),
	) as { defaults: { DEFAULT_MODEL_ID: string; DEFAULT_REASONING_EFFORT: string } };
	const manifest = JSON.parse(
		readFileSync(new URL("../uffici-plugin.json", import.meta.url), "utf8"),
	) as { settings: { key: string; default: unknown; values?: unknown[] }[] };
	const defaults = Object.fromEntries(manifest.settings.map((s) => [s.key, s.default]));

	it("are #3290's recorded values", () => {
		expect(DEFAULT_MODEL_ID).toBe(facts.defaults.DEFAULT_MODEL_ID);
		expect(DEFAULT_REASONING_EFFORT).toBe(facts.defaults.DEFAULT_REASONING_EFFORT);
	});
	it("are the manifest's settings defaults, and so is every other default", () => {
		expect(defaults).toEqual(DEFAULT_SETTINGS);
	});
	it("offer `ask` beside the default `never` in the manifest's approvals values (#3418)", () => {
		expect(manifest.settings.find((s) => s.key === "approvals")?.values).toEqual(["never", "ask"]);
	});
});
