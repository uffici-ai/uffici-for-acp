/**
 * The model (#3387 requirements 7 to 9): the ids #3290 recorded with Codex's declared
 * window, and the window the package reports, kept 5% below it.
 */

import { type CodexSettings, DEFAULT_MODEL_ID } from "./config.ts";

export interface ModelEntry {
	readonly id: string;
	readonly contextWindowTokens: number;
	readonly reasoningEfforts: readonly string[];
}

const SIX = ["low", "medium", "high", "xhigh", "max", "ultra"] as const;
const FIVE = ["low", "medium", "high", "xhigh", "max"] as const;

/** #3290's `modelCatalog`: each id's declared `context_window` and recorded efforts. */
export const MODEL_TABLE: readonly ModelEntry[] = [
	{ id: "gpt-6.2-sol", contextWindowTokens: 500_000, reasoningEfforts: SIX },
	{ id: "gpt-6.2-astra", contextWindowTokens: 272_000, reasoningEfforts: SIX },
	{ id: "gpt-6.1-terra", contextWindowTokens: 500_000, reasoningEfforts: SIX },
	{ id: "gpt-6.1-sol", contextWindowTokens: 500_000, reasoningEfforts: SIX },
	{ id: "gpt-6-astra", contextWindowTokens: 272_000, reasoningEfforts: SIX },
	{ id: "gpt-6-sol", contextWindowTokens: 272_000, reasoningEfforts: SIX },
	{ id: "gpt-6-luna", contextWindowTokens: 272_000, reasoningEfforts: FIVE },
	{ id: "gpt-5.6-sol", contextWindowTokens: 272_000, reasoningEfforts: SIX },
	{ id: "gpt-5.6-terra", contextWindowTokens: 272_000, reasoningEfforts: SIX },
	{ id: "gpt-5.6-luna", contextWindowTokens: 272_000, reasoningEfforts: FIVE },
	{
		id: "gpt-5.5",
		contextWindowTokens: 272_000,
		reasoningEfforts: ["low", "medium", "high", "xhigh"],
	},
];

/** One model of the adapter's live catalog (#3605): its id and its efforts, in its order. */
export interface CatalogModel {
	readonly id: string;
	readonly efforts: readonly string[];
}

/** An `availableModels` entry's `modelId`: `<id>[<effort>]`. */
const MODEL_ENTRY = /^(.+)\[([a-z]{1,16})\]$/;

/**
 * The adapter's own catalog, read from a session answer's `models.availableModels`
 * (#3605): each `<id>[<effort>]` entry folded into `{id, efforts}`, in the adapter's
 * order. Only the `modelId` is read — never a `name`, a `description` or any other text.
 * `undefined` when the answer carries no catalog.
 */
export function foldModelCatalog(answer: unknown): CatalogModel[] | undefined {
	if (typeof answer !== "object" || answer === null) return undefined;
	const models = (answer as { models?: unknown }).models;
	if (typeof models !== "object" || models === null) return undefined;
	const available = (models as { availableModels?: unknown }).availableModels;
	if (!Array.isArray(available)) return undefined;
	const folded: { id: string; efforts: string[] }[] = [];
	for (const entry of available) {
		const modelId = (entry as { modelId?: unknown } | null)?.modelId;
		if (typeof modelId !== "string" || modelId === "") continue;
		const match = MODEL_ENTRY.exec(modelId);
		const id = match?.[1] ?? modelId;
		let model = folded.find((candidate) => candidate.id === id);
		if (model === undefined) {
			model = { id, efforts: [] };
			folded.push(model);
		}
		const effort = match?.[2];
		if (effort !== undefined && !model.efforts.includes(effort)) model.efforts.push(effort);
	}
	return folded.length === 0 ? undefined : folded;
}

/** Whether the model is known: in the live catalog once one was read, else in the table. */
export function modelKnown(id: string, catalog?: readonly CatalogModel[]): boolean {
	return catalog === undefined
		? MODEL_TABLE.some((entry) => entry.id === id)
		: catalog.some((entry) => entry.id === id);
}

/** A model's efforts: the live catalog's once one was read, else the table's. */
export function modelEfforts(id: string, catalog?: readonly CatalogModel[]): readonly string[] {
	if (catalog !== undefined) return catalog.find((entry) => entry.id === id)?.efforts ?? [];
	return MODEL_TABLE.find((entry) => entry.id === id)?.reasoningEfforts ?? [];
}

/**
 * The id a start runs: the settings' model when it is known (the live catalog's, else the
 * table's — #3605 requirement 10), else the default.
 */
export function modelChoice(
	settings: CodexSettings,
	catalog?: readonly CatalogModel[],
): {
	readonly id: string;
	readonly fellBack: boolean;
} {
	const named = settings.model;
	return modelKnown(named, catalog)
		? { id: named, fellBack: false }
		: { id: DEFAULT_MODEL_ID, fellBack: true };
}

/** The smallest window the table records: the margin taken for a model it does not hold. */
const SMALLEST_WINDOW = Math.min(...MODEL_TABLE.map((entry) => entry.contextWindowTokens));

/**
 * 95% of the chosen model's window, floored: a margin kept below it. A catalog model the
 * table does not hold takes the smallest window the table records — never an invented one.
 */
export function contextWindowFor(
	settings: CodexSettings,
	catalog?: readonly CatalogModel[],
): number {
	const { id } = modelChoice(settings, catalog);
	const entry = MODEL_TABLE.find((candidate) => candidate.id === id);
	return Math.floor(0.95 * (entry?.contextWindowTokens ?? SMALLEST_WINDOW));
}
