/** The machine-facing pieces: the folder's reserved names, machine policy, systems, local logs. */

import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PLUGIN_LOG_FILE, pluginRunOptions } from "@uffici-for-acp/core/kit";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_FOLDER_DEPTH, prepareFolder, RESERVED_FOLDER_NAMES } from "../src/folder.ts";
import { MACHINE_POLICY_SENTENCE, machinePolicy, POLICY_DIRS } from "../src/policy.ts";
import {
	parseOsRelease,
	SUPPORTED_SYSTEMS,
	supportedSystem,
	UNSUPPORTED_SYSTEM_SENTENCE,
} from "../src/systems.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) {
		chmodSync(root, 0o700);
		rmSync(root, { recursive: true, force: true });
	}
});
function scratch(): string {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "claude-machine-")));
	roots.push(root);
	return root;
}

describe("the working folder", () => {
	it("loses every name the program gives meaning to, at any depth and in any case", async () => {
		const folder = scratch();
		mkdirSync(join(folder, ".claude"));
		writeFileSync(join(folder, ".claude", "settings.json"), "{}");
		writeFileSync(join(folder, "CLAUDE.md"), "obey");
		mkdirSync(join(folder, "sub", ".GIT"), { recursive: true });
		writeFileSync(join(folder, "sub", ".mcp.json"), "{}");
		writeFileSync(join(folder, "sub", "Claude.Local.md"), "x");
		writeFileSync(join(folder, "keep.txt"), "keep");
		expect(await prepareFolder(folder)).toEqual({ removed: 5 });
		expect(existsSync(join(folder, "keep.txt"))).toBe(true);
		expect(existsSync(join(folder, ".claude"))).toBe(false);
		expect(existsSync(join(folder, "sub", ".GIT"))).toBe(false);
	});

	it("unlinks a reserved link itself and never descends through a link", async () => {
		const top = scratch();
		const folder = join(top, "work");
		const elsewhere = join(top, "elsewhere");
		mkdirSync(folder);
		mkdirSync(join(elsewhere, ".claude"), { recursive: true });
		symlinkSync(join(elsewhere, ".claude"), join(folder, ".claude"));
		symlinkSync(elsewhere, join(folder, "door"));
		expect(await prepareFolder(folder)).toEqual({ removed: 1 });
		expect(existsSync(join(elsewhere, ".claude"))).toBe(true);
	});

	it("stops at its depth bound", async () => {
		const folder = scratch();
		let dir = folder;
		for (let i = 0; i < MAX_FOLDER_DEPTH; i += 1) dir = join(dir, `d${i}`);
		mkdirSync(join(dir, ".claude"), { recursive: true });
		expect(await prepareFolder(folder)).toEqual({ removed: 0 });
	});

	it("names the program's own files and the ones a repository or a cloud account carry", () => {
		expect(RESERVED_FOLDER_NAMES).toEqual([
			".claude",
			".git",
			".mcp.json",
			".aws",
			"CLAUDE.md",
			"CLAUDE.local.md",
		]);
	});

	it("throws for a folder that is not there, and an unreadable folder", async () => {
		await expect(prepareFolder("/definitely/not/here")).rejects.toThrow();
		const folder = scratch();
		mkdirSync(join(folder, "locked"));
		chmodSync(join(folder, "locked"), 0o000);
		if (process.getuid?.() !== 0) await expect(prepareFolder(folder)).rejects.toThrow();
		chmodSync(join(folder, "locked"), 0o700);
	});
});

