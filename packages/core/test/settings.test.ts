/**
 * The agent's harness settings on the machine (#3431): the generic validation over a
 * package's declaration, the block's shape, the revisions, `settings.json`, the boot
 * choice, the report's composition, `approvals()`, the doctor line and the reset.
 */

import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";
import type { StartResult } from "../src/acp/lifecycle.ts";
import {
	harnessSettingsLine,
	harnessSettingsText,
	resetSettings,
} from "../src/doctor/settings-line.ts";
import type { SettingsInForce } from "../src/harness-package.ts";
import {
	approvalsOf,
	bootChoice,
	HarnessSettingsState,
	PATH_ENTRY_MAX_BYTES,
	RESET_SETTINGS_COMMAND,
	type RestartSeam,
	readBlock,
	readKeptSettings,
	SETTINGS_FILE,
	SettingsApplier,
	type SettingsBlock,
	validateSettings,
} from "../src/settings.ts";
import { FakeClock } from "./support/fake-clock.ts";
import { DECLARATION, testPackage } from "./support/test-package.ts";

const dirs: string[] = [];
function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "settings-"));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function block(
	revision: number,
	settings: Record<string, unknown>,
	agentId = "ag1",
): SettingsBlock {
	return { agentId, organizationId: "org1", revision, settings };
}

function frame(revision: number, settings: Record<string, unknown>, agentId = "ag1") {
	return { v: 1, type: "settings", ...block(revision, settings, agentId) };
}

describe("the validation over a declaration (requirement 2)", () => {
	it.each([
		["absent: the default, in force", {}, { model: "a" }, [], []],
		["valid: the value", { model: "b" }, { model: "b" }, [], []],
		["null: the default, invalid", { model: null }, { model: "a" }, ["model"], []],
		["not a value: the default, invalid", { model: "z" }, { model: "a" }, ["model"], []],
		["a number for an enum", { model: 1 }, { model: "a" }, ["model"], []],
		["an undeclared key: unknown", { other: "x" }, { model: "a" }, [], ["other"]],
	] as const)("%s", (_name, input, expected, invalid, unknown) => {
		const result = validateSettings(DECLARATION, input);
		expect(result.settings).toMatchObject(expected);
		expect(result.invalid).toEqual(invalid);
		expect(result.unknown).toEqual(unknown);
	});

	it.each([
		["eight absolute entries", Array.from({ length: 8 }, (_, i) => `/f${i}`), true],
		["nine entries", Array.from({ length: 9 }, (_, i) => `/f${i}`), false],
		["a relative entry", ["f"], false],
		["an entry over 512 bytes", [`/${"x".repeat(PATH_ENTRY_MAX_BYTES)}`], false],
		["an entry of exactly 512 bytes", [`/${"x".repeat(PATH_ENTRY_MAX_BYTES - 1)}`], true],
		["a number", [1], false],
		["not a list", "/f", false],
	] as const)("a path list: %s", (_name, value, valid) => {
		const result = validateSettings(DECLARATION, { folders: value });
		expect(result.invalid).toEqual(valid ? [] : ["folders"]);
		expect(result.settings.folders).toEqual(valid ? value : []);
	});

	it("holds a declared maxItems above 8 to 8", () => {
		const wide = [{ key: "folders", type: "pathList", maxItems: 20, default: [] }];
		const nine = Array.from({ length: 9 }, (_, i) => `/f${i}`);
		expect(validateSettings(wide, { folders: nine }).invalid).toEqual(["folders"]);
	});

	it("takes only the default for a type it does not read", () => {
		const odd = [{ key: "level", type: "number", default: 3 }];
		expect(validateSettings(odd, { level: 3 }).invalid).toEqual([]);
		expect(validateSettings(odd, { level: 4 }).invalid).toEqual(["level"]);
	});
});

describe("a block's shape (requirement 1)", () => {
	it.each([
		["not an object", 5, "not_an_object"],
		["settings not an object", { ...block(1, {}), settings: [] }, "not_an_object"],
		["no agent", { ...block(1, {}), agentId: "" }, "not_an_object"],
		["no organization", { ...block(1, {}), organizationId: 3 }, "not_an_object"],
		["a negative revision", block(-1, {}), "bad_revision"],
		["a fractional revision", block(1.5, {}), "bad_revision"],
	])("refuses %s", (_name, value, reason) => {
		expect(readBlock(value)).toEqual({ refused: reason });
	});

	it("reads a block", () => {
		expect(readBlock(frame(3, { model: "b" }))).toEqual({ block: block(3, { model: "b" }) });
	});
});

