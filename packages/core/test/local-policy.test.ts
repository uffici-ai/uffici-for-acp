/**
 * The machine owner's local policy (#3687): what it caps, what makes it untrusted, that no
 * block — sent, kept or already running — starts the harness above it, and what the doctor
 * and the report say.
 */

import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, onTestFinished } from "vitest";

import { approvalsLine } from "../src/approvals/gate.ts";
import { localPolicyLine } from "../src/doctor/policy-line.ts";
import { harnessSettingsText } from "../src/doctor/settings-line.ts";
import type { SettingDeclaration } from "../src/harness-package.ts";
import { localPolicyFile, readLocalPolicy } from "../src/local-policy.ts";
import {
	approvalsOf,
	HarnessSettingsState,
	SETTINGS_FILE,
	SettingsApplier,
	type SettingsBlock,
} from "../src/settings.ts";
import { FakeClock } from "./support/fake-clock.ts";
import { testPackage } from "./support/test-package.ts";

const DECLARATION: readonly SettingDeclaration[] = [
	{ key: "model", type: "enum", values: ["a", "b"], default: "a", group: "general" },
	{ key: "net", type: "enum", values: ["off", "lan", "on"], default: "off", group: "advanced" },
	{ key: "folders", type: "pathList", maxItems: 8, default: [], group: "advanced" },
	{ key: "approvals", type: "enum", values: ["never", "ask"], default: "never", group: "advanced" },
];
const DEFAULTS = { model: "a", net: "off", folders: [], approvals: "never" };

let home: string;
let dataDir: string;
let work: string;

beforeEach(() => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "local-policy-")));
	home = join(root, "home");
	dataDir = join(home, "plugin-data", "kit");
	work = join(root, "work");
	mkdirSync(dataDir, { recursive: true });
	mkdirSync(join(work, "inner"), { recursive: true });
	mkdirSync(join(root, "elsewhere"));
	onTestFinished(() => rmSync(root, { recursive: true, force: true }));
});

function policy(settings: Record<string, unknown>, mode = 0o600): void {
	policyText(JSON.stringify({ version: 1, settings }), mode);
}
function policyText(text: string, mode = 0o600): void {
	writeFileSync(join(home, "policy.json"), text);
	chmodSync(join(home, "policy.json"), mode);
}
function block(revision: number, settings: Record<string, unknown>): SettingsBlock {
	return { agentId: "ag1", organizationId: "org1", revision, settings };
}
/** What a start runs when `settings` is the block the companion sent. */
function started(settings: Record<string, unknown>) {
	const state = new HarnessSettingsState(DECLARATION, dataDir);
	state.boot({ block: block(1, settings), source: "companion" });
	return { state, runs: state.forStart() };
}

