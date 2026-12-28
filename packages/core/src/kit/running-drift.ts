/**
 * Drift a harness package sees while its adapter RUNS (#3636), kept in the data directory's
 * `drift.json` for `uffici doctor`: each kind once, with when it was first seen and a count,
 * never a text. The instance's next start writes its configuration again and removes the
 * file. Each package names its own closed list of running kinds; only those are read.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The file, in the instance's data directory. */
export const DRIFT_FILE = "drift.json";

/** What a running drift means and what clears it, for the doctor's line. */
export const RUNNING_DRIFT_SENTENCE =
	"recorded while the instance ran, against the configuration it was given; it clears when the instance next starts. If it is recorded again after that, send this output to Uffici.";

/** One running drift kind as `drift.json` keeps it. */
export interface RecordedDrift<K extends string = string> {
	readonly kind: K;
	readonly firstSeen: string;
	readonly count: number;
}

/** The running drift `drift.json` holds, of `kinds` only; an unreadable file reads as none. */
export function readRecordedDrift<K extends string>(
	dataDir: string,
	kinds: readonly K[],
): RecordedDrift<K>[] {
	const file = join(dataDir, DRIFT_FILE);
	if (!existsSync(file)) return [];
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
		if (!Array.isArray(parsed)) return [];
		return parsed.filter(
			(entry): entry is RecordedDrift<K> =>
				typeof entry === "object" &&
				entry !== null &&
				(kinds as readonly string[]).includes((entry as RecordedDrift).kind),
		);
	} catch {
		return [];
	}
}

/** Appends one running drift kind to `drift.json`: its kind, when first seen, a count. */
export function recordRunningDrift<K extends string>(
	dataDir: string,
	kinds: readonly K[],
	kind: K,
	now = new Date(),
): void {
	if (!kinds.includes(kind)) throw new Error(`${kind} is not raised while running`);
	const recorded = readRecordedDrift(dataDir, kinds);
	const existing = recorded.find((entry) => entry.kind === kind);
	const next = existing
		? recorded.map((entry) => (entry.kind === kind ? { ...entry, count: entry.count + 1 } : entry))
		: [...recorded, { kind, firstSeen: now.toISOString(), count: 1 }];
	mkdirSync(dataDir, { recursive: true });
	writeFileSync(join(dataDir, DRIFT_FILE), `${JSON.stringify(next)}\n`, { mode: 0o600 });
}

/** The doctor's `drift` line for what was recorded: none is ok. */
export function runningDriftDoctorLine(recorded: readonly RecordedDrift[]): {
	readonly ok: boolean;
	readonly text: string;
} {
	if (recorded.length === 0) return { ok: true, text: "drift: none recorded" };
	const found = recorded
		.map(
			({ kind, count, firstSeen }) =>
				`${kind} (${count === 1 ? "once" : `${count} times`}, first seen ${firstSeen.slice(0, 10)})`,
		)
		.join(", ");
	return { ok: false, text: `drift: ${found} — ${RUNNING_DRIFT_SENTENCE}` };
}