describe("settings.json", () => {
	it("is written only by persistKept, 0600, as the saved block keyed by the ids", async () => {
		const dir = tempDir();
		const state = new HarnessSettingsState(DECLARATION, dir);
		await state.persistKept();
		expect(readdirSync(dir)).toEqual([]);
		state.boot({ block: block(4, { model: "b", other: 1 }), source: "companion" });
		await state.persistKept();
		const path = join(dir, SETTINGS_FILE);
		expect(statSync(path).mode & 0o777).toBe(0o600);
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
			agentId: "ag1",
			orgId: "org1",
			revision: 4,
			settings: { model: "b", other: 1 },
		});
		expect(readKeptSettings(dir)).toEqual(block(4, { model: "b", other: 1 }));
		expect(readdirSync(dir)).toEqual([SETTINGS_FILE]);
	});

	it("reads nothing from an unreadable, malformed or shapeless file", () => {
		const dir = tempDir();
		expect(readKeptSettings(dir)).toBe(undefined);
		expect(readKeptSettings("")).toBe(undefined);
		writeFileSync(join(dir, SETTINGS_FILE), "{");
		expect(readKeptSettings(dir)).toBe(undefined);
		writeFileSync(join(dir, SETTINGS_FILE), "[]");
		expect(readKeptSettings(dir)).toBe(undefined);
		writeFileSync(join(dir, SETTINGS_FILE), JSON.stringify({ agentId: "a", orgId: "o" }));
		expect(readKeptSettings(dir)).toBe(undefined);
	});

	it("is named by no write in the core but persistKept's (static)", () => {
		const src = fileURLToPath(new URL("../src", import.meta.url));
		const files = readdirSync(src, { recursive: true, withFileTypes: true })
			.filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
			.map((entry) => join(entry.parentPath, entry.name));
		expect(files.length).toBeGreaterThan(40);
		const writers = files.filter((file) => /\bwriteKept\(/.test(readFileSync(file, "utf8")));
		expect(writers.map((file) => file.slice(src.length + 1))).toEqual(["settings.ts"]);
		const text = readFileSync(join(src, "settings.ts"), "utf8");
		// One definition and one call, the call inside persistKept.
		expect(text.match(/\bwriteKept\(/g)).toHaveLength(2);
		const persist = text.slice(text.indexOf("async persistKept()"));
		expect(persist.slice(0, persist.indexOf("\n\t}")).includes("writeKept(")).toBe(true);
	});
});

describe("the boot choice (requirement 5)", () => {
	const log = { warn: () => {} };

	it("runs the defaults, every key companion_outdated, without the feature, whatever the file holds", () => {
		const dir = tempDir();
		const state = new HarnessSettingsState(DECLARATION, dir);
		state.boot({ block: block(9, { model: "c" }), source: "companion" });
		void state.persistKept();
		const chosen = bootChoice(new Set(), block(2, { model: "b" }), dir, log);
		expect(chosen).toEqual({ companionOutdated: true });
		const fresh = new HarnessSettingsState(DECLARATION, dir);
		fresh.companionOutdated = true;
		fresh.boot(undefined);
		expect(fresh.current()).toEqual({ model: "a", folders: [], approvals: "never" });
		const report = fresh.compose(undefined, 0);
		expect(report.revision).toBe(0);
		expect(report.keys.model).toEqual({
			state: "refused",
			reason: "companion_outdated",
			value: "a",
		});
		expect(report.keys.folders).toEqual({
			state: "refused",
			reason: "companion_outdated",
			entries: [],
		});
	});

	it("takes the hello's block over the file's, whatever their revisions", () => {
		const dir = tempDir();
		writeFileSync(
			join(dir, SETTINGS_FILE),
			JSON.stringify({ agentId: "ag1", orgId: "org1", revision: 9, settings: { model: "c" } }),
		);
		const features = new Set(["harnessSettings"]);
		expect(bootChoice(features, block(2, { model: "b" }), dir, log)).toEqual({
			companionOutdated: false,
			choice: { block: block(2, { model: "b" }), source: "companion" },
		});
		expect(bootChoice(features, undefined, dir, log)).toEqual({
			companionOutdated: false,
			choice: { block: block(9, { model: "c" }), source: "file" },
		});
		rmSync(join(dir, SETTINGS_FILE));
		expect(bootChoice(features, undefined, dir, log)).toEqual({
			companionOutdated: false,
			choice: undefined,
		});
	});

	it("refuses a malformed hello block with a warn and falls back to the file", () => {
		const warns: unknown[] = [];
		const chosen = bootChoice(new Set(["harnessSettings"]), { settings: 3 }, tempDir(), {
			warn: (_message: string, attrs?: unknown) => warns.push(attrs),
		});
		expect(chosen).toEqual({ companionOutdated: false, choice: undefined });
		expect(warns).toEqual([{ event: "acp.settings_refused", reason: "not_an_object" }]);
	});
});

