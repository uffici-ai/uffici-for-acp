/**
 * #3261 requirement 19: the names Codex writes itself are never opened, hashed, moved or
 * removed by the package — proven by a spy over every file call that reads, writes, moves
 * or removes, while a home holding one of each name is checked and started.
 */

import * as fs from "node:fs";
import { join, sep } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { CONFIGURATION_NAMES, HOME_OWN_NAMES } from "../src/drift.ts";
import { detectDrift, homePaths, layoutHome, start } from "../src/home.ts";
import { makeRig, type Rig, rigOptions } from "./support/plugin-dir.ts";

/** Every path a file call that touches content or names was handed, in order. */
const touched: string[] = [];

vi.mock("node:fs", async (original) => {
	const real = await original<typeof import("node:fs")>();
	const watched = [
		"readFileSync",
		"createReadStream",
		"openSync",
		"copyFileSync",
		"renameSync",
		"rmSync",
		"unlinkSync",
		"writeFileSync",
		"chmodSync",
		"readdirSync",
	] as const;
	const wrapped: Record<string, unknown> = { ...real };
	for (const name of watched) {
		const fn = real[name] as (...args: unknown[]) => unknown;
		wrapped[name] = (...args: unknown[]) => {
			for (const arg of args.slice(0, 2)) if (typeof arg === "string") touched.push(arg);
			return fn(...args);
		};
	}
	return { ...wrapped, default: wrapped };
});

const rigs: Rig[] = [];
afterEach(() => {
	for (const made of rigs.splice(0)) fs.rmSync(made.root, { recursive: true, force: true });
	touched.length = 0;
});

const ENV = { PATH: "/usr/bin:/bin" };

/** Plants one entry per name: a folder for a name Codex keeps as one, a file otherwise. */
function plant(codexHome: string, names: readonly string[]): void {
	for (const name of names) {
		if (
			["archived_sessions", "cache", "log", "sessions", "shell_snapshots", "tmp"].includes(name)
		) {
			fs.mkdirSync(join(codexHome, name), { recursive: true });
			fs.writeFileSync(join(codexHome, name, "inside"), `own ${name}`);
		} else {
			fs.writeFileSync(join(codexHome, name), `own ${name}`);
		}
	}
}

describe("the Codex-own files (#3261 requirement 19)", () => {
	it("are never opened or moved, while every configuration name is removed and reported", async () => {
		const made = await makeRig();
		rigs.push(made);
		const options = rigOptions(made);
		layoutHome(made.instance, options);
		const { codexHome } = homePaths(made.instance);
		plant(codexHome, HOME_OWN_NAMES);
		const configuration = Object.keys(CONFIGURATION_NAMES);
		expect(configuration.length).toBeGreaterThan(5);
		for (const name of configuration) fs.writeFileSync(join(codexHome, name), "planted");
		touched.length = 0;

		const found = await detectDrift(made.instance, options);
		await start(made.instance, ENV, {}, options);

		expect(found).toEqual(expect.arrayContaining([...new Set(Object.values(CONFIGURATION_NAMES))]));
		for (const name of configuration) expect(fs.existsSync(join(codexHome, name))).toBe(false);
		const own = HOME_OWN_NAMES.map((name) => join(codexHome, name));
		expect(own.length).toBeGreaterThan(20);
		expect(touched.length).toBeGreaterThan(0);
		const offenders = touched.filter((path) =>
			own.some((entry) => path === entry || path.startsWith(`${entry}${sep}`)),
		);
		expect(offenders).toEqual([]);
		for (const name of HOME_OWN_NAMES) {
			const path = join(codexHome, name);
			const content = fs.statSync(path).isDirectory() ? join(path, "inside") : path;
			expect(fs.readFileSync(content, "utf8")).toBe(`own ${name}`);
		}
	});

	it("refuses the start on a name in neither list, and still opens no Codex-own file", async () => {
		const made = await makeRig();
		rigs.push(made);
		const options = rigOptions(made);
		layoutHome(made.instance, options);
		const { codexHome } = homePaths(made.instance);
		plant(codexHome, HOME_OWN_NAMES);
		fs.mkdirSync(join(codexHome, "unheard-of"));
		fs.writeFileSync(join(codexHome, "unheard-of", "x"), "x");
		touched.length = 0;
		await expect(start(made.instance, ENV, {}, options)).rejects.toMatchObject({
			name: "InstanceNotReady",
			detail: "unknown_file",
		});
		const own = HOME_OWN_NAMES.map((name) => join(codexHome, name));
		expect(
			touched.filter((path) =>
				own.some((entry) => path === entry || path.startsWith(`${entry}${sep}`)),
			),
		).toEqual([]);
	});
});
