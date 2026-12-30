/** The doctor's lines and the install-time steps, on a rig with a stand-in program. */

import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

import { INSTANCE_REPORT_FILE, type Instance, type SandboxVerdict } from "@uffici-for-acp/core";
import { afterEach, describe, expect, it } from "vitest";

import { grokDoctorLines, manifestFailureSentence } from "../src/doctor.ts";
import { homePaths, layoutHome, recordRunningDrift, SIGN_IN_METHOD_FILE } from "../src/home.ts";
import {
	PLAN_DIR,
	PLAN_REFUSED_FILE,
	PLAN_SIGN_OUT_FAILED_FILE,
	PLAN_SIGN_OUT_REMEDY,
	planAuthFile,
} from "../src/plan-session.ts";
import { POLICY_DIRS } from "../src/policy.ts";
import {
	PROGRAM_HASH_FILE,
	PROGRAM_PIN_FILE,
	programPath,
	recordedProgramHash,
} from "../src/program.ts";
import { doctorMain } from "../src/steps/doctor.ts";
import { fetchBytes, INSTALL_EXIT, install, installMain } from "../src/steps/install.ts";
import { BWRAP_PROBE_ARGS, PREFLIGHT_EXIT, preflight } from "../src/steps/preflight.ts";
import {
	SANDBOX_CHECK_EXIT,
	sandboxCheckMain,
	sandboxCheckStep,
} from "../src/steps/sandbox-check.ts";
import {
	REVOKE_FAILED_LINE,
	UNINSTALL_REVOKE_TIMEOUT_MS,
	uninstallMain,
} from "../src/steps/uninstall.ts";
import { makeRig, type Rig } from "./support/plugin-dir.ts";

const MANIFEST = fileURLToPath(new URL("../uffici-plugin.json", import.meta.url));
let rig: Rig | undefined;
afterEach(() => {
	if (rig !== undefined) rmSync(rig.root, { recursive: true, force: true });
	rig = undefined;
});

function laidOut(version = "0.0.0"): Rig {
	rig = makeRig();
	const manifest = JSON.parse(readFileSync(MANIFEST, "utf8")) as { install: unknown };
	writeFileSync(
		join(rig.pluginDir, "uffici-plugin.json"),
		JSON.stringify({ version, install: manifest.install }),
	);
	layoutHome(rig.instance, { pluginDir: rig.pluginDir });
	return rig;
}

function report(instance: Instance, body: Record<string, unknown>): void {
	writeFileSync(join(instance.dataDir, INSTANCE_REPORT_FILE), JSON.stringify(body));
}

async function lines(
	r: Rig,
	verdict: SandboxVerdict = "ok",
	policyRoot = join(r.root, "no-policy"),
): Promise<Record<string, { ok: boolean; text: string }>> {
	const out: Record<string, { ok: boolean; text: string }> = {};
	for (const line of grokDoctorLines({
		pluginDir: r.pluginDir,
		sandbox: async () => verdict,
		policyRoot,
	})) {
		out[line.id] = await line.run(r.instance);
	}
	return out;
}