describe("approvals() (requirement 16)", () => {
	it("answers never before any block, never at the defaults, ask after an applied ask block", () => {
		const state = new HarnessSettingsState(DECLARATION, "");
		expect(approvalsOf(state)).toBe("never");
		state.boot({ block: block(1, {}), source: "companion" });
		expect(approvalsOf(state)).toBe("never");
		state.boot({ block: block(2, { approvals: "ask" }), source: "companion" });
		expect(approvalsOf(state)).toBe("ask");
		state.companionOutdated = true;
		expect(approvalsOf(state)).toBe("never");
	});
});

/**
 * A restart seam whose answers the test decides, recording each start's settings. Like
 * the core's coordinator, a restart asked while one waits joins it: one start.
 */
function seam(state: HarnessSettingsState) {
	const starts: Record<string, unknown>[] = [];
	let waiting:
		| { promise: Promise<StartResult>; finish: (started: boolean, reason?: string) => void }
		| undefined;
	let asked = 0;
	let inFlight = 0;
	const restartSeam: RestartSeam = {
		restartAdapter: () => {
			asked += 1;
			if (waiting === undefined) {
				let finish!: (started: boolean, reason?: string) => void;
				const promise = new Promise<StartResult>((resolve) => {
					finish = (started, reason = "drift") => {
						starts.push(state.current());
						resolve(started ? { started: true } : ({ started: false, reason } as StartResult));
					};
				});
				waiting = { promise, finish };
			}
			return waiting.promise;
		},
		promptsInFlight: () => inFlight,
	};
	return {
		restartSeam,
		starts,
		setInFlight: (n: number) => {
			inFlight = n;
		},
		pendingCount: () => (waiting === undefined ? 0 : 1),
		asked: () => asked,
		answer: (started: boolean, reason?: string) => {
			const current = waiting;
			waiting = undefined;
			current?.finish(started, reason);
		},
	};
}

function applier(state: HarnessSettingsState, restart: RestartSeam, clock = new FakeClock()) {
	const logs: [string, string, Record<string, unknown>][] = [];
	let reports = 0;
	const applied: string[] = [];
	const made = new SettingsApplier({
		state,
		pkg: testPackage({
			settingsDeclaration: DECLARATION,
			applySettings: async (_instance, settings) => {
				applied.push(String(settings.model));
			},
		}),
		instance: () => ({ home: "/h", dataDir: "", machine: {} }),
		client: restart,
		clock,
		log: {
			info: (message: string, attrs: Record<string, unknown> = {}) =>
				logs.push(["info", message, attrs]),
			warn: (message: string, attrs: Record<string, unknown> = {}) =>
				logs.push(["warn", message, attrs]),
		},
		report: () => {
			reports += 1;
		},
	});
	return { applier: made, logs, applied, reports: () => reports, clock };
}

async function flush(): Promise<void> {
	for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
}

