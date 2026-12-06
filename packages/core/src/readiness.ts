/**
 * Whether the instance can answer, and telling the companion when it cannot
 * (#3258 requirements 23 and 28). A fault met inside a request ends that request
 * first; this module then reports it, writes one `instance_not_ready` line and, every
 * 60 seconds, checks again.
 */

import {
	type HarnessPackage,
	type Instance,
	InstanceNotReady,
	NOT_READY_REASONS,
	type NotReadyReason,
} from "./harness-package.ts";
import type { LogShipper } from "./log/shipper.ts";
import type { Clock, StatusReport } from "./wire/client.ts";

export const RECHECK_MS = 60_000;

/** Where a `drift` came from. */
export type DriftCause = "permission_request" | "before_first_prompt" | "folder" | "home";

/** A fault, as the start checks and the turns meet it. */
export type Fault =
	| { readonly thrown: unknown; readonly cause?: DriftCause }
	| { readonly signIn: "not_signed_in" }
	| { readonly sandbox: "cannot_start" | "does_not_confine" }
	| { readonly reason: NotReadyReason; readonly cause?: DriftCause };

/** The closed reason of a fault: a thrown `InstanceNotReady` carries its own; any other throw is `drift`. */
export function reasonFor(fault: Fault): NotReadyReason {
	if ("reason" in fault) return fault.reason;
	if ("signIn" in fault) return "sign_in_required";
	if ("sandbox" in fault) return "confinement_unavailable";
	return fault.thrown instanceof InstanceNotReady && NOT_READY_REASONS.includes(fault.thrown.reason)
		? fault.thrown.reason
		: "drift";
}

export interface ReadinessWire {
	ready(): void;
	reportStatus(status: StatusReport): Promise<void>;
	readonly log: Pick<LogShipper, "info" | "warn">;
}

/** The start checks' answer. */
export type CheckResult =
	| { readonly ok: true }
	| { readonly ok: false; readonly reason: NotReadyReason; readonly cause?: DriftCause }
	/** A start that failed with no reason of the closed list: nothing is reported. */
	| { readonly ok: false; readonly reason?: undefined };

/** Runs one check, turning a throw into its fault. */
export async function runCheck<T>(
	work: () => Promise<T>,
	cause: DriftCause,
): Promise<{ ok: true; value: T } | { ok: false; reason: NotReadyReason; cause?: DriftCause }> {
	try {
		return { ok: true, value: await work() };
	} catch (thrown) {
		const reason = reasonFor({ thrown });
		return reason === "drift" ? { ok: false, reason, cause } : { ok: false, reason };
	}
}

/** `detectDrift`, `signInState` and `sandboxCheck`: the re-check's three, and the tail of the start checks. */
export async function standingChecks(
	pkg: HarnessPackage,
	instance: Instance,
): Promise<CheckResult> {
	const drift = await runCheck(() => pkg.detectDrift(instance), "home");
	if (!drift.ok) return drift;
	const signIn = await runCheck(() => pkg.signInState(instance), "home");
	if (!signIn.ok) return signIn;
	if (signIn.value === "not_signed_in") return { ok: false, reason: "sign_in_required" };
	const sandbox = await runCheck(() => pkg.sandboxCheck(instance), "home");
	if (!sandbox.ok) return sandbox;
	if (sandbox.value !== "ok") return { ok: false, reason: "confinement_unavailable" };
	return { ok: true };
}

export class Readiness {
	/** The reason the instance stands not ready for, or none. */
	private standingReason: NotReadyReason | undefined;
	/** A fault the re-check does not clear (requirement 28, 30): only a restart's passing checks do. */
	private held = false;
	private timer: unknown;
	private stopped = false;

	constructor(
		private readonly wire: ReadinessWire,
		private readonly clock: Clock,
		/** The re-check: answers ok when the instance can answer again. */
		private readonly recheck: () => Promise<CheckResult>,
	) {}

	get reason(): NotReadyReason | undefined {
		return this.standingReason;
	}

	get isHeld(): boolean {
		return this.held;
	}

	/** The instance can answer. */
	markReady(): void {
		this.standingReason = undefined;
		this.held = false;
		this.clock.clearTimeout(this.timer);
		this.timer = undefined;
		this.wire.ready();
		void this.wire.reportStatus({ ready: true });
	}

	/**
	 * Reports the instance not ready for `reason`. `hold` makes it a standing fault the
	 * re-check does not clear.
	 */
	report(reason: NotReadyReason, cause?: DriftCause, hold = false): void {
		if (hold) this.held = true;
		this.standingReason = reason;
		this.wire.log.warn("instance_not_ready", {
			event: "instance_not_ready",
			reason,
			...(reason === "drift" && cause !== undefined ? { cause } : {}),
		});
		void this.wire.reportStatus({ ready: false, reason });
		this.arm();
	}

	/** A start that failed with no closed reason: nothing is reported, the start is tried again. */
	notStarted(): void {
		this.arm();
	}

	stop(): void {
		this.stopped = true;
		this.clock.clearTimeout(this.timer);
	}

	private arm(): void {
		if (this.stopped || this.timer !== undefined) return;
		this.timer = this.clock.setTimeout(() => void this.tick(), RECHECK_MS);
	}

	private async tick(): Promise<void> {
		this.timer = undefined;
		if (this.stopped) return;
		const result = await this.recheck();
		if (this.stopped) return;
		if (result.ok && !this.held) {
			this.markReady();
			return;
		}
		if (!result.ok && result.reason !== undefined && result.reason !== this.standingReason) {
			this.report(result.reason, result.cause);
			return;
		}
		this.arm();
	}
}
