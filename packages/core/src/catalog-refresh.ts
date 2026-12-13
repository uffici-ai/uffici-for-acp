/**
 * A refresh of the harness's model catalog (#3606): the companion relays a `refresh`
 * frame each time a person asks the machine to read its catalog again, and the plugin
 * answers with an `instance.report` carrying the refresh's id back — ALWAYS, whether the
 * catalog changed, stayed the same or could not be read.
 *
 * At most one probe runs at a time and none is queued: a refresh arriving while a probe is
 * in flight is folded into that probe's answer, which carries the highest id received. An
 * id not above the last answered (or the one in flight) is a stale ask and is ignored.
 * Nothing here restarts the adapter, touches a conversation or moves the settings
 * revision: the probe is the boot's own, bounded and released.
 *
 * The answer also says whether THIS machine's catalog changed: the catalog's key before the
 * probe against its key after it. A probe that could not read keeps the catalog it had, so it
 * answers unchanged.
 */

export interface CatalogRefreshOptions {
	/** Reads the catalog again; its failure is the probe's to count, never this module's. */
	readonly probe: () => Promise<void>;
	/** Sends the answering report; {@link CatalogRefresh.answered} is already the id it carries. */
	readonly answer: () => void;
	/** Counts one probe a refresh ran. */
	readonly count: () => void;
	/** A stable key of the catalog the plugin holds now — compared across the probe. */
	readonly catalogKey: () => string;
}

export class CatalogRefresh {
	private answeredId: number | undefined;
	private changedAtAnswer: boolean | undefined;
	private wanted = 0;
	private running: Promise<void> | undefined;

	constructor(private readonly options: CatalogRefreshOptions) {}

	/** The last refresh id answered; `undefined` before the first. */
	get answered(): number | undefined {
		return this.answeredId;
	}

	/** Whether the catalog changed with the last answer; `undefined` before the first. */
	get changed(): boolean | undefined {
		return this.changedAtAnswer;
	}

	/** Whether a refresh's probe is in flight: its catalog is reported by its answer. */
	get probing(): boolean {
		return this.running !== undefined;
	}

	/** Settles once no refresh's probe is in flight; for tests. */
	get idle(): Promise<void> {
		return this.running ?? Promise.resolve();
	}

	/** One `refresh` frame's id. */
	receive(refreshId: number): void {
		if (
			!Number.isSafeInteger(refreshId) ||
			refreshId <= Math.max(this.answeredId ?? 0, this.wanted)
		) {
			return;
		}
		this.wanted = refreshId;
		if (this.running !== undefined) return;
		this.options.count();
		this.running = this.run();
	}

	private async run(): Promise<void> {
		const before = this.options.catalogKey();
		try {
			await this.options.probe();
		} catch {
			// A probe that throws still owes its answer: the last catalog read stands.
		}
		this.changedAtAnswer = this.options.catalogKey() !== before;
		this.answeredId = this.wanted;
		this.running = undefined;
		this.options.answer();
	}
}