describe("a remote setting above the local policy", () => {
	it("🔴 runs its default and is reported refused, while one inside it runs", () => {
		policy({ net: { allow: ["lan"] }, folders: { under: [work] }, approvals: { allow: [] } });
		const { state, runs } = started({
			net: "on",
			folders: [join(work, "inner"), join(work, "..", "elsewhere")],
			approvals: "ask",
		});
		expect(runs).toEqual(DEFAULTS);
		expect(approvalsOf(state)).toBe("never");
		expect(state.compose(undefined, 0).keys).toEqual({
			model: { state: "in_force", value: "a" },
			net: { state: "refused", reason: "not_offered", value: "off" },
			folders: { state: "refused", reason: "not_offered", entries: [] },
			approvals: { state: "refused", reason: "not_offered", value: "never" },
		});
		const inside = { net: "lan", folders: [work, join(work, "inner")] };
		expect(started(inside).runs).toEqual({ ...DEFAULTS, ...inside });
	});

	it("🔴 is refused from the block this machine kept, too", () => {
		policy({});
		const state = new HarnessSettingsState(DECLARATION, dataDir);
		state.boot({ block: block(1, { net: "on" }), source: "file" });
		expect(state.forStart()).toEqual(DEFAULTS);
	});

	it("🔴 is refused when it arrives while running: nothing changes, and the log names the key", async () => {
		policy({ net: { allow: [] } });
		const { state } = started({});
		const logs: Record<string, unknown>[] = [];
		let restarts = 0;
		const applier = new SettingsApplier({
			state,
			pkg: testPackage({ settingsDeclaration: DECLARATION }),
			instance: () => ({ home: "/h", dataDir, machine: {} }),
			client: {
				restartAdapter: async () => {
					restarts += 1;
					return { started: true };
				},
				promptsInFlight: () => 0,
			},
			clock: new FakeClock(),
			log: {
				info: (_message: string, attrs: Record<string, unknown> = {}) => logs.push(attrs),
				warn: (_message: string, attrs: Record<string, unknown> = {}) => logs.push(attrs),
			},
			report: () => {},
		});
		applier.receive({ v: 1, type: "settings", ...block(2, { net: "on" }) });
		await applier.idle;
		expect(restarts).toBe(0);
		expect(state.inForceSettings()).toEqual(DEFAULTS);
		expect(state.compose(undefined, 0)).toMatchObject({
			revision: 2,
			keys: { net: { state: "refused", value: "off" } },
		});
		expect(logs).toMatchObject([{ revision: 2, capped: ["net"], refused: [] }]);
	});

	it("caps an advanced setting the file does not name to its default, and no general one", () => {
		policy({});
		expect(started({ model: "b", net: "lan", approvals: "ask", folders: [work] }).runs).toEqual({
			...DEFAULTS,
			model: "b",
		});
		policy({ model: { allow: [] } });
		expect(started({ model: "b" }).runs).toEqual(DEFAULTS);
	});

	it("caps nothing with no file", () => {
		const wide = { model: "b", net: "on", folders: ["/srv"], approvals: "ask" };
		expect(started(wide).runs).toEqual(wide);
		expect(readLocalPolicy("")).toEqual({ state: "none" });
	});
});

describe("a folder against the allowed ones", () => {
	it("🔴 is judged by where it really is, again at every start", () => {
		policy({ folders: { under: [work] } });
		const entry = join(work, "inner");
		const { state, runs } = started({ folders: [entry] });
		expect(runs.folders).toEqual([entry]);
		// The folder becomes a link to a place the owner did not allow.
		renameSync(entry, join(work, "was"));
		symlinkSync(join(work, "..", "elsewhere"), entry);
		expect(state.forStart().folders).toEqual([]);
		expect(state.compose(undefined, 0).keys.folders?.state).toBe("refused");
	});

	it("is refused as a sibling sharing the name's start, a parent, or a missing path outside", () => {
		policy({ folders: { under: [work] } });
		for (const path of [`${work}-other`, join(work, ".."), "/nowhere/at/all", "/"]) {
			expect(started({ folders: [path] }).runs.folders, path).toEqual([]);
		}
		// Missing but inside: the package's own check says `missing`.
		const missing = join(work, "not", "yet");
		expect(started({ folders: [missing] }).runs.folders).toEqual([missing]);
	});

	it("follows an allowed folder that is itself a link", () => {
		const link = join(work, "..", "link");
		symlinkSync(work, link);
		policy({ folders: { under: [link] } });
		expect(started({ folders: [join(work, "inner")] }).runs.folders).toHaveLength(1);
	});
});

describe("a policy file that cannot be trusted", () => {
	const wide = { model: "b", net: "on", folders: ["/srv"], approvals: "ask" };

	it.each([
		["not JSON", "{"],
		["not an object", "[]"],
		["another version", JSON.stringify({ version: 2, settings: {} })],
		["no settings", JSON.stringify({ version: 1 })],
		["an unknown field", JSON.stringify({ version: 1, settings: {}, setings: {} })],
		["a cap of another shape", JSON.stringify({ version: 1, settings: { net: "on" } })],
		[
			"a cap with both kinds",
			JSON.stringify({ version: 1, settings: { net: { allow: ["on"], under: [] } } }),
		],
		[
			"a relative folder",
			JSON.stringify({ version: 1, settings: { folders: { under: ["srv"] } } }),
		],
	])("🔴 runs every default: %s", (_name, text) => {
		policyText(text);
		expect(started(wide).runs).toEqual(DEFAULTS);
	});

	it("🔴 runs every default when another user could write it, or it is no regular file", () => {
		const open = { net: { allow: ["on"] } };
		for (const mode of [0o620, 0o602]) {
			policy(open, mode);
			expect(started({ net: "on" }).runs).toEqual(DEFAULTS);
		}
		policy(open, 0o644);
		expect(started({ net: "on" }).runs.net).toBe("on");
		renameSync(join(home, "policy.json"), join(home, "real.json"));
		symlinkSync(join(home, "real.json"), join(home, "policy.json"));
		expect(started({ net: "on" }).runs).toEqual(DEFAULTS);
		rmSync(join(home, "policy.json"));
		mkdirSync(join(home, "policy.json"));
		expect(started({ net: "on" }).runs).toEqual(DEFAULTS);
	});

	it("lets a cap of the wrong kind for the setting allow only the default", () => {
		policy({ net: { under: ["/"] }, folders: { allow: ["/srv"] } });
		expect(started(wide).runs).toEqual({ ...DEFAULTS, model: "b" });
	});
});

