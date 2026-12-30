/** The instance home: the layout, every start's clearing and the multiplexer's command. */

import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { InstanceNotReady } from "@uffici-for-acp/core";
import { DRIFT_FILE } from "@uffici-for-acp/core/kit";
import { afterEach, describe, expect, it } from "vitest";

import { DEV_MODEL_VARIABLE } from "../src/env.ts";
import {
	clearInstance,
	clearProgramState,
	detectDrift,
	devModelSeam,
	hasKeyFile,
	hasSignIn,
	homePaths,
	layoutHome,
	MUX_BUNDLE,
	PROGRAM_STDERR_FILE,
	readRecordedDrift,
	recordRunningDrift,
	removeConversationHome,
	SESSION_STORE_DIR,
	SIGN_IN_METHOD_FILE,
	settleSignIn,
	signInMethodOf,
	start,
	templateDigest,
} from "../src/home.ts";
import {
	ISSUER,
	type IssuerFetch,
	PLAN_DIR,
	planAuthFile,
	planSignOutFailed,
} from "../src/plan-session.ts";
import { PROGRAM_HASH_FILE, programPath } from "../src/program.ts";
import { makeRig, type Rig } from "./support/plugin-dir.ts";

const rigs: Rig[] = [];
function rig(version?: string): Rig {
	const made = makeRig(version === undefined ? {} : { version });
	rigs.push(made);
	return made;
}
afterEach(() => {
	for (const made of rigs.splice(0)) rmSync(made.root, { recursive: true, force: true });
});

const noPolicy = (r: Rig) => join(r.root, "no-policy");

describe("the layout", () => {
	it("makes the home's folders owner-only, copies the notice and writes the default template once", () => {
		const r = rig();
		layoutHome(r.instance, { pluginDir: r.pluginDir });
		const paths = homePaths(r.instance);
		for (const dir of [paths.osHome, paths.lobby, paths.homes, paths.template]) {
			expect(statSync(dir).mode & 0o777).toBe(0o700);
		}
		expect(readFileSync(paths.notice, "utf8")).toBe("the notice\n");
		const hash = readFileSync(paths.templateHash, "utf8");
		writeFileSync(join(paths.template, "config.toml"), "changed");
		layoutHome(r.instance, { pluginDir: r.pluginDir });
		expect(readFileSync(join(paths.template, "config.toml"), "utf8")).toBe("changed");
		expect(readFileSync(paths.templateHash, "utf8")).toBe(hash);
	});

	it("digests the template by name, whatever the order", () => {
		expect(templateDigest({ a: "1", b: "2" })).toBe(templateDigest({ b: "2", a: "1" }));
		expect(templateDigest({ a: "1", b: "2" })).not.toBe(templateDigest({ a: "2", b: "1" }));
	});
});

describe("the development model seam", () => {
	it("is honoured only in a development directory, for a loopback origin", () => {
		const dev = rig();
		const release = rig("1.2.3");
		expect(devModelSeam({}, dev.pluginDir)).toEqual({ kind: "none" });
		expect(devModelSeam({ [DEV_MODEL_VARIABLE]: "http://127.0.0.1:4000" }, dev.pluginDir)).toEqual({
			kind: "honoured",
			origin: "http://127.0.0.1:4000",
		});
		for (const value of ["http://example.com:1", "http://127.0.0.1:70000", "https://localhost:1"]) {
			expect(devModelSeam({ [DEV_MODEL_VARIABLE]: value }, dev.pluginDir).kind).toBe("refused");
		}
		expect(
			devModelSeam({ [DEV_MODEL_VARIABLE]: "http://localhost:4000" }, release.pluginDir).kind,
		).toBe("refused");
	});
});

