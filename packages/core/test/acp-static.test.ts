/**
 * The ACP client's static guards (#3258): who sends what, who stops and starts the
 * adapter, who removes a session, and that every ACP call is on the stable list.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

import { describe, expect, it } from "vitest";

import { STABLE_METHODS } from "../src/acp/stable.ts";

const SRC = join(import.meta.dirname, "../src");

function sources(dir = SRC): { path: string; text: string }[] {
	const found: { path: string; text: string }[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) {
			if (entry.name === "v1") continue;
			found.push(...sources(path));
		} else if (entry.name.endsWith(".ts")) {
			found.push({ path: relative(SRC, path), text: readFileSync(path, "utf8") });
		}
	}
	return found;
}

const MEMBER =
	/^\t(?:(?:private|public|protected|async|static|readonly|get|set)\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\(/;
const TOP = /^(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/;

/** The function or class member a character offset sits in. */
export function enclosing(text: string, offset: number): string {
	const lines = text.slice(0, offset).split("\n");
	for (let index = lines.length - 1; index >= 0; index -= 1) {
		const line = lines[index] as string;
		const member = MEMBER.exec(line) ?? TOP.exec(line);
		if (member !== null) return member[1] as string;
	}
	return "(top level)";
}

interface Site {
	readonly path: string;
	readonly offset: number;
	readonly fn: string;
	readonly text: string;
}

function sites(pattern: RegExp): Site[] {
	const found: Site[] = [];
	for (const file of sources()) {
		for (const match of file.text.matchAll(new RegExp(pattern.source, "g"))) {
			found.push({
				path: file.path,
				offset: match.index,
				fn: enclosing(file.text, match.index),
				text: file.text,
			});
		}
	}
	return found;
}

/** The body of the class member `name` in `path`. */
function body(path: string, name: string): string {
	const file = sources().find((candidate) => candidate.path === path);
	if (file === undefined) throw new Error(`no ${path}`);
	const lines = file.text.split("\n");
	const start = lines.findIndex(
		(line) => MEMBER.exec(line)?.[1] === name || TOP.exec(line)?.[1] === name,
	);
	if (start < 0) throw new Error(`no ${name} in ${path}`);
	const end = lines.findIndex((line, index) => index > start && /^\t}$/.test(line));
	return lines.slice(start, end + 1).join("\n");
}

const ACP_CALL = /\.(?:request|notify)\(\s*"([^"]+)"/;

