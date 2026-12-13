/**
 * The companion's approvals host (#3416), played by a test: it answers
 * `approvals.open|read|claim` as the fixture host does, and the test answers or expires
 * an approval (`AnswerApproval`, `ExpireApproval`). Shared by the gate's unit tests and
 * the Codex package's proving rows.
 */

import { randomUUID } from "node:crypto";

import type { Message } from "./acp-rig.ts";

/** The instruction an `opened` answer carries: what the agent relays. */
export const OPENED = "A person who manages agents was asked. End your turn and say so.";

/** The companion's approvals host, played by the stand-in. */
export class Host {
	readonly calls: { op: string; payload: Message }[] = [];
	readonly approvals = new Map<
		string,
		{ action: string; state: "pending" | "usable" | "consumed" | "expired" | "denied" }
	>();
	refuseNextOpen: string | undefined;
	refuseNextClaim: string | undefined;
	unsupported = false;

	/** The test's `AnswerApproval`. */
	answer(id: string, verdict: "allow_once" | "deny_once"): void {
		const approval = this.approvals.get(id);
		if (approval !== undefined) approval.state = verdict === "allow_once" ? "usable" : "denied";
	}

	/** The test's `ExpireApproval`. */
	expire(id: string): void {
		const approval = this.approvals.get(id);
		if (approval !== undefined) approval.state = "expired";
	}

	ids(): string[] {
		return [...this.approvals.keys()];
	}

	ops(op?: string): string[] {
		return this.calls.map((call) => call.op).filter((name) => op === undefined || name === op);
	}

	error(op: string): { class: string; instruction: string } | undefined {
		if (!op.startsWith("approvals.") || !this.unsupported) return undefined;
		this.calls.push({ op, payload: {} });
		return {
			class: "upstream_failed",
			instruction: "Approvals are not available.",
			upstream: { class: "unsupported" },
		} as { class: string; instruction: string };
	}

	handle(op: string, payload: unknown): Record<string, unknown> | undefined {
		if (!op.startsWith("approvals.")) return undefined;
		const body = payload as Message;
		this.calls.push({ op, payload: body });
		if (op === "approvals.open") {
			if (this.refuseNextOpen !== undefined) {
				const refused = this.refuseNextOpen;
				this.refuseNextOpen = undefined;
				return { state: "refused", class: refused, instruction: `Refused: ${refused}.` };
			}
			for (const [approvalId, approval] of this.approvals) {
				if (approval.state === "pending") {
					return {
						state: "already_open",
						approvalId,
						sameAction: approval.action === body.action,
						instruction: "One is already open. End your turn.",
					};
				}
			}
			const approvalId = randomUUID();
			this.approvals.set(approvalId, { action: body.action as string, state: "pending" });
			return { state: "opened", approvalId, instruction: OPENED };
		}
		const approval = this.approvals.get(body.approvalId as string);
		if (approval === undefined) return { state: "not_found" };
		if (op === "approvals.read") {
			return approval.state === "usable"
				? { state: "usable", action: approval.action }
				: { state: approval.state };
		}
		if (this.refuseNextClaim !== undefined) {
			const refused = this.refuseNextClaim;
			this.refuseNextClaim = undefined;
			return { state: "refused", class: refused, instruction: `Refused: ${refused}.` };
		}
		if (approval.state !== "usable") return { state: approval.state };
		approval.state = "consumed";
		return { state: "granted", action: approval.action };
	}
}