describe("the doctor", () => {
	it("passes every line on a laid-out, signed-in instance", async () => {
		const r = laidOut();
		writeFileSync(homePaths(r.instance).apiKeyFile, "k\n", { mode: 0o600 });
		report(r.instance, {
			signInState: "signed_in",
			settingsInForce: { keys: { model: { value: "grok-4.6", state: "in_force" } } },
		});
		const got = await lines(r);
		for (const [id, line] of Object.entries(got)) expect([id, line.ok]).toEqual([id, true]);
		expect(got.sign_in?.text).toBe("sign-in: signed in");
		expect(got.model?.text).toBe("model: grok-4.6");
		expect(got.versions?.text).toBe("versions: harness 1.0.122, as the release pins it");
		expect(got.machine_policy?.text).toBe("machine policy: none");
	});

	it("says what to do for each failing line", async () => {
		const r = laidOut();
		let got = await lines(r, "cannot_start");
		expect(got.sandbox).toEqual({
			ok: false,
			text: `sandbox: ${manifestFailureSentence(r.pluginDir, 21)}`,
		});
		expect(got.sign_in?.text).toBe("sign-in: no key. Run uffici sign-in");
		expect(got.model?.text).toMatch(/^model: no report yet/);
		writeFileSync(homePaths(r.instance).apiKeyFile, "k\n");
		report(r.instance, {
			signInState: "not_signed_in",
			settingsInForce: { keys: { model: { value: "grok-9", state: "refused" } } },
		});
		recordRunningDrift(r.instance.dataDir, "mode");
		mkdirSync(join(r.root, "pol", POLICY_DIRS[0] as string), { recursive: true });
		writeFileSync(join(r.root, "pol", POLICY_DIRS[0] as string, "x"), "");
		rmSync(homePaths(r.instance).notice);
		writeFileSync(join(r.pluginDir, PROGRAM_HASH_FILE), "other\n");
		got = await lines(r, "ok", join(r.root, "pol"));
		expect(got.sign_in?.text).toMatch(/refused/);
		expect(got.model?.ok).toBe(false);
		expect(got.drift?.ok).toBe(false);
		expect(got.instance_home?.text).toMatch(/missing\. Run uffici setup again$/);
		expect(got.versions?.text).toMatch(/changed since setup/);
		expect(got.machine_policy?.ok).toBe(false);
		rmSync(programPath(r.pluginDir));
		expect((await lines(r)).versions?.text).toMatch(/not installed/);
		rmSync(join(r.pluginDir, PROGRAM_PIN_FILE));
		expect((await lines(r)).versions?.text).toMatch(/pin is unreadable/);
	});

	it("reads a key not yet checked as in place, and a sandbox failure with no sentence", async () => {
		const r = laidOut();
		writeFileSync(homePaths(r.instance).apiKeyFile, "k\n");
		writeFileSync(join(r.pluginDir, "uffici-plugin.json"), "not json");
		const got = await lines(r, "does_not_confine");
		expect(got.sign_in).toEqual({
			ok: true,
			text: "sign-in: a key is in place; it is checked when the agent next opens a conversation",
		});
		expect(got.sandbox?.text).toBe("sandbox: the sandbox check failed. Run uffici setup again");
		expect(manifestFailureSentence(r.pluginDir, 99)).toBeUndefined();
	});

	it("🔴 reads a Grok plan's sign-in by its file and markers, never naming the account", async () => {
		const r = laidOut();
		writeFileSync(join(r.instance.home, SIGN_IN_METHOD_FILE), "grokPlan\n");
		expect((await lines(r)).sign_in).toEqual({
			ok: false,
			text: "sign-in: no Grok plan sign-in. Run uffici sign-in",
		});
		mkdirSync(join(r.instance.home, PLAN_DIR), { recursive: true });
		writeFileSync(
			planAuthFile(r.instance.home),
			JSON.stringify({
				"https://auth.x.ai::u": {
					key: "a",
					auth_mode: "oidc",
					refresh_token: "r",
					email: "person@example.com",
				},
			}),
		);
		let got = await lines(r);
		expect(got.sign_in).toEqual({
			ok: true,
			text: "sign-in: a Grok plan (a personal subscription), kept on this machine",
		});
		report(r.instance, { signInState: "not_signed_in" });
		got = await lines(r);
		expect(got.sign_in?.text).toMatch(/was refused\. Run uffici sign-in again$/);
		writeFileSync(join(r.instance.home, PLAN_REFUSED_FILE), "");
		got = await lines(r);
		expect(got.sign_in?.text).toMatch(/has ended\. Run uffici sign-in again$/);
		expect(JSON.stringify(got)).not.toContain("person@example.com");
	});

	it("says a plan's sign-in that could not be ended, after a move to a key", async () => {
		const r = laidOut();
		writeFileSync(homePaths(r.instance).apiKeyFile, "k\n");
		writeFileSync(join(r.instance.home, PLAN_SIGN_OUT_FAILED_FILE), "");
		expect((await lines(r)).sign_in).toEqual({
			ok: false,
			text: `sign-in: the Grok plan's sign-in could not be ended. ${PLAN_SIGN_OUT_REMEDY}`,
		});
	});

	it("🔴 says a plan's sign-in that could not be ended, under a Grok plan too (#3972 review)", async () => {
		const r = laidOut();
		writeFileSync(join(r.instance.home, SIGN_IN_METHOD_FILE), "grokPlan\n");
		writeFileSync(join(r.instance.home, PLAN_SIGN_OUT_FAILED_FILE), "");
		expect((await lines(r)).sign_in?.text).toBe(
			`sign-in: the Grok plan's sign-in could not be ended. ${PLAN_SIGN_OUT_REMEDY}`,
		);
	});

	it("prints the core's lines then the package's through its step", async () => {
		const r = laidOut();
		const printed: string[] = [];
		const code = await doctorMain([r.instance.home, r.instance.dataDir], r.pluginDir, {
			env: { PATH: "" },
			policyRoot: join(r.root, "no-policy"),
			system: process.platform,
			arch: process.arch,
			write: (line) => printed.push(line),
		});
		expect(printed.length).toBeGreaterThan(5);
		expect(printed.some((line) => line.includes("instance home:"))).toBe(true);
		expect(code).not.toBe(0); // no key yet, and no sandbox on an empty PATH
	});
});