describe("the ACP calls", () => {
	const calls = sites(ACP_CALL);

	it("are read, at least as many as the core makes", () => {
		expect(calls.length).toBeGreaterThanOrEqual(8);
	});

	it("are all on the 2.12.0 line's stable list, with stable fields, unless a probe row is named", () => {
		for (const site of calls) {
			const method = ACP_CALL.exec(site.text.slice(site.offset))?.[1] as string;
			const before = site.text.slice(Math.max(0, site.offset - 300), site.offset);
			if (/probe-row: [a-z-]+/.test(before)) continue;
			expect(Object.keys(STABLE_METHODS), `${site.path}: ${method}`).toContain(method);
			const close = site.text.indexOf(");", site.offset);
			const args = site.text.slice(site.offset, close);
			const keys = [...args.matchAll(/(?:[{,]\s*)([A-Za-z_]\w*)(?=\s*[:,}])/g)].map(
				(match) => match[1] as string,
			);
			const top = keys.filter(
				(key) =>
					!["type", "text", "mode", "content", "name", "version", "form", "elicitation"].includes(
						key,
					),
			);
			for (const key of top) expect(STABLE_METHODS[method], `${method}.${key}`).toContain(key);
		}
	});

	it("send session/prompt from one place, behind prepareFolder and confirmMode", () => {
		const prompts = calls.filter((site) =>
			site.text.slice(site.offset).startsWith('.request("session/prompt"'),
		);
		expect(prompts.map((site) => site.fn)).toEqual(["prompt"]);
		const text = body("acp/client.ts", "prompt");
		const at = text.indexOf('"session/prompt"');
		expect(text.indexOf("this.prepare(")).toBeGreaterThan(0);
		expect(text.indexOf("this.prepare(")).toBeLessThan(at);
		expect(text.indexOf("this.confirm(")).toBeGreaterThan(text.indexOf("this.prepare("));
		expect(text.indexOf("this.confirm(")).toBeLessThan(at);
		expect(sites(/[^.\w]prompt\(/).length + sites(/\.prompt\(/).length).toBeGreaterThan(0);
	});

	it("open sessions from one place, behind prepareFolder", () => {
		for (const method of ["session/new", "session/load", "session/resume"]) {
			const found = calls.filter((site) =>
				site.text.slice(site.offset).startsWith(`.request("${method}"`),
			);
			expect(
				found.map((site) => site.fn),
				method,
			).toEqual(method === "session/new" ? ["openGuarded", "probeCatalog"] : ["openGuarded"]);
		}
		// #3605: the catalog probe is the one other `session/new` — behind the package's folder
		// check, in its own folder, with no tool server, no prompt and never a conversation.
		const probe = body("acp/client.ts", "probeCatalog");
		expect(probe.indexOf("this.pkg.prepareFolder(")).toBeGreaterThan(0);
		expect(probe.indexOf("this.pkg.prepareFolder(")).toBeLessThan(probe.indexOf('"session/new"'));
		for (const absent of ["session/prompt", "attachTools", "this.open.set", "this.store."]) {
			expect(probe, absent).not.toContain(absent);
		}
		const text = body("acp/client.ts", "openGuarded");
		const prepare = text.indexOf("this.prepare(");
		expect(prepare).toBeGreaterThan(0);
		for (const method of ["session/new", "session/load", "session/resume"]) {
			expect(text.indexOf(`"${method}"`)).toBeGreaterThan(prepare);
		}
		expect(text.indexOf("this.confirm(")).toBeGreaterThan(text.indexOf('"session/load"'));
		expect(
			sites(/this\.openGuarded\(/)
				.map((site) => site.fn)
				.sort(),
		).toEqual(["createNew", "openInTurn"]);
		// One caller each: every open passes `openSession`, then waits its turn (#3767).
		expect(sites(/this\.openInTurn\(/).map((site) => site.fn)).toEqual(["openSession"]);
	});

	it("send session/cancel from endTurn alone", () => {
		const cancels = calls.filter((site) =>
			site.text.slice(site.offset).startsWith('.notify("session/cancel"'),
		);
		expect(cancels.map((site) => site.fn)).toEqual(["endTurn"]);
		expect(
			sites(/"session\/cancel"/)
				.filter((site) => site.path !== "acp/stable.ts" && site.fn !== "(top level)")
				.map((site) => site.fn),
		).toEqual(["endTurn"]);
	});

	it("send initialize with no _meta", () => {
		const text = body("acp/client.ts", "spawn");
		const start = text.indexOf('"initialize"');
		expect(start).toBeGreaterThan(0);
		expect(text.slice(start, text.indexOf("});", start))).not.toContain("_meta");
	});
});

describe("the permission answer", () => {
	it("has one sender", () => {
		const senders = sites(/outcome: \{ outcome: "(?:selected|cancelled)"/);
		expect(senders.length).toBeGreaterThanOrEqual(2);
		expect([...new Set(senders.map((site) => site.fn))]).toEqual(["answerPermission"]);
	});

	it("is decided through answerHarnessRequest alone, the one caller of the package's path and of the policy", () => {
		for (const member of [/\.answerUnexpectedRequest\(/, /\.approvals\(\)/, /\.ask\(/]) {
			const found = sites(member);
			expect(found.length).toBeGreaterThan(0);
			for (const site of found) expect(site.path, String(member)).toBe("permissions.ts");
		}
		expect(
			sites(/answerHarnessRequest\(/)
				.filter((site) => site.path !== "permissions.ts" && site.path !== "index.ts")
				.map((site) => site.fn),
		).toEqual(["decide"]);
	});
});

describe("the lifecycle", () => {
	it("stops and starts the adapter only from requirement 33's places", () => {
		expect(
			sites(/this\.stopAdapter\(/)
				.map((site) => site.fn)
				.sort(),
		).toEqual(["constructor", "shutdown", "stopUnanswered"]);
		expect(
			sites(/this\.startAdapter\(/)
				.map((site) => site.fn)
				.sort(),
		).toEqual(["constructor", "ensureAdapter"]);
	});

	it("removes a session and clears the instance only as `whileStopped` work", () => {
		const removals = sites(/\.removeSession\(/);
		expect(removals.map((site) => site.fn)).toEqual(["removeOwed"]);
		// #3427: the instance's clear has one caller, itself reached only as `whileStopped` work.
		expect(sites(/\.clearInstance\(/).map((site) => site.fn)).toEqual(["runInstanceClear"]);
		const uses = [...sites(/this\.removeOwed\(/), ...sites(/this\.runInstanceClear\(/)];
		expect(uses.length).toBeGreaterThanOrEqual(5);
		for (const use of uses) {
			expect(use.text.slice(Math.max(0, use.offset - 160), use.offset)).toMatch(
				/whileStopped: (?:\(\) =>|async \(\) => \{)[^}]*$/,
			);
		}
	});
});

describe("the activity list", () => {
	it("imports no protocol type: kinds, outcomes and integers only", () => {
		const text = readFileSync(join(SRC, "activity.ts"), "utf8");
		const imports = [...text.matchAll(/from "([^"]+)"/g)].map((match) => match[1]);
		expect(imports).toEqual(["./harness-package.ts"]);
	});
});

describe("the session's instructions and the prompt's text (#3259)", () => {
	it("read every source file the core holds", () => {
		expect(sources().length).toBeGreaterThanOrEqual(20);
	});

	it("open every session, new, resume or load, with instructions from systemInstructions", () => {
		const opens = sites(/this\.client\.openSession\(/);
		expect(opens.length).toBeGreaterThanOrEqual(2);
		for (const site of opens) {
			// The second argument, after the conversation's `{ … }`, is the instructions.
			const call = site.text.slice(site.offset, site.offset + 400);
			expect(call, `${site.path}:${site.fn}`).toMatch(
				/^this\.client\.openSession\(\s*\{[^{}]*\},\s*this\.instructionsFor\(request\),/,
			);
		}
		const producer = body("acp/turns.ts", "instructionsFor");
		expect(producer).toMatch(/return systemInstructions\(\s*AI_IDENTITY_LINES,/);
		const opener = body("acp/client.ts", "openGuarded");
		const requests = [
			...opener.matchAll(/\.request\("session\/(new|resume|load)"[^;]*?systemPrompt[,\s}]/gs),
		];
		expect(requests.map((match) => match[1]).sort()).toEqual(["load", "new", "resume"]);
		expect(opener).toMatch(/text: systemInstructions\.text/);
		expect(body("acp/client.ts", "openInTurn")).toMatch(
			/if \(!isSystemInstructions\(systemInstructions\)\)/,
		);
		const producers = sites(/(?<![\w.])systemInstructions\(/).filter(
			(site) => !/function $/.test(site.text.slice(site.offset - 9, site.offset)),
		);
		expect(producers.map((site) => `${site.path}:${site.fn}`)).toEqual([
			"acp/turns.ts:instructionsFor",
		]);
	});

	it("construct PromptBlocks only in prompt/frame.ts, and prompt from one call site, framed", () => {
		const casts = sites(/as\s+(?:unknown\s+as\s+)?PromptBlocks\b/);
		expect(casts.map((site) => site.path)).toEqual(["prompt/frame.ts"]);
		const prompts = sites(/this\.client\.prompt\(/);
		expect(prompts.map((site) => `${site.path}:${site.fn}`)).toEqual(["acp/turns.ts:turn"]);
		const site = prompts[0] as Site;
		expect(site.text.slice(site.offset, site.offset + 120)).toMatch(
			/this\.frame\(this\.partsFor\(/,
		);
		expect(
			sites(/(?<!function )framePrompt\(/).map((found) => `${found.path}:${found.fn}`),
		).toEqual(["acp/turns.ts:frame"]);
		expect(body("acp/client.ts", "prompt")).toMatch(/if \(!isPromptBlocks\(blocks\)\)/);
	});

	it("name no harness and spell no fence of their own outside the fence module", () => {
		for (const file of sources()) {
			if (file.path === "prompt/fence.ts") continue;
			expect(file.text, file.path).not.toMatch(/["'`]uffici-(?:part|end):/);
		}
	});
});

describe("a failed turn's text (#3388 requirement 1)", () => {
	it("is read in ONE place, and posted only once the classifier answered it is the model's own", () => {
		const files = sources();
		expect(files.length).toBeGreaterThan(10);
		const readers = files.filter((file) => /\.chunks\.join\(/.test(file.text));
		expect(readers.map((file) => file.path)).toEqual(["acp/turns.ts"]);
		const turns = readers[0]?.text ?? "";
		expect(turns.match(/\.chunks\.join\(/g)).toHaveLength(1);
		const settle = turns.slice(turns.indexOf("private settle("), turns.indexOf("private finish("));
		expect(settle).toContain("const raw = capture.chunks.join(");
		// The raw text leaves settle only through `vetted()` — which answers "" for any
		// failure kind — or after `failure !== null` returned the failure's row with no text.
		// Every object settle RETURNS carries "" or vetted(), but for the one row after the gate;
		// `text: raw,` is the classifier's own input.
		const exits = [...settle.matchAll(/return \{[^;]*?text: ([^,}\s]+)/g)].map((m) => m[1]);
		expect(exits.length).toBeGreaterThan(5);
		for (const exit of exits) expect(['""', "vetted()", "raw"]).toContain(exit);
		expect(exits.filter((exit) => exit === "raw")).toHaveLength(1);
		const gate = settle.indexOf(
			'if (failure !== null) return { row: FAILURE_ROWS[failure], text: ""',
		);
		expect(gate).toBeGreaterThan(-1);
		expect(settle.lastIndexOf("text: raw }")).toBeGreaterThan(gate);
		expect(settle).toMatch(/!== null\s*\?\s*""\s*:\s*raw/);
	});
});
