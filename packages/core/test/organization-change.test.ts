/**
 * The agent moved to another organization (#3427 requirement 13), through the
 * assembled plugin and a companion stand-in: the hello's `organizationId` against the
 * recorded `instance-organization.json`. A change clears the instance — its harness
 * sessions and its sign-in, through the package's `clearInstance`, only while the
 * adapter is stopped — before any brief is answered, records the new id only after
 * the clear succeeded, and leaves the instance waiting for a sign-in. No folder is
 * touched: the companion removes the working folders itself.
 */

import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createPlugin, type Plugin } from "../src/plugin.ts";
import {
	INSTANCE_ORGANIZATION_FILE,
	readInstanceOrganization,
} from "../src/sessions/organization.ts";
import { SESSION_MAP_FILE } from "../src/sessions/store.ts";
import { ScriptedAgent, until } from "./support/acp-rig.ts";
import { ALL_FEATURES } from "./support/client-rig.ts";
import { CompanionStandIn, golden } from "./support/companion-stand-in.ts";
import { FakeClock } from "./support/fake-clock.ts";
import { testPackage } from "./support/test-package.ts";

const OLD = "4f0c2a9e-1b3d-4e5f-8a6b-7c8d9e0f1a2b";
const NEW = "9a8b7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d";
/** The stand-in harness's sign-in and session store, in the instance home. */
const SIGN_IN = "sign-in.stand-in";
const STORE = "sessions.stand-in";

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

interface Options {
	/** A directory where the record's temporary file goes: every record write fails. */
	readonly blockRecord?: boolean;
	/** The hello's `organizationId`; absent when undefined. */
	readonly organizationId?: string;
	/** `instance-organization.json` before the start. */
	readonly recorded?: string;
	/** How many times `clearInstance` throws before it succeeds. */
	readonly failures?: number;
	readonly clock?: FakeClock;
}

async function assembled(options: Options) {
	agent = await ScriptedAgent.start();
	void agent.behave("initialize", {
		result: {
			protocolVersion: 1,
			agentCapabilities: {
				loadSession: true,
				sessionCapabilities: { resume: {}, close: {}, systemPrompt: {} },
				mcpCapabilities: { acp: true, http: true, sse: false },
			},
		},
	});
	const command = agent.command();
	// Read again at every connection: a test moves the organization between two.
	const hello: Record<string, unknown> = {
		...golden("hello-companion"),
		features: [...ALL_FEATURES],
		...(options.organizationId === undefined ? {} : { organizationId: options.organizationId }),
	};
	standIn = await CompanionStandIn.start({
		hello,
		respond: (frame, reply) => {
			if (frame.type !== "call") return;
			reply({ v: 1, type: "result", callId: frame.callId, payload: {} });
		},
	});
	const env = standIn.env();
	const dataDir = env.UFFICI_PLUGIN_DATA as string;
	const home = env.UFFICI_INSTANCE_HOME as string;
	mkdirSync(dataDir, { recursive: true });
	mkdirSync(home, { recursive: true });
	writeFileSync(join(home, SIGN_IN), "stand-in");
	writeFileSync(join(home, STORE), "stand-in");
	writeFileSync(
		join(dataDir, SESSION_MAP_FILE),
		JSON.stringify({
			sessions: { c1: { sessionId: "s-1" }, c2: { sessionId: "s-2" } },
			owed: ["s-0"],
		}),
	);
	if (options.blockRecord === true) {
		mkdirSync(join(dataDir, `${INSTANCE_ORGANIZATION_FILE}.tmp`, "held"), { recursive: true });
	}
	if (options.recorded !== undefined) {
		writeFileSync(
			join(dataDir, INSTANCE_ORGANIZATION_FILE),
			JSON.stringify({ organizationId: options.recorded }),
		);
	}
	const logDir = mkdtempSync(join(tmpdir(), "organization-log-"));
	const logFile = join(logDir, "plugin.log");
	const clears: { adapterRunning: boolean }[] = [];
	const starts: number[] = [];
	let failures = options.failures ?? 0;
	const pkg = testPackage({
		start: async () => {
			starts.push(1);
			return command;
		},
		turnLimitMs: () => 300_000,
		// The stand-in harness: signed in while its sign-in file is there.
		signInState: async () => (existsSync(join(home, SIGN_IN)) ? "unknown" : "not_signed_in"),
		clearInstance: async (instance) => {
			clears.push({ adapterRunning: plugin?.client.adapterRunning ?? false });
			if (failures > 0) {
				failures -= 1;
				throw new Error("stand-in refused");
			}
			rmSync(join(instance.home, SIGN_IN), { force: true });
			rmSync(join(instance.home, STORE), { force: true });
		},
	});
	plugin = createPlugin(pkg, {
		env: { ...env, PATH: "/usr/bin:/bin" },
		stderr: () => {},
		signals: new EventEmitter() as unknown as Pick<NodeJS.Process, "on" | "off">,
		logFile,
		...(options.clock === undefined ? {} : { clock: options.clock }),
	});
	void plugin.run();
	const companion = standIn;
	await until(() => companion.greeted, 10_000);
	await plugin.settled();
	const logs = () =>
		existsSync(logFile)
			? readFileSync(logFile, "utf8")
					.split("\n")
					.filter((line) => line !== "")
					.map((line) => JSON.parse(line) as Record<string, unknown>)
			: [];
	return { plugin, companion, dataDir, home, clears, starts, logs, hello };
}

function statuses(companion: CompanionStandIn): Record<string, unknown>[] {
	return companion
		.framesOf("call")
		.filter((frame) => frame.op === "status.report")
		.map((frame) => frame.payload as Record<string, unknown>);
}

