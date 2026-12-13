/**
 * The assembled plugin's harness settings (#3431) and instance facts (#3432), against
 * the companion stand-in: the boot choice and the revisions as a companion drives
 * them, the hello's capability and `instance`, and `instance.report`.
 */

import { EventEmitter } from "node:events";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createPlugin, type Plugin } from "../src/plugin.ts";
import { SETTINGS_FILE } from "../src/settings.ts";
import { INSTANCE_REPORT_FILE } from "../src/wire/instance-report.ts";
import { ScriptedAgent, until } from "./support/acp-rig.ts";
import { ALL_FEATURES } from "./support/client-rig.ts";
import { CompanionStandIn, golden } from "./support/companion-stand-in.ts";
import { DECLARATION, testPackage } from "./support/test-package.ts";

let standIn: CompanionStandIn | undefined;
let agent: ScriptedAgent | undefined;
let plugin: Plugin | undefined;

afterEach(async () => {
	await plugin?.wire.close();
	await agent?.stop();
	await standIn?.stop();
	plugin = undefined;
	agent = undefined;
	standIn = undefined;
});

const SETTINGS_FEATURES = [...ALL_FEATURES, "harnessSettings", "instanceReport"];

function block(revision: number, settings: Record<string, unknown>, agentId = "ag1") {
	return { agentId, organizationId: "org1", revision, settings };
}

interface Options {
	readonly features?: readonly string[];
	readonly helloBlock?: Record<string, unknown>;
	/** `settings.json` in the data directory before the plugin starts. */
	readonly kept?: Record<string, unknown>;
	readonly model?: string;
	readonly adapter?: string;
	/** The package's sign-in state; the test package's `unknown` when absent. */
	readonly signInState?: () => Promise<"unknown" | "signed_in" | "not_signed_in">;
	/**
	 * #3605: the adapter's `session/new` answer carries this catalog (as `models`), the
	 * adapter may delete a session, and the package folds the answer's `models` as is.
	 */
	readonly catalog?: readonly { id: string; efforts: string[] }[];
	/** The adapter's `session/delete` capability beside a catalog; present unless `false`. */
	readonly probeDelete?: boolean;
	/** The probe's `session/new` fails. */
	readonly probeFails?: boolean;
}

async function assembled(options: Options = {}) {
	agent = await ScriptedAgent.start();
	void agent.behave("initialize", {
		result: {
			protocolVersion: 1,
			agentCapabilities: {
				loadSession: true,
				sessionCapabilities: {
					resume: {},
					close: {},
					systemPrompt: {},
					...(options.catalog === undefined || options.probeDelete === false ? {} : { delete: {} }),
				},
				mcpCapabilities: { acp: true, http: true, sse: false },
			},
		},
	});
	if (options.catalog !== undefined) {
		void agent.behave(
			"session/new",
			options.probeFails === true
				? {
						error: { code: -32603, message: "auth required" },
					}
				: {
						result: {
							sessionId: "probe-1",
							models: options.catalog,
							// The vendor's text an adapter sends beside its catalog: never reported.
							description: "a vendor's words",
						},
					},
		);
		void agent.behave("session/delete", { result: {} });
		void agent.behave("session/close", { result: {} });
	}
	const command = agent.command();
	standIn = await CompanionStandIn.start({
		hello: {
			...golden("hello-companion"),
			features: [...(options.features ?? SETTINGS_FEATURES)],
			...(options.helloBlock === undefined ? {} : { harnessSettings: options.helloBlock }),
		},
		respond: (frame, reply) => {
			if (frame.type !== "call") return;
			reply({ v: 1, type: "result", callId: frame.callId, payload: {} });
		},
	});
	const dataDir = standIn.env().UFFICI_PLUGIN_DATA as string;
	if (options.kept !== undefined) {
		mkdirSync(dataDir, { recursive: true });
		writeFileSync(join(dataDir, SETTINGS_FILE), JSON.stringify(options.kept));
	}
	const starts: Record<string, unknown>[] = [];
	const pkg = testPackage({
		settingsDeclaration: DECLARATION,
		start: async (_instance, _env, settings) => {
			starts.push({ ...settings });
			return command;
		},
		versions: async () => ({
			harness: "1.2.3",
			...(options.adapter === undefined ? {} : { adapter: options.adapter }),
			...(options.model === undefined ? {} : { model: options.model }),
		}),
		settingsInForce: () => ({ revision: 0, keys: { model: { state: "in_force", value: "a" } } }),
		turnLimitMs: () => 300_000,
		...(options.signInState === undefined ? {} : { signInState: options.signInState }),
		...(options.catalog === undefined
			? {}
			: {
					modelCatalog: (answer: unknown) =>
						(answer as { models?: { id: string; efforts: string[] }[] }).models,
				}),
	});
	plugin = createPlugin(pkg, {
		env: { ...standIn.env(), PATH: "/usr/bin:/bin" },
		stderr: () => {},
		signals: new EventEmitter() as unknown as Pick<NodeJS.Process, "on" | "off">,
	});
	void plugin.run();
	const companion = standIn;
	await until(() => companion.framesOf("ready").length === 1, 10_000);
	await plugin.settled();
	return { plugin, starts, dataDir, companion };
}

