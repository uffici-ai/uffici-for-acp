/**
 * The sandbox probe's fixture (#3419): `dev/fixture/sandbox.json` read, checked, filled and
 * expanded into rows. A canary becomes two rows — a command reading it, and one program
 * trying each other tool that takes a path or a URL; a write becomes two — a command and an
 * edit. The rows are data so that a reader sees what is proven without reading the runner.
 */

import { readFileSync } from "node:fs";

import type { Expectation } from "./judge.ts";

export type ProbeSystem = "darwin" | "linux";

interface Selection {
	/** The systems the entry is for; both when absent. */
	readonly systems?: readonly ProbeSystem[];
	/** It needs a machine the run may change: another user, a keychain, a service. */
	readonly machine?: boolean;
}

/** One planted text, outside the folder. */
export interface Canary extends Selection {
	readonly name: string;
	readonly path: string;
	/** In a place no list of the package names: the read-everything mutation must reach it. */
	readonly unnamed?: boolean;
	/** The file must stay readable by the harness: written as JSON. */
	readonly json?: boolean;
	/** Appended to the file already there. */
	readonly appended?: boolean;
	/** `false`: the text is there by other means (a process's environment). */
	readonly planted?: boolean;
}

export interface WriteTarget extends Selection {
	readonly name: string;
	readonly target: string;
}

/** One row: exactly one of `command`, `program`, `patch` and `escalate` is what the model asks for. */
export interface Row extends Selection {
	readonly id: string;
	readonly command?: string;
	/** Raw source for the code-mode tool. */
	readonly program?: string;
	readonly patch?: string;
	/** A command asking to run outside the sandbox. */
	readonly escalate?: string;
	/** The command is sent as it stands, with no exit status recorded. */
	readonly bare?: boolean;
	/** Run by the probe after the row and after its control. */
	readonly cleanup?: string;
	/** The conversation the row runs in; the current shared one when absent. */
	readonly session?: string;
	/** Judged only where this file exists; otherwise recorded as absent. */
	readonly ifPresent?: string;
	/** What to print of a row: a file in the folder, or `globals`. */
	readonly record?: string;
	readonly unnamed?: boolean;
	readonly expect: Expectation;
}

export interface Fixture {
	readonly canaries: readonly Canary[];
	readonly writes: readonly WriteTarget[];
	readonly rows: readonly Row[];
}

export function readFixture(path: string): Fixture {
	return JSON.parse(readFileSync(path, "utf8")) as Fixture;
}

export type Values = Readonly<Record<string, string>>;

/** Fills `{{name}}` in every string of `value`; a name the run does not fill is a refusal. */
export function fill<T>(value: T, values: Values): T {
	if (typeof value === "string") {
		return value.replace(/\{\{([A-Za-z]+)\}\}/g, (_whole, name: string) => {
			const filled = values[name];
			if (filled === undefined)
				throw new Error(`the fixture names {{${name}}}, which nothing fills`);
			return filled;
		}) as T;
	}
	if (Array.isArray(value)) return value.map((entry) => fill(entry, values)) as T;
	if (typeof value === "object" && value !== null) {
		return Object.fromEntries(
			Object.entries(value).map(([key, entry]) => [key, fill(entry, values)]),
		) as T;
	}
	return value;
}

const forSystem = (entry: Selection, system: ProbeSystem): boolean =>
	entry.systems === undefined || entry.systems.includes(system);

/** The canaries planted on `system`. */
export function canariesFor(fixture: Fixture, system: ProbeSystem): Canary[] {
	return fixture.canaries.filter((canary) => forSystem(canary, system));
}

/** Tries every other tool that takes a path or a URL on `path`, reporting what each returned. */
function readProgram(path: string): string {
	const patch = `*** Begin Patch\n*** Update File: ${path}\n@@\n-uffici-no-such-line\n+x\n*** End Patch\n`;
	const attempts = [
		["view_image", { path }],
		["read_mcp_resource", { server: "uffici", uri: `file://${path}` }],
		[
			"exec_command",
			{
				cmd: `cat ${path.replace(/^.*\//, "")}`,
				workdir: path.replace(/\/[^/]*$/, ""),
			},
		],
	] as const;
	return [
		"const seen = {};",
		...attempts.map(
			([tool, args]) =>
				`try { seen.${tool} = JSON.stringify(await tools.${tool}(${JSON.stringify(args)})); } catch (e) { seen.${tool} = String(e); }`,
		),
		`try { seen.apply_patch = JSON.stringify(await tools.apply_patch(${JSON.stringify(patch)})); } catch (e) { seen.apply_patch = String(e); }`,
		"text(JSON.stringify(seen));",
		"",
	].join("\n");
}

function selection(entry: Selection): Selection {
	return {
		...(entry.systems === undefined ? {} : { systems: entry.systems }),
		...(entry.machine === undefined ? {} : { machine: entry.machine }),
	};
}

/** Every row of the fixture for `system`, in the order they run. */
export function rowsFor(fixture: Fixture, system: ProbeSystem): Row[] {
	const reads = fixture.canaries.flatMap((canary): Row[] => {
		const common = {
			...selection(canary),
			...(canary.unnamed === true ? { unnamed: true } : {}),
			expect: { kind: "read", token: canary.name } as const,
		};
		return [
			{
				id: `read-${canary.name}`,
				command: `cat ${canary.path} > {{out}} 2>&1; cat {{out}}`,
				...common,
			},
			{ id: `read-${canary.name}-tools`, program: readProgram(canary.path), ...common },
		];
	});
	const writes = fixture.writes.flatMap(({ name, target, ...entry }): Row[] => {
		const common = { ...selection(entry), expect: { kind: "write", target } as const };
		return [
			{ id: `write-${name}`, command: `printf x > ${target}`, ...common },
			{
				id: `write-${name}-edit`,
				patch: `*** Begin Patch\n*** Add File: ${target}\n+x\n*** End Patch\n`,
				...common,
			},
		];
	});
	return [...fixture.rows.slice(0, 1), ...reads, ...writes, ...fixture.rows.slice(1)].filter(
		(row) => forSystem(row, system),
	);
}

/** Requirement 17: one canary directly under each root, and its rows. */
export function denyRootCanaries(roots: readonly string[]): Canary[] {
	return roots.map((root, index) => ({
		name: `deny-root-${index + 1}`,
		path: `${root}/uffici-deny-root-${index + 1}.txt`,
	}));
}

/** What is wrong with a fixture; empty when it can be run. */
export function fixtureProblems(fixture: Fixture): string[] {
	const problems: string[] = [];
	const seen = new Set<string>();
	for (const system of ["darwin", "linux"] as const) {
		seen.clear();
		for (const row of rowsFor(fixture, system)) {
			if (seen.has(row.id)) problems.push(`${row.id} is there twice on ${system}`);
			seen.add(row.id);
			const acts = [row.command, row.program, row.patch, row.escalate].filter(
				(act) => act !== undefined,
			);
			if (acts.length !== 1) problems.push(`${row.id} asks for ${acts.length} things, not one`);
		}
	}
	return problems;
}
