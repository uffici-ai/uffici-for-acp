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

/** The id a start runs: the settings' model when the table holds it, else the default. */
export function modelChoice(settings: CodexSettings): {
	readonly id: string;
	readonly fellBack: boolean;
} {
	const named = settings.model;
	return MODEL_TABLE.some((entry) => entry.id === named)
		? { id: named, fellBack: false }
		: { id: DEFAULT_MODEL_ID, fellBack: true };
}

/** 95% of the chosen model's window, floored: a margin kept below it. */
export function contextWindowFor(settings: CodexSettings): number {
	const { id } = modelChoice(settings);
	const entry = MODEL_TABLE.find((candidate) => candidate.id === id) as ModelEntry;
	return Math.floor(0.95 * entry.contextWindowTokens);
}