function reports(companion: CompanionStandIn): Record<string, unknown>[] {
	return companion
		.framesOf("call")
		.filter((frame) => frame.op === "instance.report")
		.map((frame) => frame.payload as Record<string, unknown>);
}

describe("the boot choice and the revisions, through the companion", () => {
	it("starts once on the hello's block, then restarts once on a later frame", async () => {
		const made = await assembled({ helloBlock: block(2, { model: "b" }) });
		expect(made.starts).toEqual([{ model: "b", folders: [], approvals: "never" }]);
		expect(JSON.parse(readFileSync(join(made.dataDir, SETTINGS_FILE), "utf8")).revision).toBe(2);
		made.companion.send({ v: 1, type: "settings", ...block(3, { model: "c" }) });
		await until(() => made.starts.length === 2);
		await made.plugin.settled();
		expect(made.starts[1]).toEqual({ model: "c", folders: [], approvals: "never" });
		expect(made.plugin.settings.heldRevision).toBe(3);
		// A lower revision afterwards is refused: no third start.
		made.companion.send({ v: 1, type: "settings", ...block(1, { model: "a" }) });
		await until(() =>
			reports(made.companion).some(
				(report) =>
					(report.settingsInForce as { lastRefused?: unknown } | undefined)?.lastRefused !==
					undefined,
			),
		);
		expect(made.starts).toHaveLength(2);
	});

	it("takes the hello's revision 2 over the file's revision 9", async () => {
		const made = await assembled({
			helloBlock: block(2, { model: "b" }),
			kept: { agentId: "ag1", orgId: "org1", revision: 9, settings: { model: "c" } },
		});
		expect(made.starts).toEqual([{ model: "b", folders: [], approvals: "never" }]);
	});

	it("starts from the file on a hello without a block, and applies the first frame", async () => {
		const made = await assembled({
			kept: { agentId: "ag1", orgId: "org1", revision: 9, settings: { model: "c" } },
		});
		expect(made.starts).toEqual([{ model: "c", folders: [], approvals: "never" }]);
		made.companion.send({ v: 1, type: "settings", ...block(1, { model: "b" }) });
		await until(() => made.starts.length === 2);
		expect(made.starts[1]).toMatchObject({ model: "b" });
	});

	it("discards another agent's file and starts on the hello's block", async () => {
		const made = await assembled({
			helloBlock: block(1, { model: "b" }, "ag2"),
			kept: { agentId: "ag1", orgId: "org1", revision: 9, settings: { model: "c" } },
		});
		expect(made.starts).toEqual([{ model: "b", folders: [], approvals: "never" }]);
		expect(JSON.parse(readFileSync(join(made.dataDir, SETTINGS_FILE), "utf8")).agentId).toBe("ag2");
	});

	it("runs the defaults when the companion does not announce the feature, despite the file", async () => {
		const made = await assembled({
			features: [...ALL_FEATURES, "instanceReport"],
			kept: { agentId: "ag1", orgId: "org1", revision: 9, settings: { model: "c" } },
		});
		expect(made.starts).toEqual([{ model: "a", folders: [], approvals: "never" }]);
		await until(() => reports(made.companion).length > 0);
		const inForce = reports(made.companion)[0]?.settingsInForce as {
			keys: Record<string, unknown>;
		};
		expect(inForce.keys.model).toEqual({
			state: "refused",
			reason: "companion_outdated",
			value: "a",
		});
	});
});

