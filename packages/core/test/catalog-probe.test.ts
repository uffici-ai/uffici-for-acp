/**
 * The catalog probe (#3605) against the scripted agent: a `session/new` that answers only
 * after the probe's bound has passed still has its session released, so a slow adapter
 * leaves no conversation behind.
 */

import { afterEach, describe, expect, it } from "vitest";

import { CATALOG_PROBE_TIMEOUT_MS } from "../src/acp/client.ts";
import { AcpRig, until } from "./support/acp-rig.ts";

let rig: AcpRig | undefined;
afterEach(async () => {
	await rig?.stop();
	rig = undefined;
});

const CATALOG = [{ id: "model-a", efforts: ["low"] }];

describe("the catalog probe (#3605)", () => {
	it("🔴 deletes a session the adapter opens AFTER the probe gave up, and reports nothing from it", async () => {
		const reported: unknown[] = [];
		rig = await AcpRig.start({
			pkg: { modelCatalog: (answer) => (answer as { models?: typeof CATALOG }).models },
			client: { onCatalog: (models) => reported.push(models) },
			agentSetup: (agent) => {
				void agent.behave("initialize", {
					result: {
						protocolVersion: 1,
						agentCapabilities: {
							loadSession: true,
							sessionCapabilities: { resume: {}, close: {}, delete: {}, systemPrompt: {} },
							mcpCapabilities: { acp: true, http: true, sse: false },
						},
					},
				});
			},
		});
		const current = rig;
		await current.agent.behave("session/new", { manual: true });
		await current.agent.behave("session/delete", { result: {} });
		const probing = current.client.probeCatalog();
		await until(() => current.agent.calls("session/new").length === 1);
		current.wire.clock.advance(CATALOG_PROBE_TIMEOUT_MS + 1);
		await probing;
		expect(current.agent.calls("session/delete")).toHaveLength(0);
		// The adapter answers late: the session it opened is released at once.
		const id = current.agent.calls("session/new")[0]?.id;
		current.agent.send({ jsonrpc: "2.0", id, result: { sessionId: "late-1", models: CATALOG } });
		await until(() => current.agent.calls("session/delete").length === 1);
		expect(current.agent.calls("session/delete")[0]?.params).toEqual({ sessionId: "late-1" });
		expect(current.agent.calls("session/prompt")).toEqual([]);
		expect(reported).toEqual([]);
	});
});
