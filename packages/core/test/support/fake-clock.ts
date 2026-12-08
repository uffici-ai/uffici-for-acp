/** A monotonic clock the test moves by hand; timers fire in time order as it moves. */

import type { Clock } from "../../src/wire/client.ts";

interface Timer {
	readonly id: number;
	readonly at: number;
	readonly callback: () => void;
}

export class FakeClock implements Clock {
	private time = 0;
	private next = 1;
	private timers: Timer[] = [];

	now(): number {
		return this.time;
	}

	setTimeout(callback: () => void, ms: number): unknown {
		const timer = { id: this.next++, at: this.time + Math.max(0, ms), callback };
		this.timers.push(timer);
		return timer.id;
	}

	clearTimeout(handle: unknown): void {
		this.timers = this.timers.filter((timer) => timer.id !== handle);
	}

	/** Timers waiting now. */
	get pending(): number {
		return this.timers.length;
	}

	/** Moves the clock by `ms`, firing every timer that falls due on the way, in order. */
	advance(ms: number): void {
		const end = this.time + ms;
		for (;;) {
			const due = this.timers
				.filter((timer) => timer.at <= end)
				.sort((a, b) => a.at - b.at || a.id - b.id)[0];
			if (due === undefined) break;
			this.timers = this.timers.filter((timer) => timer.id !== due.id);
			this.time = due.at;
			due.callback();
		}
		this.time = end;
	}
}
