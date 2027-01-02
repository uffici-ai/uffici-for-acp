/** The plugin's hello: what the package reports, bounded, never gated on the companion. */

import { describe, expect, it } from "vitest";

import {
	boundDrift,
	HelloUnavailable,
	helloFacts,
	newProcessId,
	pluginHello,
} from "../src/wire/hello.ts";
import { testPackage } from "./support/test-package.ts";
import { disposition } from "./support/wire-contract.ts";

const instance = { home: "/i", dataDir: "/d", machine: {} };
const TOKEN = "a-token-long-enough-for-the-schema-00000000";

describe("the plugin's hello", () => {
	it("carries every fact, the capabilities, the support range and the drift, and validates", async () => {
		const pkg = testPackage({
			versions: async () => ({ harness: "0.9.1", lockedHarness: "0.9.0" }),
			contextWindowTokens: async () => 272_000,
		});
		const facts = await helloFacts(pkg, instance, {
			pluginVersion: "1.0.0",
			processId: newProcessId(),
			drift: { mcpServers: ["a", "a", "", "b".repeat(80)], localMemory: [] },
		});
		const hello = pluginHello(facts, TOKEN);
		expect(hello).toMatchObject({
			harness: "testkit",
			harnessVersion: "0.9.1",
			contextBudgetTokens: 61_200,
			capabilities: {
				conversationFolders: true,
				prefetchAttachments: { maxBytes: 26_214_400 },
				brainRecall: true,
			},
			harnessSupport: { range: "=0.9.0", supported: false },
			drift: { mcpServers: ["a", "b".repeat(64)], localMemory: [] },
		});
		expect(disposition(JSON.stringify(hello))).toBe("valid");
	});

	it("names an unreadable context window or harness version, and invents no budget", async () => {
		for (const contextWindowTokens of [
			async () => {
				throw new Error("x");
			},
			async () => 0,
			async () => Number.NaN,
		]) {
			await expect(
				helloFacts(testPackage({ contextWindowTokens }), instance, {
					pluginVersion: "1",
					processId: "p",
				}),
			).rejects.toEqual(new HelloUnavailable("the context window"));
		}
		await expect(
			helloFacts(testPackage({ versions: () => Promise.reject("no") }), instance, {
				pluginVersion: "1",
				processId: "p",
			}),
		).rejects.toMatchObject({ missing: "the harness version", name: "HelloUnavailable" });
	});

	it("reads an empty harness version as unknown, and bounds drift to its slots", async () => {
		const facts = await helloFacts(
			testPackage({ versions: async () => ({ harness: "" }) }),
			instance,
			{
				pluginVersion: "1",
				processId: "p",
			},
		);
		expect(facts.harnessVersion).toBe("unknown");
		expect(facts.harnessSupport).toBeUndefined();
		expect(boundDrift(undefined)).toBeUndefined();
		expect(boundDrift({})).toBeUndefined();
		expect(
			boundDrift({ localMemory: Array.from({ length: 20 }, (_, i) => `m${i}`) })?.localMemory,
		).toHaveLength(8);
		expect(newProcessId()).not.toBe(newProcessId());
	});

	it("🔴 carries an instance's drift as codes only: a path or another shape never reaches the wire (#3421)", async () => {
		const facts = await helloFacts(testPackage({}), instance, {
			pluginVersion: "1.0.0",
			processId: newProcessId(),
			drift: {
				instance: ["config_hash", "permission_request", "home/config.toml", "X", "config_hash"],
			},
		});
		expect(facts.drift).toEqual({ instance: ["config_hash", "permission_request"] });
		expect(disposition(JSON.stringify(pluginHello(facts, TOKEN)))).toBe("valid");
		expect(
			boundDrift({ instance: Array.from({ length: 20 }, (_, i) => `k${i}`) })?.instance,
		).toHaveLength(16);
	});
});