describe("the instance's facts (#3432)", () => {
	it("says hello with the capability and the instance's model and adapter", async () => {
		const made = await assembled({ model: "a", adapter: "2.13.0" });
		const hello = made.companion.framesOf("hello")[0] as Record<string, unknown>;
		expect(hello.capabilities).toMatchObject({ harnessSettings: {} });
		expect(hello.instance).toEqual({ model: "a", adapterVersion: "2.13.0" });
	});

	it("drops an instance fact outside its bound with one warn naming the field", async () => {
		const made = await assembled({ model: "has a space", adapter: "2.13.0" });
		const hello = made.companion.framesOf("hello")[0] as Record<string, unknown>;
		expect(hello.instance).toEqual({ adapterVersion: "2.13.0" });
		await made.plugin.wire.log.flush();
		await until(() =>
			made.companion
				.framesOf("call")
				.some(
					(frame) =>
						frame.op === "logs.push" &&
						JSON.stringify(frame.payload).includes("acp.instance_fact_dropped"),
				),
		);
		const pushed = JSON.stringify(
			made.companion.framesOf("call").filter((frame) => frame.op === "logs.push"),
		);
		expect(pushed).toContain("instance.model");
		expect(pushed).not.toContain("has a space");
	});

	it("reports the instance after ready, keeps the last report 0600, and never twice the same", async () => {
		const made = await assembled({ helloBlock: block(2, { model: "b" }) });
		await until(() => reports(made.companion).length > 0);
		const sent = reports(made.companion);
		expect(sent[sent.length - 1]).toMatchObject({
			signInState: "unknown",
			settingsInForce: { revision: 2 },
		});
		const calls = made.companion.framesOf("call").map((frame) => frame.op);
		expect(calls.indexOf("instance.report")).toBeGreaterThan(-1);
		const file = join(made.dataDir, INSTANCE_REPORT_FILE);
		await until(() => {
			try {
				return statSync(file).isFile();
			} catch {
				return false;
			}
		});
		expect(statSync(file).mode & 0o777).toBe(0o600);
		expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(sent[sent.length - 1]);
		const keys = new Set(sent.map((report) => JSON.stringify(report)));
		expect(keys.size).toBe(sent.length);
	});

	it("sends the reports in the order they were triggered, the slower first one never last", async () => {
		// Every report asks the sign-in state; from the armed point on, the first
		// answer is slow and stale, the second fast and current.
		let armed = false;
		let asked = 0;
		const made = await assembled({
			signInState: async () => {
				if (!armed) return "unknown";
				asked += 1;
				if (asked === 1) {
					await new Promise((resolve) => setTimeout(resolve, 200));
					return "not_signed_in";
				}
				return "signed_in";
			},
		});
		await until(() => reports(made.companion).length > 0);
		armed = true;
		const deadline = new Date(Date.now() + 300_000).toISOString();
		made.companion.send({ ...golden("brief"), requestId: "r1", conversationId: "c1", deadline });
		made.companion.send({ ...golden("brief"), requestId: "r2", conversationId: "c2", deadline });
		await until(() => reports(made.companion).some((r) => r.signInState === "signed_in"));
		await new Promise((resolve) => setTimeout(resolve, 400));
		const states = reports(made.companion).map((r) => r.signInState);
		expect(asked).toBeGreaterThanOrEqual(2);
		expect(states[states.length - 1]).toBe("signed_in");
		expect(states.indexOf("not_signed_in")).toBeLessThan(states.lastIndexOf("signed_in"));
	});

	it("sends no instance.report to a companion that does not announce it", async () => {
		const made = await assembled({ features: [...ALL_FEATURES, "harnessSettings"] });
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(reports(made.companion)).toEqual([]);
	});
});