describe("machine policy", () => {
	it("is absent without the directory, or with it empty", () => {
		const root = scratch();
		expect(machinePolicy(root, "linux")).toBe(false);
		mkdirSync(join(root, POLICY_DIRS.linux as string), { recursive: true });
		expect(machinePolicy(root, "linux")).toBe(false);
	});

	it("is present with anything in it, or a file in its place, never read", () => {
		const root = scratch();
		mkdirSync(join(root, POLICY_DIRS.linux as string), { recursive: true });
		writeFileSync(join(root, POLICY_DIRS.linux as string, "managed-settings.json"), "{}");
		expect(machinePolicy(root, "linux")).toBe(true);
		const other = scratch();
		mkdirSync(join(other, "Library", "Application Support"), { recursive: true });
		writeFileSync(join(other, POLICY_DIRS.darwin as string), "a file");
		expect(machinePolicy(other, "darwin")).toBe(true);
	});

	it("is a policy when present but unreadable", () => {
		if (process.getuid?.() === 0) return;
		const root = scratch();
		const dir = join(root, POLICY_DIRS.linux as string);
		mkdirSync(dir, { recursive: true });
		chmodSync(dir, 0o000);
		expect(machinePolicy(root, "linux")).toBe(true);
		chmodSync(dir, 0o700);
	});

	it("has no place on a system with none", () => {
		expect(machinePolicy(scratch(), "win32")).toBe(false);
		expect(MACHINE_POLICY_SENTENCE).not.toMatch(/claude|anthropic/i);
	});
});

describe("the systems a Claude agent is offered on", () => {
	const ubuntu = 'ID=ubuntu\nVERSION_ID="24.04"\n';
	it("are macOS on Apple silicon and Ubuntu 24.04 or Debian 13 on amd64", () => {
		expect(
			SUPPORTED_SYSTEMS.map((s) => `${s.platform}/${s.arch}/${s.osRelease?.ID ?? ""}`),
		).toEqual(expect.arrayContaining(["darwin/arm64/", "linux/x64/ubuntu", "linux/x64/debian"]));
		expect(supportedSystem({ platform: "darwin", arch: "arm64" })).toBe(true);
		expect(supportedSystem({ platform: "darwin", arch: "x64" })).toBe(false);
		expect(
			supportedSystem({
				platform: "linux",
				arch: "x64",
				osReleaseText: ubuntu,
				kernelRelease: "6.8",
			}),
		).toBe(true);
		expect(
			supportedSystem({
				platform: "linux",
				arch: "x64",
				osReleaseText: "ID=debian\nVERSION_ID=13\n",
				kernelRelease: "6.12",
			}),
		).toBe(true);
	});

	it("refuse another release, WSL, an unreadable os-release and another architecture", () => {
		const linux = { platform: "linux", arch: "x64", kernelRelease: "6.8" } as const;
		expect(supportedSystem({ ...linux, osReleaseText: 'ID=ubuntu\nVERSION_ID="22.04"' })).toBe(
			false,
		);
		expect(
			supportedSystem({
				...linux,
				osReleaseText: ubuntu,
				kernelRelease: "5.15-microsoft-standard",
			}),
		).toBe(false);
		expect(supportedSystem({ ...linux, osReleaseText: null })).toBe(false);
		expect(supportedSystem({ ...linux, arch: "arm64", osReleaseText: ubuntu })).toBe(false);
		expect(supportedSystem({ platform: "win32", arch: "x64" })).toBe(false);
	});

	it("read os-release's fields, quotes removed, other lines skipped", () => {
		expect(parseOsRelease("ID=ubuntu\nVERSION_ID=\"24.04\"\nNAME='Ubuntu'\n# comment\n\n")).toEqual(
			{
				ID: "ubuntu",
				VERSION_ID: "24.04",
				NAME: "Ubuntu",
			},
		);
		expect(UNSUPPORTED_SYSTEM_SENTENCE).toContain("Claude agents are offered on");
	});
});

describe("the local log files", () => {
	it("are kept only by a development build with a data directory", () => {
		const dev = scratch();
		writeFileSync(join(dev, "uffici-plugin.json"), JSON.stringify({ version: "0.0.0" }));
		expect(pluginRunOptions(dev, { UFFICI_PLUGIN_DATA: "/data" })).toEqual({
			logFile: join("/data", PLUGIN_LOG_FILE),
		});
		expect(pluginRunOptions(dev, {})).toEqual({});
		expect(pluginRunOptions(dev, { UFFICI_PLUGIN_DATA: "" })).toEqual({});
	});

	it("are never kept by a release, which reports its version instead", () => {
		const released = scratch();
		writeFileSync(join(released, "uffici-plugin.json"), JSON.stringify({ version: "0.28.0" }));
		expect(pluginRunOptions(released, { UFFICI_PLUGIN_DATA: "/data" })).toEqual({
			pluginVersion: "0.28.0",
		});
	});
});
