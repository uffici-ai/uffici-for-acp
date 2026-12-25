import { describe, expect, it } from "vitest";

import { PREFLIGHT_EXIT, preflight } from "../src/steps/preflight.ts";
import { parseOsRelease, SUPPORTED_SYSTEMS, supportedSystem } from "../src/systems.ts";

const os = (id: string, version: string) => `NAME="x"\nID=${id}\nVERSION_ID="${version}"\n`;
const KERNEL = "6.8.0-45-generic";

describe("the supported systems (#3419 requirement 13)", () => {
	it("are macOS on Apple silicon, and Ubuntu 24.04 or Debian 13 on amd64, and nothing else", () => {
		expect(SUPPORTED_SYSTEMS).toEqual([
			{ platform: "darwin", arch: "arm64", verified: "hosted" },
			{
				platform: "linux",
				arch: "x64",
				osRelease: { ID: "ubuntu", VERSION_ID: "24.04" },
				verified: "hosted",
			},
			{
				platform: "linux",
				arch: "x64",
				osRelease: { ID: "debian", VERSION_ID: "13" },
				verified: "by_hand",
			},
		]);
	});

	it("accepts the three systems", () => {
		expect(
			supportedSystem({
				platform: "linux",
				arch: "x64",
				osReleaseText: os("debian", "13"),
				kernelRelease: KERNEL,
			}),
		).toBe(true);
		expect(supportedSystem({ platform: "darwin", arch: "arm64" })).toBe(true);
		expect(
			supportedSystem({
				platform: "linux",
				arch: "x64",
				osReleaseText: os("ubuntu", "24.04"),
				kernelRelease: KERNEL,
			}),
		).toBe(true);
	});

	it.each([
		["linux/arm64", { platform: "linux", arch: "arm64", osReleaseText: os("ubuntu", "24.04") }],
		["macOS on Intel, or an x64 Node.js under Rosetta", { platform: "darwin", arch: "x64" }],
		["Debian 12", { platform: "linux", arch: "x64", osReleaseText: os("debian", "12") }],
		["Ubuntu 22.04", { platform: "linux", arch: "x64", osReleaseText: os("ubuntu", "22.04") }],
		[
			"Ubuntu 24.04 under WSL",
			{
				platform: "linux",
				arch: "x64",
				osReleaseText: os("ubuntu", "24.04"),
				kernelRelease: "5.15.167.4-microsoft-standard-WSL2",
			},
		],
		["an os-release naming nothing", { platform: "linux", arch: "x64", osReleaseText: "" }],
		["Linux with no /etc/os-release", { platform: "linux", arch: "x64", osReleaseText: null }],
		["Windows", { platform: "win32", arch: "x64" }],
	] as const)("refuses %s", (_name, facts) => {
		expect(supportedSystem({ kernelRelease: KERNEL, ...facts })).toBe(false);
	});

	it("reads os-release's quoted and unquoted values, and skips what is not a field", () => {
		expect(parseOsRelease("ID=ubuntu\nVERSION_ID='24.04'\n# a comment\nnot a field\n")).toEqual({
			ID: "ubuntu",
			VERSION_ID: "24.04",
		});
	});

	it("preflight takes the platform from one source, whatever the facts carry", () => {
		const facts = { arch: "arm64", platform: "darwin" } as const;
		expect(preflight({ system: "linux", systemFacts: facts, policyRoot: "/nonexistent" })).toBe(
			PREFLIGHT_EXIT.unsupportedSystem,
		);
	});

	it("preflight exits 23 on an unsupported system before anything else is looked at", () => {
		let ranBwrap = false;
		const code = preflight({
			system: "linux",
			systemFacts: { arch: "arm64", osReleaseText: os("ubuntu", "24.04"), kernelRelease: KERNEL },
			env: { PATH: "" },
			policyRoot: "/nonexistent",
			runBwrap: () => {
				ranBwrap = true;
				return 0;
			},
		});
		expect(code).toBe(PREFLIGHT_EXIT.unsupportedSystem);
		expect(code).toBe(23);
		expect(ranBwrap).toBe(false);
	});
});
