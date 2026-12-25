/**
 * The one restart path (#3258 requirement 29) and the settings a start reads.
 *
 * Concurrent calls share ONE restart: a call made while another waits for the
 * prompts in flight joins it, its `whileStopped` work queued after the earlier
 * calls'; a call made once the restart is stopping or starting is served by the next.
 */

import type { NotReadyReason } from "../harness-package.ts";

/** The settings a start builds from (#3431 registers the one implementer). */
export interface SettingsHolder {
	/** Read at every start: the block to run, held to the local policy again (#3687). */
	forStart(): Record<string, unknown>;
	persistKept(): Promise<void>;
}

/** With none registered: `{}` and nothing kept. */
export const NO_SETTINGS: SettingsHolder = {
	forStart: () => ({}),
	persistKept: async () => {},
};

export interface RestartOptions {
	readonly boundMs: number;
	readonly whileStopped?: () => Promise<void>;
	readonly holdReason?: "settings";
	readonly killProcessGroup?: boolean;
}

export type StartResult =
	| { readonly started: true }
	| { readonly started: false; readonly reason?: NotReadyReason };

export interface RestartHooks {
	/** Holds new session opens; answers the function that releases them. */
	holdOpens(reason: "settings" | undefined): () => void;
	/** Resolves when no prompt is in flight, or at `boundMs`, answering whether it was the bound. */
	waitForPrompts(boundMs: number): Promise<boolean>;
	/** Ends every turn still open, through `endTurn`, with the deadline row. */
	endOpenTurns(): Promise<void>;
	stop(killProcessGroup: boolean): Promise<void>;
	start(): Promise<StartResult>;
	/** A `whileStopped` callback threw: its error's name, never its message. */
	callbackFailed(errorName: string): void;
}

interface Batch {
	readonly callbacks: (() => Promise<void>)[];
	boundMs: number;
	holdReason: "settings" | undefined;
	killProcessGroup: boolean;
	readonly result: Promise<StartResult>;
	resolve(result: StartResult): void;
	/** Whether the batch still takes joiners. */
	open: boolean;
}

export class RestartCoordinator {
	private waiting: Batch | undefined;
	private running: Promise<unknown> = Promise.resolve();

	constructor(private readonly hooks: RestartHooks) {}

	/** Whether a restart is waiting, stopping or starting. */
	get active(): boolean {
		return this.waiting !== undefined || this.busy;
	}

	private busy = false;

	restart(options: RestartOptions): Promise<StartResult> {
		const batch = this.waiting;
		if (batch?.open) {
			if (options.whileStopped !== undefined) batch.callbacks.push(options.whileStopped);
			batch.boundMs = Math.min(batch.boundMs, options.boundMs);
			if (options.holdReason === "settings") batch.holdReason = "settings";
			if (options.killProcessGroup === true) batch.killProcessGroup = true;
			return batch.result;
		}
		let resolve!: (result: StartResult) => void;
		const result = new Promise<StartResult>((done) => {
			resolve = done;
		});
		const next: Batch = {
			callbacks: options.whileStopped === undefined ? [] : [options.whileStopped],
			boundMs: options.boundMs,
			holdReason: options.holdReason,
			killProcessGroup: options.killProcessGroup === true,
			result,
			resolve,
			open: true,
		};
		this.waiting = next;
		this.running = this.running.then(() => this.run(next));
		return result;
	}

	private async run(batch: Batch): Promise<void> {
		this.busy = true;
		const release = this.hooks.holdOpens(batch.holdReason);
		let result: StartResult = { started: false };
		try {
			const atBound = await this.hooks.waitForPrompts(batch.boundMs);
			batch.open = false;
			if (this.waiting === batch) this.waiting = undefined;
			if (atBound) await this.hooks.endOpenTurns();
			await this.hooks.stop(batch.killProcessGroup);
			for (const callback of batch.callbacks) {
				try {
					await callback();
				} catch (error) {
					this.hooks.callbackFailed(error instanceof Error ? error.name : "unknown");
				}
			}
			result = await this.hooks.start();
		} catch {
			// A step that threw is a start that did not happen (`result` keeps its
			// `started: false`); the chain stays usable for the next restart.
		} finally {
			batch.open = false;
			if (this.waiting === batch) this.waiting = undefined;
			this.busy = false;
			release();
			batch.resolve(result);
		}
	}
}
