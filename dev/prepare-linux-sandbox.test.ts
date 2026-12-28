/**
 * The Linux sandbox preparation script, run against a fake root: stand-in `id`,
 * `apt-get`, `apparmor_parser` and `bwrap`, and the kernel's switches as plain files.
 * Nothing here touches the machine the tests run on.
 */

import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = join(import.meta.dirname, "prepare-linux-sandbox.sh");

let root = "";
afterEach(() => {
	if (root !== "") rmSync(root, { recursive: true, force: true });
	root = "";
});

function file(path: string, text: string, mode = 0o644): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
	chmodSync(path, mode);
}

interface Machine {
	/** `kernel.apparmor_restrict_unprivileged_userns`; `undefined` is a kernel without it. */
	readonly restrict?: "0" | "1";
	/** Whether `apparmor_parser` is installed. */
	readonly apparmor: boolean;
}

/** A fake root and a PATH of stand-ins; `calls` logs what each stand-in was asked. */
function machine({ restrict, apparmor }: Machine) {
	root = mkdtempSync(join(tmpdir(), "sandbox-root-"));
	const bin = join(root, "stand-ins");
	const calls = join(root, "calls.log");
	file(join(bin, "id"), "#!/bin/sh\necho 0\n", 0o755);
	// apt-get installs the package it is asked for: bubblewrap as a bwrap that starts whatever
	// it is asked, socat as a socat.
	file(
		join(bin, "apt-get"),
		`#!/bin/sh\necho "apt-get $*" >>"${calls}"\nmkdir -p "${root}/usr/bin"\nfor last; do :; done\nexe=$last; [ "$last" = bubblewrap ] && exe=bwrap\nprintf '#!/bin/sh\\nexit 0\\n' >"${root}/usr/bin/$exe"\nchmod 755 "${root}/usr/bin/$exe"\n`,
		0o755,
	);
	if (apparmor) {
		file(
			join(bin, "apparmor_parser"),
			`#!/bin/sh\necho "apparmor_parser $*" >>"${calls}"\n`,
			0o755,
		);
	}
	if (restrict !== undefined) {
		file(join(root, "proc/sys/kernel/apparmor_restrict_unprivileged_userns"), `${restrict}\n`);
	}
	mkdirSync(join(root, "etc/apparmor.d"), { recursive: true });
	const run = (...args: string[]) =>
		spawnSync("/bin/sh", [SCRIPT, ...args], {
			encoding: "utf8",
			// The stand-ins first; the system's own for cat, grep, head, printf and mkdir.
			env: { PATH: `${bin}:/usr/bin:/bin`, SANDBOX_TEST_ROOT: root },
		});
	const log = () =>
		existsSync(calls) ? spawnSync("cat", [calls], { encoding: "utf8" }).stdout : "";
	return { run, log };
}

describe("prepare-linux-sandbox.sh", () => {
	it("on Debian 13 (no AppArmor restriction, no apparmor_parser) installs bubblewrap, loads no profile and exits 0 with can start", () => {
		const m = machine({ restrict: "0", apparmor: false });
		const result = m.run();
		expect(result.stderr).toBe("");
		expect(result.stdout.trim()).toBe("can start");
		expect(result.status).toBe(0);
		expect(m.log()).toContain("apt-get install -y -qq bubblewrap");
		// socat, which the Claude Agent's sandbox relays its traffic through.
		expect(m.log()).toContain("apt-get install -y -qq socat");
		expect(m.log()).not.toContain("apparmor_parser");
		expect(existsSync(join(root, "etc/apparmor.d/bwrap"))).toBe(false);
	});

	it("on a kernel with no such switch at all loads no profile either", () => {
		const m = machine({ apparmor: false });
		const result = m.run();
		expect(result.status).toBe(0);
		expect(result.stdout.trim()).toBe("can start");
	});

	it("on Ubuntu 24.04 (the restriction in force) writes and loads the bwrap profile, and a second run changes nothing", () => {
		const m = machine({ restrict: "1", apparmor: true });
		const first = m.run();
		expect(first.status).toBe(0);
		expect(first.stdout.trim()).toBe("can start");
		expect(m.log()).toContain(`apparmor_parser -r ${root}/etc/apparmor.d/bwrap`);
		expect(existsSync(join(root, "etc/apparmor.d/bwrap"))).toBe(true);
		// Loaded now: the kernel lists it.
		file(join(root, "sys/kernel/security/apparmor/profiles"), "bwrap (unconfined)\n");
		const before = m.log();
		const second = m.run();
		expect(second.status).toBe(0);
		expect(m.log()).toBe(before);
	});

	it("refuses, naming the missing tool, where the restriction is in force and apparmor_parser is absent", () => {
		const m = machine({ restrict: "1", apparmor: false });
		const result = m.run();
		expect(result.status).toBe(3);
		expect(result.stderr).toMatch(
			/^cannot start: AppArmor restricts user namespaces here, and apparmor_parser is not installed/,
		);
	});

	it("--check changes nothing and names a missing bubblewrap", () => {
		const m = machine({ restrict: "0", apparmor: false });
		const result = m.run("--check");
		expect(result.status).toBe(3);
		expect(result.stdout).toMatch(/^cannot start: bubblewrap is not installed/);
		expect(m.log()).toBe("");
	});
});