describe("the applier (requirements 3, 4, 6, 7, 9, 18)", () => {
	it("applies a block: check, swap, one restart, then keeps it and logs keys only", async () => {
		const dir = tempDir();
		const state = new HarnessSettingsState(DECLARATION, dir);
		state.boot({ block: block(1, {}), source: "companion" });
		const restart = seam(state);
		const made = applier(state, restart.restartSeam);
		made.applier.receive(frame(2, { model: "b", folders: ["/secret/place"], other: 1 }));
		await flush();
		expect(made.applied).toEqual(["b"]);
		// Waiting: the report says so with the open answers, never a value.
		restart.setInFlight(2);
		expect(state.compose(undefined, 2)).toMatchObject({
			revision: 1,
			openAnswers: 2,
			keys: { model: { state: "waiting" }, folders: { state: "waiting" } },
		});
		expect(JSON.stringify(state.compose(undefined, 2).keys.model)).toBe('{"state":"waiting"}');
		made.clock.advance(1_500);
		restart.answer(true);
		await made.applier.idle;
		expect(restart.starts).toEqual([
			{ model: "b", folders: ["/secret/place"], approvals: "never" },
		]);
		expect(readKeptSettings(dir)?.revision).toBe(2);
		expect(state.heldRevision).toBe(2);
		const line = made.logs.find((entry) => entry[1] === "acp.settings_applied")?.[2];
		expect(line).toEqual({
			event: "acp.settings_applied",
			revision: 2,
			restarted: true,
			waitedMs: 1_500,
			changed: ["folders", "model"],
			refused: [],
			capped: [],
			unknown: ["other"],
		});
		expect(JSON.stringify(made.logs)).not.toContain("/secret/place");
		const report = state.compose(undefined, 0);
		expect(report.revision).toBe(2);
		expect(report.keys.other).toEqual({ state: "unknown_key" });
		expect(report.keys.folders).toEqual({
			state: "in_force",
			entries: [{ index: 0, state: "in_force" }],
		});
		expect(JSON.stringify(report)).not.toContain("/secret/place");
	});

	it("refuses a lower revision of the same agent with a warn naming the reset, and reports it", async () => {
		const state = new HarnessSettingsState(DECLARATION, tempDir());
		state.boot({ block: block(5, { model: "b" }), source: "companion" });
		const restart = seam(state);
		const made = applier(state, restart.restartSeam);
		made.applier.receive(frame(4, { model: "c" }));
		await flush();
		expect(restart.pendingCount()).toBe(0);
		expect(state.current().model).toBe("b");
		expect(made.logs).toContainEqual([
			"warn",
			"acp.settings_stale_revision",
			{
				event: "acp.settings_stale_revision",
				revision: 4,
				heldRevision: 5,
				reset: RESET_SETTINGS_COMMAND,
			},
		]);
		expect(state.compose(undefined, 0)).toMatchObject({
			revision: 5,
			lastRefused: { revision: 4, reason: "stale_revision" },
		});
	});

	it("takes an equal block as a new revision only: no restart", async () => {
		const dir = tempDir();
		const state = new HarnessSettingsState(DECLARATION, dir);
		state.boot({ block: block(5, { model: "b" }), source: "companion" });
		const restart = seam(state);
		const made = applier(state, restart.restartSeam);
		made.applier.receive(frame(5, { model: "b" }));
		made.applier.receive(frame(6, { model: "b", approvals: "never" }));
		await flush();
		expect(restart.pendingCount()).toBe(0);
		expect(state.compose(undefined, 0).revision).toBe(6);
		expect(readKeptSettings(dir)?.revision).toBe(6);
		expect(made.logs.filter((entry) => entry[1] === "acp.settings_applied")).toHaveLength(2);
	});

	it("applies a block from the file without comparing revisions, and another agent's after discarding the file", async () => {
		const dir = tempDir();
		writeFileSync(
			join(dir, SETTINGS_FILE),
			JSON.stringify({ agentId: "ag1", orgId: "org1", revision: 9, settings: {} }),
		);
		const state = new HarnessSettingsState(DECLARATION, dir);
		state.boot({ block: readKeptSettings(dir) as SettingsBlock, source: "file" });
		const restart = seam(state);
		const made = applier(state, restart.restartSeam);
		made.applier.receive(frame(1, { model: "b" }));
		await flush();
		restart.answer(true);
		await made.applier.idle;
		expect(state.current().model).toBe("b");
		expect(readKeptSettings(dir)?.revision).toBe(1);
		// Another agent: the file is discarded and the block applied, revision unread.
		made.applier.receive(frame(0, { model: "c" }, "ag2"));
		await flush();
		expect(readKeptSettings(dir)).toBe(undefined);
		restart.answer(true);
		await made.applier.idle;
		expect(state.current().model).toBe("c");
		expect(readKeptSettings(dir)?.agentId).toBe("ag2");
	});

	it("coalesces blocks that arrive while a restart waits: one restart, the newest", async () => {
		const state = new HarnessSettingsState(DECLARATION, tempDir());
		state.boot({ block: block(1, {}), source: "companion" });
		const restart = seam(state);
		const made = applier(state, restart.restartSeam);
		made.applier.receive(frame(2, { model: "b" }));
		await flush();
		made.applier.receive(frame(3, { model: "c" }));
		await flush();
		// A lower revision than the one waiting is refused too.
		made.applier.receive(frame(2, { model: "b" }));
		await flush();
		restart.answer(true);
		await made.applier.idle;
		expect(restart.starts).toEqual([{ model: "c", folders: [], approvals: "never" }]);
		expect(state.heldRevision).toBe(3);
		expect(made.logs.filter((entry) => entry[1] === "acp.settings_applied")).toHaveLength(1);
	});

	it("coalesces a block that arrives during the package's check: the newer wins whichever check ends first", async () => {
		const state = new HarnessSettingsState(DECLARATION, tempDir());
		state.boot({ block: block(1, {}), source: "companion" });
		const restart = seam(state);
		const checks: (() => void)[] = [];
		const made = new SettingsApplier({
			state,
			pkg: testPackage({
				settingsDeclaration: DECLARATION,
				applySettings: () => new Promise<void>((resolve) => checks.push(resolve)),
			}),
			instance: () => ({ home: "/h", dataDir: "", machine: {} }),
			client: restart.restartSeam,
			clock: new FakeClock(),
			log: { info: () => {}, warn: () => {} },
			report: () => {},
		});
		made.receive(frame(2, { model: "b" }));
		made.receive(frame(3, { model: "c" }));
		await flush();
		// The newer block's check ends first, the older one's after it.
		checks[1]?.();
		await flush();
		checks[0]?.();
		await flush();
		expect(state.current().model).toBe("c");
		restart.answer(true);
		await made.idle;
		expect(restart.starts).toEqual([{ model: "c", folders: [], approvals: "never" }]);
	});

	it("swaps back on a failed start: the old block restarts, and the new revision reports no_effect", async () => {
		const dir = tempDir();
		const state = new HarnessSettingsState(DECLARATION, dir);
		state.boot({ block: block(1, { model: "b" }), source: "companion" });
		await state.persistKept();
		const restart = seam(state);
		const made = applier(state, restart.restartSeam);
		made.applier.receive(frame(2, { model: "c" }));
		await flush();
		restart.answer(false);
		await flush();
		expect(state.current().model).toBe("b");
		restart.answer(true);
		await made.applier.idle;
		expect(restart.starts).toEqual([
			{ model: "c", folders: [], approvals: "never" },
			{ model: "b", folders: [], approvals: "never" },
		]);
		expect(readKeptSettings(dir)?.revision).toBe(1);
		expect(made.logs).toContainEqual([
			"warn",
			"acp.settings_restart_failed",
			{ event: "acp.settings_restart_failed", reason: "drift", revision: 2 },
		]);
		const report = state.compose(undefined, 0);
		expect(report.revision).toBe(2);
		expect(report.keys.model).toEqual({ state: "refused", reason: "no_effect", value: "b" });
		expect(report.keys.approvals).toEqual({ state: "in_force", value: "never" });
		expect(state.heldRevision).toBe(2);
	});

	it("🔴 keeps a block whose start the sign-in alone stopped, and starts no old block (#3972 review)", async () => {
		const dir = tempDir();
		const state = new HarnessSettingsState(DECLARATION, dir);
		state.boot({ block: block(1, { model: "b" }), source: "companion" });
		await state.persistKept();
		const restart = seam(state);
		const made = applier(state, restart.restartSeam);
		made.applier.receive(frame(2, { model: "c" }));
		await flush();
		restart.answer(false, "sign_in_required");
		await made.applier.idle;
		expect(restart.starts).toEqual([{ model: "c", folders: [], approvals: "never" }]);
		expect(restart.asked()).toBe(1);
		expect(state.current().model).toBe("c");
		expect(state.inForceSettings().model).toBe("c");
		expect(readKeptSettings(dir)?.revision).toBe(2);
		expect(state.heldRevision).toBe(2);
	});

	it("ignores a block that is not one, with a warn", async () => {
		const state = new HarnessSettingsState(DECLARATION, "");
		const restart = seam(state);
		const made = applier(state, restart.restartSeam);
		made.applier.receive({ ...frame(1, {}), settings: "x" });
		made.applier.receive(frame(-1, {}));
		await flush();
		expect(restart.pendingCount()).toBe(0);
		expect(made.logs).toEqual([
			["warn", "acp.settings_refused", { event: "acp.settings_refused", reason: "not_an_object" }],
			["warn", "acp.settings_refused", { event: "acp.settings_refused", reason: "bad_revision" }],
		]);
	});

	it("keeps the package's own answer and refuses an invalid key with its default value", () => {
		const state = new HarnessSettingsState(DECLARATION, "");
		state.boot({ block: block(3, { model: 7 }), source: "companion" });
		const own: SettingsInForce = {
			revision: 0,
			keys: {
				model: { state: "in_force", value: "a" },
				approvals: { state: "refused", reason: "not_offered", value: "never" },
			},
		};
		const report = state.compose(own, 0);
		expect(report.keys.model).toEqual({ state: "refused", reason: "invalid", value: "a" });
		expect(report.keys.approvals).toEqual({
			state: "refused",
			reason: "not_offered",
			value: "never",
		});
	});
});