describe("the preflight step", () => {
	const ubuntu = {
		arch: "x64",
		kernelRelease: "6.8.0",
		osReleaseText: 'ID=ubuntu\nVERSION_ID="24.04"',
	} as const;
	function bin(r: Rig): string {
		const dir = join(r.root, "bin");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "bwrap"), "#!/bin/sh\n");
		chmodSync(join(dir, "bwrap"), 0o755);
		return dir;
	}

	it("refuses another system, a missing or failing sandbox, and a machine policy", () => {
		const r = laidOut();
		const policyRoot = join(r.root, "no-policy");
		expect(preflight({ system: "darwin" })).toBe(PREFLIGHT_EXIT.unsupportedSystem);
		const base = { system: "linux", systemFacts: ubuntu, policyRoot } as const;
		expect(preflight({ ...base, env: { PATH: join(r.root, "none") } })).toBe(
			PREFLIGHT_EXIT.sandbox,
		);
		const path = bin(r);
		let probed: readonly string[] = [];
		expect(
			preflight({
				...base,
				env: { PATH: path },
				runBwrap: (_bwrap, args) => {
					probed = args;
					return 1;
				},
			}),
		).toBe(PREFLIGHT_EXIT.sandbox);
		expect(probed).toEqual(BWRAP_PROBE_ARGS);
		expect(preflight({ ...base, env: { PATH: path }, runBwrap: () => 0 })).toBe(0);
		mkdirSync(join(r.root, "pol", POLICY_DIRS[1] as string), { recursive: true });
		writeFileSync(join(r.root, "pol", POLICY_DIRS[1] as string, "x"), "");
		expect(
			preflight({
				...base,
				policyRoot: join(r.root, "pol"),
				env: { PATH: path },
				runBwrap: () => 0,
			}),
		).toBe(PREFLIGHT_EXIT.machinePolicy);
	});
});