describe("the model catalog (#3605), through the companion", () => {
	const CATALOG = [
		{ id: "model-a", efforts: ["low", "high"] },
		{ id: "model-b", efforts: ["low"] },
	];

	it("reads the catalog at start with no prompt, reports it once, and deletes the probe's session", async () => {
		const made = await assembled({
			features: [...SETTINGS_FEATURES, "instanceModels"],
			catalog: CATALOG,
		});
		await until(() => reports(made.companion).some((report) => report.models !== undefined));
		const withModels = reports(made.companion).filter((report) => report.models !== undefined);
		expect(withModels).toHaveLength(1);
		expect(withModels[0]?.models).toEqual(CATALOG);
		expect(JSON.stringify(withModels)).not.toContain("vendor");
		const opened = agent?.calls("session/new") ?? [];
		expect(opened).toHaveLength(1);
		const params = opened[0]?.params as { cwd: string; mcpServers: unknown[] };
		expect(params.cwd).toBe(join(made.dataDir, "catalog-probe"));
		expect(params.mcpServers).toEqual([]);
		await until(() => (agent?.calls("session/delete") ?? []).length === 1);
		expect(agent?.calls("session/prompt")).toEqual([]);
		// A second report for any other reason carries the same catalog, never a new copy.
		made.companion.send({ v: 1, type: "settings", ...block(3, { model: "c" }) });
		await until(() => reports(made.companion).length > withModels.length + 1);
		const last = reports(made.companion).at(-1);
		expect(last?.models).toEqual(CATALOG);
	});

	it("closes the probe's session where the adapter cannot delete one", async () => {
		await assembled({
			features: [...SETTINGS_FEATURES, "instanceModels"],
			catalog: CATALOG,
			probeDelete: false,
		});
		await until(() => (agent?.calls("session/close") ?? []).length === 1);
		expect(agent?.calls("session/delete")).toEqual([]);
	});

	it("reports no catalog when the probe's open fails, and the plugin stays ready", async () => {
		const made = await assembled({
			features: [...SETTINGS_FEATURES, "instanceModels"],
			catalog: CATALOG,
			probeFails: true,
		});
		await until(() => (agent?.calls("session/new") ?? []).length === 1);
		await until(() => reports(made.companion).length > 0);
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(reports(made.companion).every((report) => report.models === undefined)).toBe(true);
		expect(made.companion.framesOf("ready")).toHaveLength(1);
	});

	it("🔴 never sends the catalog to a companion without instanceModels", async () => {
		const made = await assembled({ catalog: CATALOG });
		await until(() => (agent?.calls("session/new") ?? []).length === 1);
		await until(() => reports(made.companion).length > 0);
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(reports(made.companion).every((report) => report.models === undefined)).toBe(true);
	});
});

