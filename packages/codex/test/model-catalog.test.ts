/**
 * The adapter's live model catalog (#3605): the fold over a session answer, and the
 * model and effort checked against the catalog once one was read — never the fixed list.
 */

import { describe, expect, it } from "vitest";

import { DEFAULT_SETTINGS } from "../src/config.ts";
import { contextWindowFor, foldModelCatalog, MODEL_TABLE, modelChoice } from "../src/model.ts";
import { alignSessionOptions } from "../src/settings.ts";

/** An answer shaped as the pinned adapter's: a display name and a description per entry. */
function answer(entries: string[]): unknown {
	return {
		sessionId: "s",
		models: {
			currentModelId: entries[0],
			availableModels: entries.map((modelId) => ({
				modelId,
				name: `Name of ${modelId}`,
				description: "the vendor's words",
			})),
		},
	};
}

describe("foldModelCatalog", () => {
	it("folds <id>[<effort>] into ids and efforts, in the adapter's order, reading nothing else", () => {
		const folded = foldModelCatalog(
			answer([
				"gpt-6.2-sol[low]",
				"gpt-6.2-sol[ultra]",
				"gpt-6-luna[low]",
				"gpt-6-luna[max]",
				"gpt-6.2-sol[low]",
				"plain-model",
			]),
		);
		expect(folded).toEqual([
			{ id: "gpt-6.2-sol", efforts: ["low", "ultra"] },
			{ id: "gpt-6-luna", efforts: ["low", "max"] },
			{ id: "plain-model", efforts: [] },
		]);
		expect(JSON.stringify(folded)).not.toMatch(/Name of|vendor/);
	});

	it("answers undefined for an answer with no catalog, and skips entries with no id", () => {
		for (const none of [null, "x", {}, { models: null }, { models: { availableModels: "x" } }]) {
			expect(foldModelCatalog(none)).toBeUndefined();
		}
		expect(foldModelCatalog({ models: { availableModels: [{ modelId: "" }, null, {}] } })).toBe(
			undefined,
		);
	});
});

describe("the model, checked against the live catalog (requirement 10)", () => {
	const scripted = () => {
		const sent: { configId: string; value: string }[] = [];
		let current = [
			{ id: "model", currentValue: "gpt-6.2-sol" },
			{ id: "reasoning_effort", currentValue: "low" },
		];
		return {
			sent,
			session: {
				sessionId: "s",
				get modeState() {
					return { modes: null, configOptions: current };
				},
				send: async (_method: string, params: Record<string, unknown>) => {
					const { configId, value } = params as { configId: string; value: string };
					sent.push({ configId, value });
					current = current.map((option) =>
						option.id === configId ? { ...option, currentValue: value } : option,
					);
					return { configOptions: current };
				},
			},
		};
	};

	it("takes a model the catalog offers though the fixed list never named it", async () => {
		const catalog = [{ id: "gpt-7-nova", efforts: ["low", "high"] }];
		expect(MODEL_TABLE.some((entry) => entry.id === "gpt-7-nova")).toBe(false);
		const settings = { ...DEFAULT_SETTINGS, model: "gpt-7-nova", reasoningEffort: "high" };
		expect(modelChoice(settings, catalog)).toEqual({ id: "gpt-7-nova", fellBack: false });
		expect(modelChoice(settings)).toEqual({ id: "gpt-6.2-sol", fellBack: true });
		const { session, sent } = scripted();
		const alignment = await alignSessionOptions(session, settings, "gpt-7-nova", catalog);
		expect(sent).toEqual([
			{ configId: "model", value: "gpt-7-nova" },
			{ configId: "reasoning_effort", value: "high" },
		]);
		expect(alignment.model).toEqual({ state: "in_force", value: "gpt-7-nova" });
		// A window the table does not record is its smallest, never an invented one.
		expect(contextWindowFor(settings, catalog)).toBe(Math.floor(0.95 * 272_000));
	});

	it("🔴 refuses a fixed-list model the catalog no longer offers, and an effort its model lacks", async () => {
		const catalog = [
			{ id: "gpt-6.2-sol", efforts: ["low", "medium"] },
			{ id: "gpt-6-luna", efforts: ["low"] },
		];
		const gone = { ...DEFAULT_SETTINGS, model: "gpt-5.5" };
		const first = await alignSessionOptions(scripted().session, gone, "gpt-5.5", catalog);
		expect(first.model).toEqual({ state: "refused", reason: "not_offered", value: "gpt-6.2-sol" });
		const lacking = { ...DEFAULT_SETTINGS, model: "gpt-6-luna", reasoningEffort: "ultra" };
		const second = await alignSessionOptions(scripted().session, lacking, "gpt-6-luna", catalog);
		expect(second.model).toEqual({ state: "in_force", value: "gpt-6-luna" });
		expect(second.reasoningEffort).toEqual({
			state: "refused",
			reason: "not_offered",
			value: "low",
		});
	});
});