describe("the install step", () => {
	const PROGRAM = Buffer.from("#!/bin/sh\necho grok\n");
	const ARCHIVE = gzipSync(PROGRAM);
	const hex = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

	function pinned(r: Rig, sources: string[], archiveSha = hex(ARCHIVE)): void {
		writeFileSync(
			join(r.pluginDir, PROGRAM_PIN_FILE),
			JSON.stringify({
				version: "1.0.122",
				sources,
				systems: {
					"linux-x64": { archive: "grok.gz", archiveSha256: archiveSha, sha256: hex(PROGRAM) },
				},
			}),
		);
		rmSync(programPath(r.pluginDir));
		rmSync(join(r.pluginDir, PROGRAM_HASH_FILE));
	}

	it("takes the first source whose archive and program match, records the hash, lays the home out", async () => {
		rig = makeRig();
		const r = rig;
		pinned(r, ["https://a.invalid", "https://b.invalid", "https://c.invalid"]);
		const asked: string[] = [];
		const answers: Record<string, Uint8Array | null> = {
			"https://a.invalid/grok.gz": null,
			"https://b.invalid/grok.gz": gzipSync(Buffer.from("other")),
			"https://c.invalid/grok.gz": ARCHIVE,
		};
		const code = await install({
			pluginDir: r.pluginDir,
			instanceHome: r.instance.home,
			dataDir: r.instance.dataDir,
			system: "linux",
			arch: "x64",
			fetch: async (url) => {
				asked.push(url);
				return answers[url] ?? null;
			},
		});
		expect(code).toBe(0);
		expect(asked).toEqual(Object.keys(answers));
		expect(readFileSync(programPath(r.pluginDir))).toEqual(PROGRAM);
		expect(recordedProgramHash(r.pluginDir)).toBe(hex(PROGRAM));
		expect(existsSync(`${programPath(r.pluginDir)}.new`)).toBe(false);
		expect(existsSync(homePaths(r.instance).template)).toBe(true);
	});

	it("fails 20 and writes nothing when no source matches, or the archive is no gzip", async () => {
		rig = makeRig();
		const r = rig;
		const notGzip = Buffer.from("not a gzip");
		pinned(r, ["https://a.invalid"], hex(notGzip));
		const options = {
			pluginDir: r.pluginDir,
			instanceHome: r.instance.home,
			dataDir: r.instance.dataDir,
			system: "linux",
			arch: "x64",
		} as const;
		expect(await install({ ...options, fetch: async () => notGzip })).toBe(INSTALL_EXIT.download);
		expect(await install({ ...options, fetch: async () => null })).toBe(INSTALL_EXIT.download);
		expect(await install({ ...options, system: "darwin" })).toBe(INSTALL_EXIT.download);
		expect(existsSync(programPath(r.pluginDir))).toBe(false);
		expect(recordedProgramHash(r.pluginDir)).toBeNull();
	});

	it("takes its directories from argv, refusing missing ones", async () => {
		expect(await installMain([], "/nowhere")).toBe(INSTALL_EXIT.usage);
		expect(await installMain(["/a", "/b"], "/nowhere")).toBe(INSTALL_EXIT.download);
	});

	it("answers null for a host it cannot reach", async () => {
		expect(await fetchBytes("http://127.0.0.1:1/none")).toBeNull();
	});
});

describe("the sandbox-check step", () => {
	it("maps the check's verdict to its exit and takes its directories from argv", async () => {
		for (const verdict of ["ok", "cannot_start", "does_not_confine"] as const) {
			let program = "";
			const code = await sandboxCheckStep({
				pluginDir: "/plugin",
				instanceHome: "/home",
				env: { PATH: "/bin" },
				check: async (options) => {
					program = options.program;
					return verdict;
				},
			});
			expect(code).toBe(SANDBOX_CHECK_EXIT[verdict]);
			expect(program).toBe(programPath("/plugin"));
		}
		expect(await sandboxCheckMain([], "/plugin")).toBe(2);
	});
});

