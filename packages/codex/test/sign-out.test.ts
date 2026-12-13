/**
 * The instance cleared when its agent moved organization (#3427 requirement 14):
 * Codex's own sign-out run on the instance's Codex home alone, then the session store
 * and the sign-in files removed by name — never opened — and `config.toml` kept; then
 * "not signed in" until a sign-in file appears again.
 */

import * as fs from "node:fs";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { homePaths } from "../src/home.ts";
import { createCodexPackage } from "../src/index.ts";
import { SESSION_STORE_NAMES } from "../src/session-store.ts";
import {
	clearInstance,
	runCodexLogout,
	SIGN_IN_FILE,
	SIGN_IN_NAMES,
	SIGNED_OUT_FILE,
	type SignOutRunner,
	signInState,
} from "../src/sign-out.ts";

const made: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function instance() {
	const home = mkdtempSync(join(tmpdir(), "uffici-sign-out-"));
	made.push(home);
	const at = { home, dataDir: join(home, "data"), machine: {} };
	const paths = homePaths(at);
	mkdirSync(paths.codexHome, { recursive: true });
	mkdirSync(paths.osHome, { recursive: true });
	for (const name of SIGN_IN_NAMES) writeFileSync(join(paths.codexHome, name), "stand-in");
	for (const name of SESSION_STORE_NAMES) writeFileSync(join(paths.codexHome, name), "stand-in");
	writeFileSync(join(paths.codexHome, "state_5.sqlite-wal"), "stand-in");
	writeFileSync(paths.configFile, "model = 'a'\n");
	return { at, paths };
}

describe("clearing the instance", () => {
	it("runs Codex's own sign-out on the instance's homes, then removes the store and the sign-in by name", async () => {
		const { at, paths } = instance();
		const calls: [string, string, string][] = [];
		const runner: SignOutRunner = async (program, codexHome, osHome) => {
			calls.push([program, codexHome, osHome]);
			return "signed_out";
		};
		// Unreadable: a read of the sign-in would throw; its removal by name does not.
		chmodSync(join(paths.codexHome, SIGN_IN_FILE), 0o000);
		expect(await clearInstance(at, "/plugin/codex", runner)).toBe("signed_out");
		expect(calls).toEqual([["/plugin/codex", paths.codexHome, paths.osHome]]);
		for (const name of [...SIGN_IN_NAMES, ...SESSION_STORE_NAMES, "state_5.sqlite-wal"]) {
			expect(existsSync(join(paths.codexHome, name)), name).toBe(false);
		}
		expect(existsSync(paths.configFile)).toBe(true);
		expect(await signInState(at)).toBe("not_signed_in");
	});

	it("still removes the sign-in by name when Codex's own sign-out could not run", async () => {
		const { at, paths } = instance();
		expect(await clearInstance(at, "/nowhere/codex", async () => "not_run")).toBe("not_run");
		expect(existsSync(join(paths.codexHome, SIGN_IN_FILE))).toBe(false);
		expect(existsSync(paths.configFile)).toBe(true);
	});

	it("runs no sign-out for an instance with no Codex home", async () => {
		const home = mkdtempSync(join(tmpdir(), "uffici-sign-out-"));
		made.push(home);
		const runner = vi.fn<SignOutRunner>(async () => "signed_out");
		expect(await clearInstance({ home, dataDir: join(home, "data") }, "/p", runner)).toBe(
			"not_run",
		);
		expect(runner).not.toHaveBeenCalled();
	});
});

describe("the sign-in state", () => {
	it("is unknown for an instance it never signed out, and again once a sign-in file appears", async () => {
		const { at, paths } = instance();
		expect(await signInState(at)).toBe("unknown");
		await clearInstance(at, "/p", async () => "signed_out");
		expect(await signInState(at)).toBe("not_signed_in");
		writeFileSync(join(paths.codexHome, SIGN_IN_FILE), "stand-in");
		expect(await signInState(at)).toBe("unknown");
		expect(existsSync(join(at.dataDir, SIGNED_OUT_FILE))).toBe(false);
	});
});

describe("Codex's own sign-out", () => {
	/** A stand-in program: records its arguments and its environment, exits with `code`. */
	function program(code: number): { path: string; record: string } {
		const dir = mkdtempSync(join(tmpdir(), "uffici-codex-bin-"));
		made.push(dir);
		const record = join(dir, "record");
		const path = join(dir, "codex");
		writeFileSync(
			path,
			`#!/bin/sh\nprintf '%s|%s|%s|%s' "$1" "$CODEX_HOME" "$HOME" "$OPENAI_API_KEY" > '${record}'\nexit ${code}\n`,
		);
		chmodSync(path, 0o755);
		return { path, record };
	}

	it("runs `logout` with the instance's homes alone", async () => {
		const { path, record } = program(0);
		vi.stubEnv("OPENAI_API_KEY", "not-passed");
		expect(await runCodexLogout(path, "/i/codex-home", "/tmp")).toBe("signed_out");
		expect(fs.readFileSync(record, "utf8")).toBe("logout|/i/codex-home|/tmp|");
		vi.unstubAllEnvs();
	});

	it("answers not_run for a failing, a missing or an unstartable program", async () => {
		expect(await runCodexLogout(program(1).path, "/c", "/tmp")).toBe("not_run");
		expect(await runCodexLogout("/nowhere/codex", "/c", "/tmp")).toBe("not_run");
		const dir = mkdtempSync(join(tmpdir(), "uffici-codex-bin-"));
		made.push(dir);
		const unrunnable = join(dir, "codex");
		writeFileSync(unrunnable, "not a program");
		expect(await runCodexLogout(unrunnable, "/c", "/tmp")).toBe("not_run");
	});
});

describe("the package's clearInstance", () => {
	it("signs out through the package and keeps the configuration", async () => {
		const { at, paths } = instance();
		const runner = vi.fn<SignOutRunner>(async () => "signed_out");
		const pkg = createCodexPackage({
			pluginDir: "/plugin",
			system: "linux",
			arch: "arm64",
			signOut: runner,
		});
		await pkg.clearInstance(at);
		expect(runner).toHaveBeenCalledTimes(1);
		expect(existsSync(join(paths.codexHome, SIGN_IN_FILE))).toBe(false);
		expect(existsSync(paths.configFile)).toBe(true);
		expect(await pkg.signInState(at)).toBe("not_signed_in");
	});

	it("removes by name when the machine has no program", async () => {
		const { at, paths } = instance();
		const runner = vi.fn<SignOutRunner>(async () => "not_run");
		const pkg = createCodexPackage({
			pluginDir: "/plugin",
			system: "plan9" as never,
			arch: "mips",
			signOut: runner,
		});
		await pkg.clearInstance(at);
		expect(runner).toHaveBeenCalledWith("", paths.codexHome, paths.osHome);
		expect(existsSync(join(paths.codexHome, SIGN_IN_FILE))).toBe(false);
	});
});