describe("a start", () => {
	it("clears everything but each home's session store and answers the multiplexer's command", async () => {
		const r = rig();
		layoutHome(r.instance, { pluginDir: r.pluginDir });
		const paths = homePaths(r.instance);
		writeFileSync(join(paths.osHome, "cache"), "x");
		writeFileSync(join(paths.lobby, "left"), "x");
		const home = join(paths.homes, "abc");
		mkdirSync(join(home, SESSION_STORE_DIR, "w", "s1"), { recursive: true });
		mkdirSync(join(home, "memory"));
		writeFileSync(join(paths.homes, "stray"), "x");
		writeFileSync(join(r.instance.dataDir, DRIFT_FILE), "{}");
		const command = await start(
			r.instance,
			{ PATH: "/bin", XAI_API_KEY: "never" },
			{ model: "grok-4.5" },
			{ pluginDir: r.pluginDir, policyRoot: noPolicy(r), node: "/node", env: {} },
		);
		expect(existsSync(join(paths.osHome, "cache"))).toBe(false);
		expect(existsSync(join(paths.lobby, "left"))).toBe(false);
		expect(existsSync(join(home, "memory"))).toBe(false);
		expect(existsSync(join(paths.homes, "stray"))).toBe(false);
		expect(existsSync(join(home, SESSION_STORE_DIR, "w", "s1"))).toBe(true);
		expect(existsSync(join(r.instance.dataDir, DRIFT_FILE))).toBe(false);
		expect(readFileSync(join(paths.template, "config.toml"), "utf8")).toContain('"grok-4.5"');
		expect(command).toEqual({
			command: "/node",
			args: [
				join(r.pluginDir, MUX_BUNDLE),
				programPath(r.pluginDir),
				paths.apiKeyFile,
				r.instance.home,
				"apiKey",
			],
			env: { PATH: "/bin", HOME: paths.osHome },
			cwd: paths.osHome,
			stderrFile: join(r.instance.dataDir, PROGRAM_STDERR_FILE),
		});
	});

	it("passes the honoured seam to the program, and a release keeps no stderr file", async () => {
		const dev = rig();
		const command = await start(
			dev.instance,
			{},
			{},
			{
				pluginDir: dev.pluginDir,
				policyRoot: noPolicy(dev),
				env: { [DEV_MODEL_VARIABLE]: "http://127.0.0.1:4000" },
			},
		);
		expect(command.env?.GROK_XAI_API_BASE_URL).toBe("http://127.0.0.1:4000/v1");
		expect(command.command).toBe(process.execPath);
		const release = rig("1.2.3");
		const released = await start(
			release.instance,
			{},
			{},
			{ pluginDir: release.pluginDir, policyRoot: noPolicy(release) },
		);
		expect(released.stderrFile).toBeUndefined();
	});

	it("refuses settings it cannot take, by key", async () => {
		const r = rig();
		await expect(
			start(
				r.instance,
				{},
				{ model: "other" },
				{ pluginDir: r.pluginDir, policyRoot: noPolicy(r) },
			),
		).rejects.toThrow(/model/);
	});

	it("refuses what no start repairs: a policy, a changed program, no multiplexer, a refused seam", async () => {
		const policy = rig();
		mkdirSync(join(policy.root, "pol", "etc", "grok"), { recursive: true });
		writeFileSync(join(policy.root, "pol", "etc", "grok", "managed.toml"), "x");
		await expect(
			start(
				policy.instance,
				{},
				{},
				{ pluginDir: policy.pluginDir, policyRoot: join(policy.root, "pol") },
			),
		).rejects.toMatchObject({ reason: "machine_policy" });

		const changed = rig();
		writeFileSync(join(changed.pluginDir, PROGRAM_HASH_FILE), "other\n");
		await expect(
			detectDrift(changed.instance, {
				pluginDir: changed.pluginDir,
				policyRoot: noPolicy(changed),
			}),
		).rejects.toBeInstanceOf(InstanceNotReady);

		const noMux = rig();
		rmSync(join(noMux.pluginDir, MUX_BUNDLE));
		await expect(
			detectDrift(noMux.instance, { pluginDir: noMux.pluginDir, policyRoot: noPolicy(noMux) }),
		).rejects.toMatchObject({ detail: "program_changed" });

		const release = rig("1.2.3");
		await expect(
			detectDrift(release.instance, {
				pluginDir: release.pluginDir,
				policyRoot: noPolicy(release),
				env: { [DEV_MODEL_VARIABLE]: "http://127.0.0.1:4000" },
			}),
		).rejects.toMatchObject({ detail: "dev_model_seam" });
	});
});