describe("the doctor line and the reset (requirements 17 and 20)", () => {
	it("reads at the defaults with no file, and names each loosened key, a path list by count", () => {
		const dir = tempDir();
		expect(harnessSettingsText(DECLARATION, dir)).toBe("settings: at the defaults");
		writeFileSync(
			join(dir, SETTINGS_FILE),
			JSON.stringify({
				agentId: "a",
				orgId: "o",
				revision: 3,
				settings: { model: "b", folders: ["/srv/one", "/srv/two"] },
			}),
		);
		const text = harnessSettingsText(DECLARATION, dir);
		expect(text).toBe("loosened from the agent's page: model b, folders 2 folders");
		expect(text).not.toContain("/srv");
	});

	it("is the core's harness_settings line, ok, naming a key of another type alone", async () => {
		const dir = tempDir();
		writeFileSync(
			join(dir, SETTINGS_FILE),
			JSON.stringify({ agentId: "a", orgId: "o", revision: 1, settings: { level: 4 } }),
		);
		const odd = [{ key: "level", type: "number", default: 3 }];
		// A value the declaration refuses reads as its default: still at the defaults.
		expect(harnessSettingsText(odd, dir)).toBe("settings: at the defaults");
		const line = harnessSettingsLine([{ key: "folders", type: "pathList", default: [] }]);
		writeFileSync(
			join(dir, SETTINGS_FILE),
			JSON.stringify({ agentId: "a", orgId: "o", revision: 1, settings: { folders: ["/x"] } }),
		);
		expect(line.id).toBe("harness_settings");
		expect(await line.run({ home: "/h", dataDir: dir, machine: {} })).toEqual({
			ok: true,
			text: "loosened from the agent's page: folders 1 folder",
		});
	});

	it("removes settings.json and says so in one line", () => {
		const dir = tempDir();
		expect(resetSettings(dir)).toBe("No kept harness settings were found; nothing was removed.");
		writeFileSync(join(dir, SETTINGS_FILE), "{}");
		expect(resetSettings(dir)).toBe(
			"The kept harness settings were removed; they take effect at the plugin's next start.",
		);
		expect(readdirSync(dir)).toEqual([]);
	});
});

describe("an enum fed by the harness's live catalog (#3605)", () => {
	it("takes any value of its pattern, and refuses one outside it, its fixed list aside", () => {
		const declaration = [
			{ key: "model", type: "enum", values: ["a"], default: "a", valuePattern: /^[a-z0-9-]{1,8}$/ },
		];
		expect(validateSettings(declaration, { model: "new-one" })).toEqual({
			settings: { model: "new-one" },
			invalid: [],
			capped: [],
			unknown: [],
		});
		expect(validateSettings(declaration, { model: "Not One!" }).invalid).toEqual(["model"]);
		expect(validateSettings(declaration, { model: 7 }).invalid).toEqual(["model"]);
	});
});
