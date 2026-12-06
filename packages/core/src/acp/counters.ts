/** Counters: closed names and integers only, carried by the two log lines of #3258 requirement 25. */

/** A label from an adapter's own string: kept when it is plain, `other` when it is not. */
export const LABEL_PATTERN = /^[A-Za-z0-9_/$.-]{1,64}$/;

export function labelOf(value: unknown): string {
	return typeof value === "string" && LABEL_PATTERN.test(value) ? value : "other";
}

export class Counters {
	private readonly values = new Map<string, number>();

	add(name: string, count = 1): void {
		if (count <= 0) return;
		this.values.set(name, (this.values.get(name) ?? 0) + count);
	}

	get(name: string): number {
		return this.values.get(name) ?? 0;
	}

	get empty(): boolean {
		return this.values.size === 0;
	}

	/** Every non-zero counter, as log attributes. */
	attrs(): Record<string, number> {
		return Object.fromEntries(this.values);
	}

	clear(): void {
		this.values.clear();
	}
}

/** What one request's turn counted, for its `request_closed` line. */
export interface TurnStats {
	opens: number;
	prompts: number;
	modeConfirmed: number;
	folderEntriesRemoved: number;
	readonly counters: Counters;
}

export function newTurnStats(): TurnStats {
	return {
		opens: 0,
		prompts: 0,
		modeConfirmed: 0,
		folderEntriesRemoved: 0,
		counters: new Counters(),
	};
}