function ops(companion: CompanionStandIn): unknown[] {
	return companion.framesOf("call").map((frame) => frame.op);
}

describe("the organization the instance was used under", () => {
	it("clears the instance before any brief when the organization changed, then waits for a sign-in", async () => {
		const made = await assembled({ organizationId: NEW, recorded: OLD });
		await until(() => statuses(made.companion).some((s) => s.reason === "sign_in_required"));
		// The clear ran once, with the adapter stopped, and removed the stand-in's files.
		expect(made.clears).toEqual([{ adapterRunning: false }]);
		expect(existsSync(join(made.home, SIGN_IN))).toBe(false);
		expect(existsSync(join(made.home, STORE))).toBe(false);
		// The adapter never started, and nothing says ready.
		expect(made.starts).toEqual([]);
		expect(made.companion.framesOf("ready")).toEqual([]);
		// The record names the new organization; every session and owed removal is gone.
		expect(readInstanceOrganization(made.dataDir)).toBe(NEW);
		expect(JSON.parse(readFileSync(join(made.dataDir, SESSION_MAP_FILE), "utf8"))).toEqual({
			sessions: {},
			owed: [],
		});
		// No folder op: the companion removes the working folders.
		expect(ops(made.companion)).not.toContain("files.remove_folder");
		const cleared = made.logs().filter((line) => line.message === "reconcile.instance_cleared");
		expect(cleared).toHaveLength(1);
		expect(cleared[0]?.attrs).toEqual({ event: "reconcile.instance_cleared", sessions: 2 });
		expect(JSON.stringify(made.logs())).not.toContain(NEW);
	});

	it("records the first organization it sees and removes nothing", async () => {
		const made = await assembled({ organizationId: NEW });
		await until(() => made.companion.framesOf("ready").length === 1, 10_000);
		expect(made.clears).toEqual([]);
		expect(readInstanceOrganization(made.dataDir)).toBe(NEW);
		expect(existsSync(join(made.home, SIGN_IN))).toBe(true);
	});

	it("changes nothing for the same organization or a hello without one", async () => {
		const same = await assembled({ organizationId: OLD, recorded: OLD });
		await until(() => same.companion.framesOf("ready").length === 1, 10_000);
		expect(same.clears).toEqual([]);
		await plugin?.wire.close();
		await agent?.stop();
		await standIn?.stop();
		const none = await assembled({ recorded: OLD });
		await until(() => none.companion.framesOf("ready").length === 1, 10_000);
		expect(none.clears).toEqual([]);
		expect(readInstanceOrganization(none.dataDir)).toBe(OLD);
		expect(existsSync(join(none.home, SIGN_IN))).toBe(true);
	});

	it("clears a running instance when a later hello names another organization", async () => {
		const made = await assembled({ organizationId: OLD, recorded: OLD });
		await until(() => made.companion.framesOf("ready").length === 1, 10_000);
		expect(made.starts).toHaveLength(1);
		made.hello.organizationId = NEW;
		made.companion.drop();
		await until(() => readInstanceOrganization(made.dataDir) === NEW, 10_000);
		await until(() => statuses(made.companion).some((s) => s.reason === "sign_in_required"));
		// The running adapter was stopped first, and is not started again before a sign-in.
		expect(made.clears).toEqual([{ adapterRunning: false }]);
		expect(made.starts).toHaveLength(1);
		expect(existsSync(join(made.home, SIGN_IN))).toBe(false);
		expect(ops(made.companion)).not.toContain("files.remove_folder");
	});

	it("keeps the old id and answers nothing while the clear fails, and tries again a minute later", async () => {
		const clock = new FakeClock();
		const made = await assembled({ organizationId: NEW, recorded: OLD, failures: 1, clock });
		await until(() => statuses(made.companion).some((s) => s.reason === "drift"));
		expect(made.clears).toHaveLength(1);
		expect(readInstanceOrganization(made.dataDir)).toBe(OLD);
		expect(existsSync(join(made.home, SIGN_IN))).toBe(true);
		expect(made.starts).toEqual([]);
		expect(made.companion.framesOf("ready")).toEqual([]);
		expect(made.logs().some((line) => line.message === "reconcile.instance_clear_failed")).toBe(
			true,
		);
		clock.advance(60_000);
		await until(() => readInstanceOrganization(made.dataDir) === NEW);
		await until(() => statuses(made.companion).some((s) => s.reason === "sign_in_required"));
		expect(made.clears).toEqual([{ adapterRunning: false }, { adapterRunning: false }]);
		expect(existsSync(join(made.home, SIGN_IN))).toBe(false);
		expect(made.starts).toEqual([]);
	});

	it("hears a first record it cannot write, and still answers", async () => {
		const made = await assembled({ organizationId: NEW, blockRecord: true });
		await until(() => made.companion.framesOf("ready").length === 1, 10_000);
		expect(readInstanceOrganization(made.dataDir)).toBeUndefined();
		const failed = made
			.logs()
			.filter((line) => line.message === "reconcile.organization_record_failed");
		expect(failed).toHaveLength(1);
		expect(failed[0]?.attrs).toEqual({
			event: "reconcile.organization_record_failed",
			errorName: "Error",
		});
	});

	it("hears a record it cannot write after the clear, never throwing out of the hello", async () => {
		const made = await assembled({ organizationId: NEW, recorded: OLD, blockRecord: true });
		await until(() =>
			made.logs().some((line) => line.message === "reconcile.organization_change_failed"),
		);
		expect(made.clears).toEqual([{ adapterRunning: false }]);
		expect(readInstanceOrganization(made.dataDir)).toBe(OLD);
		expect(made.logs().some((line) => line.message === "reconcile.instance_cleared")).toBe(false);
		await until(() => statuses(made.companion).length > 0);
	});
});