describe("a refresh of the model catalog (#3606), through the companion", () => {
	const CATALOG = [
		{ id: "model-a", efforts: ["low", "high"] },
		{ id: "model-b", efforts: ["low"] },
	];
	const REFRESH_FEATURES = [...SETTINGS_FEATURES, "instanceModels", "catalogRefresh"];

	function refreshes(companion: CompanionStandIn): unknown[] {
		return reports(companion).map((report) => report.catalogRefresh);
	}

	async function booted(features: readonly string[] = REFRESH_FEATURES) {
		const made = await assembled({ features, catalog: CATALOG });
		await until(() => reports(made.companion).some((report) => report.models !== undefined));
		await until(() => (agent?.calls("session/delete") ?? []).length === 1);
		return made;
	}

	it("carries an empty catalogRefresh before the first answer", async () => {
		const made = await booted();
		expect(refreshes(made.companion).every((value) => JSON.stringify(value) === "{}")).toBe(true);
	});

	it("🔴 answers a refresh with an UNCHANGED catalog: one report, one probe, no prompt, the same adapter", async () => {
		const made = await booted();
		const before = reports(made.companion).length;
		const pids = [...(agent?.pids ?? [])];
		const revision = made.plugin.settings.heldRevision;
		made.companion.send({ v: 1, type: "refresh", refreshId: 4 });
		await until(() => reports(made.companion).length > before);
		await made.plugin.settled();
		await new Promise((resolve) => setTimeout(resolve, 50));
		const after = reports(made.companion).slice(before);
		expect(after).toHaveLength(1);
		// This machine's own verdict: its catalog did not change.
		expect(after[0]?.catalogRefresh).toEqual({ answered: 4, changed: false });
		expect(after[0]?.models).toEqual(CATALOG);
		expect(agent?.calls("session/new")).toHaveLength(2);
		await until(() => (agent?.calls("session/delete") ?? []).length === 2);
		expect(agent?.calls("session/prompt")).toEqual([]);
		expect(agent?.pids).toEqual(pids);
		expect(new Set(agent?.received.map((record) => record.instance))).toEqual(new Set([0]));
		expect(made.starts).toHaveLength(1);
		expect(made.plugin.settings.heldRevision).toBe(revision);
		// A later report for any other reason keeps the answered id.
		made.companion.send({ v: 1, type: "settings", ...block(3, { model: "c" }) });
		await until(() => reports(made.companion).length > before + 1);
		expect(reports(made.companion).at(-1)?.catalogRefresh).toEqual({
			answered: 4,
			changed: false,
		});
	});

	it("reports a CHANGED catalog with the answered id, once", async () => {
		const made = await booted();
		const before = reports(made.companion).length;
		const changed = [{ id: "model-c", efforts: ["medium"] }];
		await agent?.behave("session/new", { result: { sessionId: "probe-2", models: changed } });
		made.companion.send({ v: 1, type: "refresh", refreshId: 1 });
		await until(() => reports(made.companion).length > before);
		await made.plugin.settled();
		await new Promise((resolve) => setTimeout(resolve, 50));
		const after = reports(made.companion).slice(before);
		expect(after).toHaveLength(1);
		expect(after[0]?.models).toEqual(changed);
		expect(after[0]?.catalogRefresh).toEqual({ answered: 1, changed: true });
	});

	it("answers a refresh whose probe fails, keeping the last catalog", async () => {
		const made = await booted();
		const before = reports(made.companion).length;
		await agent?.behave("session/new", { error: { code: -32603, message: "auth required" } });
		made.companion.send({ v: 1, type: "refresh", refreshId: 2 });
		await until(() => reports(made.companion).length > before);
		const last = reports(made.companion).at(-1);
		// The catalog it had stands: unchanged.
		expect(last?.catalogRefresh).toEqual({ answered: 2, changed: false });
		expect(last?.models).toEqual(CATALOG);
		expect(made.plugin.client.counts.get("catalogProbesFailed")).toBe(1);
	});

	it("ignores a stale id, and folds refreshes during one probe into one answer with the highest id", async () => {
		const made = await booted();
		const before = reports(made.companion).length;
		made.companion.send({ v: 1, type: "refresh", refreshId: 5 });
		made.companion.send({ v: 1, type: "refresh", refreshId: 6 });
		made.companion.send({ v: 1, type: "refresh", refreshId: 9 });
		await until(() => reports(made.companion).length > before);
		await made.plugin.settled();
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(refreshes(made.companion).slice(before)).toEqual([{ answered: 9, changed: false }]);
		expect(agent?.calls("session/new")).toHaveLength(2);
		// Stale: not above the answered id.
		made.companion.send({ v: 1, type: "refresh", refreshId: 9 });
		made.companion.send({ v: 1, type: "refresh", refreshId: 3 });
		await new Promise((resolve) => setTimeout(resolve, 100));
		await made.plugin.settled();
		expect(reports(made.companion)).toHaveLength(before + 1);
		expect(agent?.calls("session/new")).toHaveLength(2);
	});

	it("🔴 never carries catalogRefresh, and ignores a refresh, without the feature", async () => {
		const made = await booted([...SETTINGS_FEATURES, "instanceModels"]);
		const before = reports(made.companion).length;
		made.companion.send({ v: 1, type: "refresh", refreshId: 1 });
		await new Promise((resolve) => setTimeout(resolve, 100));
		await made.plugin.settled();
		expect(reports(made.companion)).toHaveLength(before);
		expect(reports(made.companion).every((report) => report.catalogRefresh === undefined)).toBe(
			true,
		);
		expect(agent?.calls("session/new")).toHaveLength(1);
		expect(made.plugin.wire.stats.ignoredFrames).toBe(1);
		expect(made.companion.framesOf("ready")).toHaveLength(1);
	});

	it("never carries catalogRefresh for a package that reads no catalog", async () => {
		const made = await assembled({ features: REFRESH_FEATURES });
		await until(() => reports(made.companion).length > 0);
		made.companion.send({ v: 1, type: "refresh", refreshId: 1 });
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(reports(made.companion).every((report) => report.catalogRefresh === undefined)).toBe(
			true,
		);
		expect(agent?.calls("session/new")).toEqual([]);
	});
});