describe("fetching the program's archive", () => {
	it("answers the bytes of a good answer, and null for a refusal or an oversized length", async () => {
		const { createServer } = await import("node:http");
		const { MAX_ARCHIVE_BYTES } = await import("../src/steps/install.ts");
		const server = createServer((req, res) => {
			if (req.url === "/ok") res.end("bytes");
			else if (req.url === "/big") {
				res.writeHead(200, { "content-length": String(MAX_ARCHIVE_BYTES + 1) });
				res.destroy();
			} else {
				res.writeHead(404);
				res.end();
			}
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const { port } = server.address() as { port: number };
		try {
			const base = `http://127.0.0.1:${port}`;
			expect(Buffer.from((await fetchBytes(`${base}/ok`)) ?? []).toString()).toBe("bytes");
			expect(await fetchBytes(`${base}/missing`)).toBeNull();
			expect(await fetchBytes(`${base}/big`)).toBeNull();
		} finally {
			server.close();
		}
	});

	it("stops reading a body with no length the moment it passes the cap", async () => {
		const { readCapped } = await import("../src/steps/install.ts");
		let pulled = 0;
		const endless = new ReadableStream<Uint8Array>({
			pull(controller) {
				pulled += 1;
				controller.enqueue(new Uint8Array(4));
			},
		});
		expect(await readCapped(endless, 10)).toBeNull();
		expect(pulled).toBeLessThan(10);
		const short = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new Uint8Array([1, 2]));
				controller.enqueue(new Uint8Array([3]));
				controller.close();
			},
		});
		expect(Array.from((await readCapped(short, 10)) ?? [])).toEqual([1, 2, 3]);
	});
});

describe("🔴 the uninstall step (#3972 review)", () => {
	const planFile = (r: Rig) => {
		mkdirSync(join(r.instance.home, PLAN_DIR), { recursive: true });
		writeFileSync(
			planAuthFile(r.instance.home),
			JSON.stringify({
				"https://auth.x.ai::u": {
					key: "a",
					auth_mode: "oidc",
					refresh_token: "r",
					oidc_issuer: "https://auth.x.ai",
					oidc_client_id: "c",
				},
			}),
		);
	};

	it("revokes a plan's sign-in at xAI and clears the instance", async () => {
		const r = laidOut();
		planFile(r);
		const calls: string[] = [];
		const said: string[] = [];
		const code = await uninstallMain([r.instance.home, r.instance.dataDir], r.pluginDir, {
			env: {},
			issuerFetch: async (url) => {
				calls.push(url);
				return new Response(null, { status: 200 });
			},
			write: (line) => said.push(line),
		});
		expect(code).toBe(0);
		expect(calls).toEqual(["https://auth.x.ai/oauth2/revoke"]);
		expect(existsSync(join(r.instance.home, PLAN_DIR))).toBe(false);
		expect(said).toEqual([]);
	});

	it("says when the revoke failed, and still clears the plan's file", async () => {
		const r = laidOut();
		planFile(r);
		const said: string[] = [];
		const code = await uninstallMain([r.instance.home, r.instance.dataDir], r.pluginDir, {
			env: {},
			issuerFetch: async () => new Response(null, { status: 503 }),
			write: (line) => said.push(line),
		});
		expect(code).toBe(1);
		expect(said).toEqual([REVOKE_FAILED_LINE]);
		expect(existsSync(planAuthFile(r.instance.home))).toBe(false);
	});

	it("says so when xAI never answers, inside the companion's bound on the step", async () => {
		expect(UNINSTALL_REVOKE_TIMEOUT_MS).toBeLessThan(30_000 / 2);
		const r = laidOut();
		planFile(r);
		const said: string[] = [];
		const code = await uninstallMain([r.instance.home, r.instance.dataDir], r.pluginDir, {
			env: {},
			issuerTimeoutMs: 20,
			issuerFetch: (_url, init) =>
				new Promise((_resolve, reject) => {
					init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
				}),
			write: (line) => said.push(line),
		});
		expect(code).toBe(1);
		expect(said).toEqual([REVOKE_FAILED_LINE]);
	});

	it("refuses an argv without both folders", async () => {
		expect(await uninstallMain([], "/nowhere")).toBe(2);
		expect(await uninstallMain(["/a"], "/nowhere")).toBe(2);
	});
});
