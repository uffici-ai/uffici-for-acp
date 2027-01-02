/** The entry says hello to the companion and exits by how the connection ended. */

import { writeFileSync } from "node:fs";

import { afterEach, describe, expect, it, vi } from "vitest";

import { EXIT, instanceFrom, runEntry, wireAddress } from "../src/entry.ts";
import { CompanionStandIn, FIXTURE_TOKEN, golden } from "./support/companion-stand-in.ts";
import { testPackage } from "./support/test-package.ts";

let standIn: CompanionStandIn | undefined;
afterEach(async () => {
	await standIn?.stop();
	standIn = undefined;
});

function capture(): { lines: string[]; say: (line: string) => void } {
	const lines: string[] = [];
	return { lines, say: (line) => lines.push(line) };
}

describe("runEntry", () => {
	it("completes a hello against the stand-in and exits zero on its clean close", async () => {
		standIn = await CompanionStandIn.start();
		const { lines, say } = capture();
		const code = await runEntry(testPackage(), { env: standIn.env(), stderr: say });
		expect(code).toBe(EXIT.clean);
		expect(lines).toEqual([]);
		expect(standIn.received.map((frame) => frame.disposition)).toEqual(["valid"]);
		const hello = standIn.frames()[0] as Record<string, unknown>;
		expect(hello).toEqual({
			v: 1,
			type: "hello",
			harness: "testkit",
			harnessVersion: "1.2.3",
			pluginVersion: "0.0.0",
			token: FIXTURE_TOKEN,
			contextBudgetTokens: 45_000,
			processId: hello.processId,
			capabilities: {
				conversationFolders: true,
				prefetchAttachments: { maxBytes: 26_214_400 },
				harnessSettings: {},
				brainRecall: true,
			},
			// No adapter version and no model from the test package: an empty `instance`.
			instance: {},
		});
		expect(hello.processId).toMatch(/^[0-9a-f]{32}$/);
	});

	it("ignores frames after the hellos and still exits zero on a normal close", async () => {
		standIn = await CompanionStandIn.start({
			hello: golden("hello-companion-with-features"),
			script: [{ send: golden("cancel-stopped") }, { close: { code: 1000, reason: "" } }],
		});
		const code = await runEntry(testPackage(), { env: standIn.env(), stderr: () => {} });
		expect(code).toBe(EXIT.clean);
	});

	it("exits non-zero with one line when UFFICI_WIRE_SOCKET is unset", async () => {
		const { lines, say } = capture();
		const code = await runEntry(testPackage(), { env: {}, stderr: say });
		expect(code).toBe(EXIT.misconfigured);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("UFFICI_WIRE_SOCKET");
	});

	it("exits non-zero with one line, never the token, when the token file is missing or empty", async () => {
		standIn = await CompanionStandIn.start();
		const env = standIn.env();
		for (const broken of [
			{ ...env, UFFICI_WIRE_TOKEN_FILE: undefined },
			{ ...env, UFFICI_WIRE_TOKEN_FILE: `${env.UFFICI_WIRE_TOKEN_FILE}.absent` },
		]) {
			const { lines, say } = capture();
			expect(await runEntry(testPackage(), { env: broken, stderr: say })).toBe(EXIT.misconfigured);
			expect(lines).toHaveLength(1);
			expect(lines[0]).toContain("UFFICI_WIRE_TOKEN_FILE");
		}
		writeFileSync(env.UFFICI_WIRE_TOKEN_FILE as string, "\n");
		const { lines, say } = capture();
		expect(await runEntry(testPackage(), { env, stderr: say })).toBe(EXIT.misconfigured);
		expect(lines.join("\n")).not.toContain(FIXTURE_TOKEN);
	});

	it("exits non-zero, naming the reason and never the token, when the companion refuses it", async () => {
		standIn = await CompanionStandIn.start({ token: "another-token-that-is-long-enough-000000" });
		writeFileSync(standIn.tokenFile, FIXTURE_TOKEN);
		const { lines, say } = capture();
		const code = await runEntry(testPackage(), { env: standIn.env(), stderr: say });
		expect(code).toBe(EXIT.failed);
		expect(lines).toEqual(["uffici plugin: the companion closed the connection (unauthorized)"]);
	});

	it("exits non-zero when the companion answers with something other than its hello", async () => {
		standIn = await CompanionStandIn.start({ hello: golden("ready") });
		const { lines, say } = capture();
		expect(await runEntry(testPackage(), { env: standIn.env(), stderr: say })).toBe(EXIT.failed);
		expect(lines).toEqual(["uffici plugin: the companion did not answer with its hello"]);
	});

	it.each([
		["a frame that is not JSON", "not json"],
		["a JSON value that is not an object", "[1]"],
		["a binary frame", Buffer.from("{}")],
	])("exits non-zero when the companion answers with %s", async (_what, hello) => {
		standIn = await CompanionStandIn.start({ hello });
		const { lines, say } = capture();
		expect(await runEntry(testPackage(), { env: standIn.env(), stderr: say })).toBe(EXIT.failed);
		expect(lines).toEqual(["uffici plugin: the companion did not answer with its hello"]);
	});

	it("writes its one line to standard error by default", async () => {
		const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		try {
			expect(await runEntry(testPackage(), { env: {} })).toBe(EXIT.misconfigured);
			expect(write).toHaveBeenCalledTimes(1);
			expect(String(write.mock.calls[0]?.[0])).toMatch(/UFFICI_WIRE_SOCKET is not set.*\n$/);
		} finally {
			write.mockRestore();
		}
	});

	it("sends no hello, one line, when the harness version cannot be read", async () => {
		standIn = await CompanionStandIn.start();
		const pkg = testPackage({
			versions: () => Promise.reject("a string, not an Error"),
		});
		const { lines, say } = capture();
		expect(await runEntry(pkg, { env: standIn.env(), stderr: say })).toBe(EXIT.failed);
		expect(lines).toEqual(["uffici plugin: no hello was sent: the harness version cannot be read"]);
	});

	it("exits non-zero when nothing listens on the socket", async () => {
		standIn = await CompanionStandIn.start();
		const env = { ...standIn.env(), UFFICI_WIRE_SOCKET: `${standIn.socketPath}.absent` };
		const { lines, say } = capture();
		expect(await runEntry(testPackage(), { env, stderr: say })).toBe(EXIT.failed);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toMatch(/^uffici plugin: the connection to the companion failed/);
	});

	it("exits non-zero when the package cannot give its context window", async () => {
		standIn = await CompanionStandIn.start();
		const pkg = testPackage({
			contextWindowTokens: async () => {
				throw new Error("unavailable");
			},
		});
		const { lines, say } = capture();
		expect(await runEntry(pkg, { env: standIn.env(), stderr: say })).toBe(EXIT.failed);
		expect(lines).toEqual(["uffici plugin: no hello was sent: the context window cannot be read"]);
		expect(standIn.received).toEqual([]);
	});

	it("reads the instance from the companion's variables", () => {
		expect(instanceFrom({ UFFICI_INSTANCE_HOME: "/i", UFFICI_PLUGIN_DATA: "/d" })).toEqual({
			home: "/i",
			dataDir: "/d",
			machine: {},
		});
		expect(instanceFrom({})).toEqual({ home: "", dataDir: "", machine: {} });
		expect(wireAddress("/tmp/s.sock")).toBe("ws+unix:///tmp/s.sock:/v1/ring");
	});
});