describe("drift", () => {
	it("finds a template that changed or went missing, the seam, and what the program did", async () => {
		const r = rig();
		const options = { pluginDir: r.pluginDir, policyRoot: noPolicy(r), env: {} };
		expect(await detectDrift(r.instance, options)).toEqual(["template_hash"]);
		await start(r.instance, {}, {}, options);
		expect(await detectDrift(r.instance, options)).toEqual([]);
		const paths = homePaths(r.instance);
		writeFileSync(join(paths.template, "sandbox.toml"), "edited");
		recordRunningDrift(r.instance.dataDir, "mode");
		recordRunningDrift(r.instance.dataDir, "permission_request");
		expect(
			readRecordedDrift(r.instance.dataDir)
				.map(({ kind }) => kind)
				.sort(),
		).toEqual(["mode", "permission_request"]);
		expect(
			await detectDrift(r.instance, {
				...options,
				env: { [DEV_MODEL_VARIABLE]: "http://127.0.0.1:4000" },
			}),
		).toEqual(["dev_model_seam", "mode", "permission_request", "template_hash"]);
	});
});

describe("a conversation's home", () => {
	it("goes whole with its session, found by id alone, never by a path", () => {
		const r = rig();
		layoutHome(r.instance, { pluginDir: r.pluginDir });
		const paths = homePaths(r.instance);
		mkdirSync(join(paths.homes, "a", SESSION_STORE_DIR, "w", "s-1"), { recursive: true });
		mkdirSync(join(paths.homes, "b", SESSION_STORE_DIR, "w", "s-2"), { recursive: true });
		writeFileSync(join(paths.homes, "b", SESSION_STORE_DIR, "w", "s-3"), "file");
		expect(removeConversationHome(r.instance, "../a", new Set())).toBe(false);
		expect(removeConversationHome(r.instance, "s-3", new Set())).toBe(false);
		expect(removeConversationHome(r.instance, "s-1", new Set())).toBe(true);
		expect(existsSync(join(paths.homes, "a"))).toBe(false);
		expect(existsSync(join(paths.homes, "b"))).toBe(true);
		expect(removeConversationHome(r.instance, "s-1", new Set())).toBe(false);
	});

	it("keeps a conversation's newer session when a reset's old one is removed (#3980)", () => {
		const r = rig();
		layoutHome(r.instance, { pluginDir: r.pluginDir });
		const paths = homePaths(r.instance);
		const folder = join(paths.homes, "a", SESSION_STORE_DIR, "w");
		const oldId = "01a2c471-0000-7000-8000-000000000001";
		const newId = "01a2c471-0000-7000-8000-000000000002";
		mkdirSync(join(folder, oldId), { recursive: true });
		mkdirSync(join(folder, newId), { recursive: true });
		mkdirSync(join(folder, "commands"), { recursive: true });
		expect(removeConversationHome(r.instance, oldId, new Set([newId]))).toBe(true);
		expect(existsSync(join(folder, oldId))).toBe(false);
		expect(existsSync(join(folder, newId))).toBe(true);
		// The last session of the conversation takes the whole home with it.
		expect(removeConversationHome(r.instance, newId, new Set())).toBe(true);
		expect(existsSync(join(paths.homes, "a"))).toBe(false);
	});

	it("removes the whole home on a purge, whatever session nobody holds is left there (#3980)", () => {
		const r = rig();
		layoutHome(r.instance, { pluginDir: r.pluginDir });
		const paths = homePaths(r.instance);
		const folder = join(paths.homes, "a", SESSION_STORE_DIR, "w");
		const purged = "01a2c471-0000-7000-8000-000000000005";
		// A session opened and never prompted, or a directory a command made: nobody holds it.
		const orphan = "01a2c471-0000-7000-8000-000000000006";
		const elsewhere = "01a2c471-0000-7000-8000-000000000007";
		mkdirSync(join(folder, purged), { recursive: true });
		mkdirSync(join(folder, orphan), { recursive: true });
		writeFileSync(join(folder, "prompt_history.jsonl"), "{}\n");
		expect(removeConversationHome(r.instance, purged, new Set([elsewhere]))).toBe(true);
		expect(existsSync(join(paths.homes, "a"))).toBe(false);
	});

	it("never reads a store's folder that is a link as holding a kept session (#3980)", () => {
		const r = rig();
		layoutHome(r.instance, { pluginDir: r.pluginDir });
		const paths = homePaths(r.instance);
		const store = join(paths.homes, "a", SESSION_STORE_DIR);
		const id = "01a2c471-0000-7000-8000-000000000008";
		const kept = "01a2c471-0000-7000-8000-000000000009";
		mkdirSync(join(store, "w", id), { recursive: true });
		mkdirSync(join(r.root, "outside", kept), { recursive: true });
		symlinkSync(join(r.root, "outside"), join(store, "linked"));
		expect(removeConversationHome(r.instance, id, new Set([kept]))).toBe(true);
		expect(existsSync(join(paths.homes, "a"))).toBe(false);
		expect(existsSync(join(r.root, "outside", kept))).toBe(true);
	});

	it("never removes a session through a home that is a link (#3980)", () => {
		const r = rig();
		layoutHome(r.instance, { pluginDir: r.pluginDir });
		const paths = homePaths(r.instance);
		const outside = join(r.root, "outside");
		const id = "01a2c471-0000-7000-8000-00000000000a";
		const kept = "01a2c471-0000-7000-8000-00000000000b";
		mkdirSync(join(outside, SESSION_STORE_DIR, "w", id), { recursive: true });
		mkdirSync(join(outside, SESSION_STORE_DIR, "w", kept), { recursive: true });
		symlinkSync(outside, join(paths.homes, "a"));
		expect(removeConversationHome(r.instance, id, new Set([kept]))).toBe(false);
		expect(existsSync(join(outside, SESSION_STORE_DIR, "w", id))).toBe(true);
	});

	it("never removes a session through a store that is a link (#3980)", () => {
		const r = rig();
		layoutHome(r.instance, { pluginDir: r.pluginDir });
		const paths = homePaths(r.instance);
		const outside = join(r.root, "outside", "w");
		const id = "01a2c471-0000-7000-8000-000000000003";
		mkdirSync(join(outside, id), { recursive: true });
		mkdirSync(join(outside, "01a2c471-0000-7000-8000-000000000004"), { recursive: true });
		mkdirSync(join(paths.homes, "a"), { recursive: true });
		symlinkSync(join(r.root, "outside"), join(paths.homes, "a", SESSION_STORE_DIR));
		expect(
			removeConversationHome(r.instance, id, new Set(["01a2c471-0000-7000-8000-000000000004"])),
		).toBe(false);
		expect(existsSync(join(outside, id))).toBe(true);
	});

	it("clears a store that is a link, never following it", () => {
		const r = rig();
		layoutHome(r.instance, { pluginDir: r.pluginDir });
		const paths = homePaths(r.instance);
		const outside = join(r.root, "outside");
		mkdirSync(join(outside, "kept"), { recursive: true });
		mkdirSync(join(paths.homes, "a"), { recursive: true });
		symlinkSync(outside, join(paths.homes, "a", SESSION_STORE_DIR));
		symlinkSync(outside, join(paths.homes, "linked"));
		expect(clearProgramState(r.instance)).toBe(2);
		expect(existsSync(join(outside, "kept"))).toBe(true);
	});
});

