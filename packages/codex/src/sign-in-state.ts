/**
 * The instance's sign-in as the adapter answered it (#3387 requirement 10): `unknown` from
 * start until the first session open is answered; `not_signed_in` once the adapter refuses
 * a session open or a prompt "auth required"; `signed_in` once a session opens; and back
 * to `unknown` when a sign-in step completed after the state turned (`signInCompletedAt`
 * in `sign-in.json`) or once a refusal is older than {@link REFUSAL_HOLD_MS}, so the core's
 * next pass finds it with no restart and the next open settles it.
 *
 * 🔴 Derived from nothing else: never the account, the plan, the way of signing in, or
 * the content of a sign-in file — the package never opens one.
 */

import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { SignInState } from "@uffici-for-acp/core";

/** The sign-in record in the data directory: whether a sign-in was ever seen, and when a step completed. */
export const SIGN_IN_RECORD_FILE = "sign-in.json";

export interface SignInRecord {
	readonly signedInBefore?: boolean;
	/** When `uffici sign-in`'s step last completed, ISO 8601; written by that step. */
	readonly signInCompletedAt?: string;
}

/** The record, or an empty one when there is none or it cannot be read. */
export function readSignInRecord(dataDir: string): SignInRecord {
	try {
		const parsed: unknown = JSON.parse(readFileSync(join(dataDir, SIGN_IN_RECORD_FILE), "utf8"));
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
		const raw = parsed as Record<string, unknown>;
		return {
			...(raw.signedInBefore === true ? { signedInBefore: true } : {}),
			...(typeof raw.signInCompletedAt === "string"
				? { signInCompletedAt: raw.signInCompletedAt }
				: {}),
		};
	} catch {
		return {};
	}
}

/** Writes the record whole; a disk that refuses costs only the record. */
export function writeSignInRecord(dataDir: string, record: SignInRecord): void {
	try {
		mkdirSync(dataDir, { recursive: true });
		const path = join(dataDir, SIGN_IN_RECORD_FILE);
		const temporary = `${path}.${process.pid}.tmp`;
		writeFileSync(temporary, `${JSON.stringify(record)}\n`, { mode: 0o600 });
		chmodSync(temporary, 0o600);
		renameSync(temporary, path);
	} catch {
		// The state in memory still holds.
	}
}

/**
 * How long a refusal holds the state at `not_signed_in` before it reads `unknown` again
 * (#3630 review): until the sign-in step writes `signInCompletedAt`, a person who signs in
 * by hand would otherwise stay not ready until a restart, because a `not_signed_in` state
 * refuses every start and so no session can open to settle it. One core readiness pass:
 * the next pass may start the adapter, and the next refused open turns it back.
 */
export const REFUSAL_HOLD_MS = 60_000;

/** What the adapter last answered, kept in memory for one plugin process. */
export class SignInTracker {
	private observed: { state: "signed_in" } | { state: "not_signed_in"; at: number } | undefined;

	constructor(private readonly now: () => number = Date.now) {}

	/** A session opened: the adapter accepted the instance's sign-in. */
	opened(dataDir: string | undefined): void {
		this.observed = { state: "signed_in" };
		if (dataDir === undefined) return;
		const record = readSignInRecord(dataDir);
		if (record.signedInBefore !== true)
			writeSignInRecord(dataDir, { ...record, signedInBefore: true });
	}

	/** The adapter refused a session open or a prompt "auth required". */
	refused(): void {
		this.observed = { state: "not_signed_in", at: this.now() };
	}

	/** The state, as requirement 10 derives it. */
	state(dataDir: string): SignInState {
		const observed = this.observed;
		if (observed === undefined) return "unknown";
		if (observed.state === "signed_in") return "signed_in";
		const completed = readSignInRecord(dataDir).signInCompletedAt;
		const stepCompleted = completed !== undefined && Date.parse(completed) > observed.at;
		if (stepCompleted || this.now() - observed.at >= REFUSAL_HOLD_MS) {
			this.observed = undefined;
			return "unknown";
		}
		return "not_signed_in";
	}
}
