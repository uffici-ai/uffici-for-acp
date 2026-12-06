/**
 * The hello's `contextBudgetTokens`, from the model's context window.
 *
 * A quarter of the window is the platform's share — the context and the opener —
 * and a tenth of that is held back because the platform counts tokens with its own
 * estimator, not the model's tokenizer. At least one token, and never past the
 * wire's bound. A window that cannot be read is never replaced by a guess: the
 * caller refuses to say hello instead.
 */
export const CONTEXT_BUDGET_RANGE = { min: 1, max: 10_000_000 } as const;

/** The share of the window the platform's content may take. */
export const PLATFORM_SHARE = 0.25;
/** What is kept back for the difference between the two token counts. */
export const TOKENIZER_DRIFT_MARGIN = 0.9;

export function contextBudgetTokens(windowTokens: number): number {
	if (!Number.isFinite(windowTokens) || windowTokens < CONTEXT_BUDGET_RANGE.min) {
		throw new RangeError("the context window is not a positive number of tokens");
	}
	return Math.min(
		CONTEXT_BUDGET_RANGE.max,
		Math.max(
			CONTEXT_BUDGET_RANGE.min,
			Math.floor(windowTokens * PLATFORM_SHARE * TOKENIZER_DRIFT_MARGIN),
		),
	);
}