describe("signing out", () => {
	it("removes every home and the key file, and the key is never read", async () => {
		const r = rig();
		layoutHome(r.instance, { pluginDir: r.pluginDir });
		const paths = homePaths(r.instance);
		expect(hasKeyFile(r.instance)).toBe(false);
		writeFileSync(paths.apiKeyFile, "");
		expect(hasKeyFile(r.instance)).toBe(false);
		writeFileSync(paths.apiKeyFile, "xai-not-a-real-key\n");
		expect(hasKeyFile(r.instance)).toBe(true);
		mkdirSync(join(paths.homes, "a", SESSION_STORE_DIR), { recursive: true });
		writeFileSync(`${paths.apiKeyFile}.new`, "xai-half-written\n");
		// The placeholder the program binds over a denied folder has no permissions at all.
		const placeholder = join(paths.homes, "a", "sandbox-blocked-dir.1");
		mkdirSync(join(placeholder, "inner"), { recursive: true });
		chmodSync(join(placeholder, "inner"), 0o000);
		chmodSync(placeholder, 0o000);
		await clearInstance(r.instance);
		expect(existsSync(join(paths.homes, "a"))).toBe(false);
		expect(hasKeyFile(r.instance)).toBe(false);
		expect(existsSync(`${paths.apiKeyFile}.new`)).toBe(false);
	});
});