describe("the doctor", () => {
	const instance = () => ({ home: "/h", dataDir, machine: {} });
	const kept = (settings: Record<string, unknown>) =>
		writeFileSync(
			join(dataDir, SETTINGS_FILE),
			JSON.stringify({ agentId: "a", orgId: "o", revision: 1, settings }),
		);
	const line = localPolicyLine(DECLARATION);

	it("says when nothing caps this machine", async () => {
		const answer = await line.run(instance());
		expect(line.id).toBe("local_policy");
		expect(answer.ok).toBe(true);
		expect(answer.text).toMatch(/^local policy: none — /);
	});

	it("🔴 shows each cap and what it refuses now, never a path; the other lines read what runs", async () => {
		policy({ model: { allow: ["b"] }, net: { allow: ["lan"] }, folders: { under: [work] } });
		kept({ net: "on", approvals: "ask", folders: [join(work, "inner")] });
		expect(await line.run(instance())).toEqual({
			ok: true,
			text: "local policy: model a or b, net off or lan, folders inside 1 folder, approvals at its default only; refused now: approvals, net",
		});
		expect(harnessSettingsText(DECLARATION, dataDir)).toBe(
			"loosened from the agent's page: folders 1 folder",
		);
		expect((await approvalsLine(DECLARATION).run(instance())).text).toBe(
			"approvals: never (nobody is asked before the harness runs its own commands; Uffici's tools still ask as each is set)",
		);
	});

	it("counts folders, and names none as the default only", async () => {
		policy({ folders: { under: ["/srv", "/opt"] } });
		expect((await line.run(instance())).text).toContain("folders inside 2 folders");
		policy({ folders: { under: [] } });
		expect((await line.run(instance())).text).toContain("folders at its default only");
		policy({});
		const general = localPolicyLine([DECLARATION[0] as SettingDeclaration]);
		expect((await general.run(instance())).text).toBe("local policy: caps no setting");
	});

	it("🔴 fails on a key that names no setting: it caps nothing", async () => {
		policy({ Model: { allow: [] }, net: { allow: [] } });
		expect(started({ model: "b" }).runs.model).toBe("b");
		const answer = await line.run(instance());
		expect(answer.ok).toBe(false);
		expect(answer.text).toContain('no setting here is named "Model"');
	});

	it("shows an allowed value the setting takes past its list, and none it does not", async () => {
		const open = { ...(DECLARATION[0] as SettingDeclaration), valuePattern: /^[a-z-]+$/ };
		policy({ model: { allow: ["new-model", "b", "NOT ONE"] } });
		expect((await localPolicyLine([open]).run(instance())).text).toBe(
			"local policy: model a or b or new-model",
		);
	});

	it("🔴 fails on a file that cannot be used", async () => {
		policyText("{");
		kept({ net: "on" });
		const answer = await line.run(instance());
		expect(answer.ok).toBe(false);
		expect(answer.text).toContain("policy.json cannot be used");
		expect(answer.text).toMatch(/refused now: net$/);
	});
});

it("sits beside the companion's own files, two folders above the plugin's data", () => {
	expect(localPolicyFile("/u/.uffici/plugin-data/uffici-for-kit-example")).toBe(
		"/u/.uffici/policy.json",
	);
});