describe("🔴 a Grok plan's session in the instance home", () => {
	const plant = (r: Rig) => {
		mkdirSync(join(r.instance.home, PLAN_DIR), { recursive: true });
		writeFileSync(
			planAuthFile(r.instance.home),
			JSON.stringify({
				[`${ISSUER}::u`]: {
					key: "a",
					auth_mode: "oidc",
					refresh_token: "r",
					oidc_issuer: ISSUER,
					oidc_client_id: "c",
				},
			}),
		);
	};
	const revoking = () => {
		const calls: string[] = [];
		const fetch: IssuerFetch = async (url) => {
			calls.push(url);
			return new Response(null, { status: 200 });
		};
		return { calls, fetch };
	};

	it("keeps the plan's session through a plan's start, and names the method for the multiplexer", async () => {
		const r = rig();
		layoutHome(r.instance, { pluginDir: r.pluginDir });
		plant(r);
		const issuer = revoking();
		const options = {
			pluginDir: r.pluginDir,
			policyRoot: noPolicy(r),
			env: {},
			issuerFetch: issuer.fetch,
		};
		const command = await start(r.instance, {}, { signIn: "grokPlan" }, options);
		expect(command.args.at(-1)).toBe("grokPlan");
		expect(readFileSync(join(r.instance.home, SIGN_IN_METHOD_FILE), "utf8")).toBe("grokPlan\n");
		expect(signInMethodOf(r.instance)).toBe("grokPlan");
		expect(hasSignIn(r.instance)).toBe(true);
		expect(readFileSync(join(homePaths(r.instance).template, "config.toml"), "utf8")).toContain(
			'preferred_method = "oidc"',
		);
		expect(issuer.calls).toEqual([]);

		await start(r.instance, {}, {}, options);
		expect(issuer.calls).toEqual([`${ISSUER}/oauth2/revoke`]);
		expect(existsSync(join(r.instance.home, PLAN_DIR))).toBe(false);
		expect(signInMethodOf(r.instance)).toBe("apiKey");
		expect(hasSignIn(r.instance)).toBe(false);
		expect(planSignOutFailed(r.instance.home)).toBe(false);
	});

	it("revokes the plan's session on sign-out, and reads an unknown method as a key", async () => {
		const r = rig();
		layoutHome(r.instance, { pluginDir: r.pluginDir });
		plant(r);
		writeFileSync(join(r.instance.home, SIGN_IN_METHOD_FILE), "other\n");
		expect(signInMethodOf(r.instance)).toBe("apiKey");
		const issuer = revoking();
		await clearInstance(r.instance, { pluginDir: r.pluginDir, issuerFetch: issuer.fetch });
		expect(issuer.calls).toEqual([`${ISSUER}/oauth2/revoke`]);
		expect(existsSync(join(r.instance.home, PLAN_DIR))).toBe(false);
		expect(existsSync(join(r.instance.home, SIGN_IN_METHOD_FILE))).toBe(false);
	});

	it("settles the method before a start, for a sign-in run before the first one (#3972 review)", async () => {
		const r = rig();
		layoutHome(r.instance, { pluginDir: r.pluginDir });
		const issuer = revoking();
		const options = { pluginDir: r.pluginDir, env: {}, issuerFetch: issuer.fetch };
		await settleSignIn(r.instance, { signIn: "grokPlan" }, options);
		expect(signInMethodOf(r.instance)).toBe("grokPlan");
		plant(r);
		// Settings it cannot read change nothing: the start refuses them itself.
		await settleSignIn(r.instance, { signIn: "nonsense" }, options);
		expect(signInMethodOf(r.instance)).toBe("grokPlan");
		expect(issuer.calls).toEqual([]);
		await settleSignIn(r.instance, {}, options);
		expect(signInMethodOf(r.instance)).toBe("apiKey");
		expect(issuer.calls).toEqual([`${ISSUER}/oauth2/revoke`]);
		expect(existsSync(join(r.instance.home, PLAN_DIR))).toBe(false);
	});
});
