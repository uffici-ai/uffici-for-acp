/**
 * The `ask` of #3258's {@link HarnessRequestPolicy} (#3418): with the agent's
 * `approvals` setting at `ask`, a harness's request to run a command outside its
 * sandbox becomes a platform approval.
 *
 * - A request the package classified `command` is first matched against the
 *   conversation's open approvals, newest first, by `approvals.read`; an id whose
 *   approved action's bytes equal the request's is claimed (`approvals.claim`) — at
 *   that moment and never at another — and a `granted` answer whose bytes still equal
 *   lets the command run ONCE (`allow_once`).
 * - A request matching none asks the platform (`approvals.open`); every answer ends the
 *   turn and the agent relays the answer's instruction, once per request.
 * - Every other kind is declined (`cancel`); every request after the first non-allow
 *   outcome of a request ends the turn with no relay and opens nothing.
 *
 * 🔴 The action's text is tenant content: it travels on the wire and is compared, and
 * is never logged, counted, kept between requests or written to disk.
 */

import type { DoctorLine } from "../doctor/lines.ts";
import type {
	ClassifiedPermission,
	ConversationRef,
	HarnessSession,
	PermissionKind,
	PermissionRequest,
	SettingDeclaration,
} from "../harness-package.ts";
import { readLocalPolicy } from "../local-policy.ts";
import type { HarnessRequestAnswer, HarnessRequestPolicy } from "../permissions.ts";
import { readKeptSettings, validateSettings } from "../settings.ts";
import { type Availability, OpenApprovals, readAvailability } from "./open-list.ts";

/** The longest action the platform takes, in code points. */
export const ACTION_MAX_CODE_POINTS = 8_192;
/** The feature the companion's hello and the brief's `platformFeatures` name. */
export const APPROVALS_FEATURE = "approvals";
/** The shipped line that counts the requests the gate handled. */
export const PERMISSION_REQUESTS_EVENT = "acp.permission_requests";
/** The option the gate sends to let an approved command run once; nothing else. */
export const ONCE_OPTION_ID = "allow_once";
/** How many requests' brief features and settled flags are remembered. */
const REQUESTS_REMEMBERED = 256;

/** The closed answers a handled request is counted by (requirement 13). */
export const GATE_ANSWERS = [
	"granted",
	"opened",
	"already_open",
	"refused",
	"declined",
	"ended",
	"unavailable",
] as const;
export type GateAnswer = (typeof GATE_ANSWERS)[number];

/** What the gate needs of the wire client. */
export interface GateWire {
	readonly features: ReadonlySet<string>;
	readonly ledger: { openRequestFor(conversationId: string): string | undefined };
	call(
		op: string,
		params: Readonly<Record<string, unknown>>,
		options: { readonly requestId?: string },
	): Promise<
		| { readonly ok: true; readonly payload: Readonly<Record<string, unknown>> }
		| {
				readonly ok: false;
				readonly error: {
					readonly class: string;
					readonly instruction: string;
					readonly upstream?: unknown;
				};
		  }
	>;
}

export interface GateLog {
	info(message: string, attrs?: Readonly<Record<string, unknown>>): void;
}

export interface PermissionGateOptions {
	readonly wire: GateWire;
	readonly dataDir: string;
	readonly approvals: () => "never" | "ask";
	readonly log: GateLog;
	/** The open list; one over `dataDir` by default. */
	readonly openList?: OpenApprovals;
}

/** The session the core hands `ask`: an ACP session knows its conversation. */
type GateSession = HarnessSession & { readonly conversation?: ConversationRef };

/** Code points, not UTF-16 units. */
function codePoints(text: string): number {
	let count = 0;
	for (const _ of text) count += 1;
	return count;
}

/** Whether an error answer means the other side does not carry approvals. */
function unsupported(error: { readonly class: string; readonly upstream?: unknown }): boolean {
	if (error.class === "unknown_op") return true;
	const upstream = error.upstream as { readonly class?: unknown } | undefined;
	return error.class === "upstream_failed" && upstream?.class === "unsupported";
}

export class PermissionGate implements HarnessRequestPolicy {
	private readonly wire: GateWire;
	private readonly log: GateLog;
	private readonly list: OpenApprovals;
	private readonly approvalsOf: () => "never" | "ask";
	/** Per request: whether its brief's `platformFeatures` named approvals. */
	private readonly briefOffers = new Map<string, boolean>();
	/** Requests that already had a non-allow outcome. */
	private readonly settled = new Set<string>();
	private readonly counts = new Map<string, number>();

	constructor(options: PermissionGateOptions) {
		this.wire = options.wire;
		this.log = options.log;
		this.approvalsOf = options.approvals;
		this.list = options.openList ?? new OpenApprovals(options.dataDir);
	}

	approvals(): "never" | "ask" {
		return this.approvalsOf();
	}

	/** The brief's `platformFeatures`, noted per request; nothing about an approval is added to it. */
	noteBrief(frame: Readonly<Record<string, unknown>>): void {
		const requestId = frame.requestId;
		if (typeof requestId !== "string") return;
		const features = frame.platformFeatures;
		const offers = Array.isArray(features) && features.includes(APPROVALS_FEATURE);
		this.briefOffers.delete(requestId);
		this.briefOffers.set(requestId, offers);
		trim(this.briefOffers);
	}

	async ask(
		session: HarnessSession,
		request: PermissionRequest,
		kind: PermissionKind,
		classified?: ClassifiedPermission,
	): Promise<HarnessRequestAnswer> {
		void request;
		const conversation = (session as GateSession).conversation;
		const requestId =
			conversation === undefined
				? undefined
				: this.wire.ledger.openRequestFor(conversation.conversationId);
		if (requestId !== undefined && this.settled.has(requestId)) {
			return this.answer(kind, "ended", { answer: "end_turn" });
		}
		if (kind !== "command") {
			return this.settle(requestId, kind, "declined", { answer: "decline" });
		}
		if (conversation === undefined || requestId === undefined) {
			return this.settle(requestId, kind, "ended", { answer: "end_turn" });
		}
		if (!this.wire.features.has(APPROVALS_FEATURE)) {
			this.observe("companion");
			return this.settle(requestId, kind, "unavailable", { answer: "unavailable" });
		}
		if (this.briefOffers.get(requestId) !== true) {
			this.observe("host");
			return this.settle(requestId, kind, "unavailable", { answer: "unavailable" });
		}
		const action = classified?.action;
		if (action === undefined || action === "" || codePoints(action) > ACTION_MAX_CODE_POINTS) {
			return this.settle(requestId, kind, "ended", { answer: "end_turn" });
		}
		const claimed = await this.claim(conversation.conversationId, requestId, action);
		if (claimed !== undefined) return this.counted(requestId, kind, claimed);
		return this.counted(
			requestId,
			kind,
			await this.open(conversation.conversationId, requestId, action),
		);
	}

	/**
	 * The claim at the moment of use (requirement 9): each open id, newest first, read;
	 * a usable action with equal bytes claimed. `undefined` when none matched.
	 */
	private async claim(
		conversationId: string,
		requestId: string,
		action: string,
	): Promise<[GateAnswer, HarnessRequestAnswer] | undefined> {
		for (const approvalId of this.list.newestFirst(conversationId)) {
			const read = await this.wire.call("approvals.read", { approvalId }, { requestId });
			if (!read.ok) {
				if (unsupported(read.error)) {
					this.observe("platform");
					return ["unavailable", { answer: "unavailable" }];
				}
				continue;
			}
			const state = read.payload.state;
			if (state === "pending") continue;
			if (state !== "usable") {
				this.drop(conversationId, approvalId);
				continue;
			}
			// Byte for byte: no trimming, no case folding, no normalisation.
			if (read.payload.action !== action) continue;
			const claim = await this.wire.call("approvals.claim", { approvalId }, { requestId });
			if (!claim.ok) {
				if (unsupported(claim.error)) {
					this.observe("platform");
					return ["unavailable", { answer: "unavailable" }];
				}
				this.drop(conversationId, approvalId);
				continue;
			}
			const result = claim.payload;
			if (result.state === "refused" && typeof result.instruction === "string") {
				return ["refused", { answer: "end_turn", relay: result.instruction }];
			}
			this.drop(conversationId, approvalId);
			if (result.state === "granted" && result.action === action) {
				this.observe("available");
				return ["granted", { answer: "allow_once", optionId: ONCE_OPTION_ID }];
			}
		}
		return undefined;
	}

	/** Asks the platform (requirement 4); every answer ends the turn with its instruction. */
	private async open(
		conversationId: string,
		requestId: string,
		action: string,
	): Promise<[GateAnswer, HarnessRequestAnswer]> {
		const opened = await this.wire.call(
			"approvals.open",
			{ kind: "harness_command", action },
			{ requestId },
		);
		if (!opened.ok) {
			if (unsupported(opened.error)) {
				this.observe("platform");
				return ["unavailable", { answer: "unavailable" }];
			}
			return ["ended", { answer: "end_turn", relay: opened.error.instruction }];
		}
		const result = opened.payload;
		const instruction = typeof result.instruction === "string" ? result.instruction : undefined;
		if (instruction === undefined) return ["ended", { answer: "end_turn" }];
		this.observe("available");
		if (
			(result.state === "opened" || result.state === "already_open") &&
			typeof result.approvalId === "string"
		) {
			this.add(conversationId, result.approvalId);
			return [result.state, { answer: "end_turn", relay: instruction }];
		}
		return ["refused", { answer: "end_turn", relay: instruction }];
	}

	/** Counts, and marks the request settled unless the answer allowed the command. */
	private counted(
		requestId: string,
		kind: PermissionKind,
		[answer, harness]: [GateAnswer, HarnessRequestAnswer],
	): HarnessRequestAnswer {
		if (harness.answer === "allow_once") return this.answer(kind, answer, harness);
		return this.settle(requestId, kind, answer, harness);
	}

	private settle(
		requestId: string | undefined,
		kind: PermissionKind,
		answer: GateAnswer,
		harness: HarnessRequestAnswer,
	): HarnessRequestAnswer {
		if (requestId !== undefined) {
			this.settled.add(requestId);
			if (this.settled.size > REQUESTS_REMEMBERED) {
				this.settled.delete(this.settled.values().next().value as string);
			}
		}
		return this.answer(kind, answer, harness);
	}

	private answer(
		kind: PermissionKind,
		answer: GateAnswer,
		harness: HarnessRequestAnswer,
	): HarnessRequestAnswer {
		const key = `${kind}\u0000${answer}`;
		this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
		return harness;
	}

	/** The counts line(s): closed kinds and answers, no content and no ids (requirement 13). */
	flushCounts(): void {
		for (const [key, count] of this.counts) {
			const [kind, answer] = key.split("\u0000");
			this.log.info(PERMISSION_REQUESTS_EVENT, {
				event: PERMISSION_REQUESTS_EVENT,
				kind,
				answer,
				count,
			});
		}
		this.counts.clear();
	}

	private add(conversationId: string, approvalId: string): void {
		try {
			this.list.add(conversationId, approvalId);
		} catch {
			// Kept in memory; a restart asks again.
		}
	}

	private drop(conversationId: string, approvalId: string): void {
		try {
			this.list.remove(conversationId, approvalId);
		} catch {
			// Kept in memory.
		}
	}

	private observe(availability: Availability): void {
		try {
			this.list.setAvailability(availability);
		} catch {
			// The doctor reads what was last written.
		}
	}
}

function trim(map: Map<string, unknown>): void {
	while (map.size > REQUESTS_REMEMBERED) map.delete(map.keys().next().value as string);
}

/** The doctor's `approvals` line (requirement 11). */
export function approvalsLine(declaration: readonly SettingDeclaration[]): DoctorLine {
	return {
		id: "approvals",
		run: async (instance) => {
			const declared = declaration.some((entry) => entry.key === "approvals");
			const kept = readKeptSettings(instance.dataDir);
			const setting = declared
				? validateSettings(declaration, kept?.settings ?? {}, readLocalPolicy(instance.dataDir))
						.settings.approvals
				: undefined;
			if (setting !== "ask")
				return {
					ok: true,
					text: "approvals: never (nobody is asked before the harness runs its own commands; Uffici's tools still ask as each is set)",
				};
			switch (readAvailability(instance.dataDir)) {
				case "companion":
					return { ok: false, text: "approvals: need a newer companion (run `uffici upgrade`)" };
				case "platform":
					return { ok: false, text: "approvals: need a newer platform" };
				case "host":
					return { ok: true, text: "approvals: not offered by this host" };
				case "available":
					return { ok: true, text: "approvals: available" };
				default:
					return { ok: true, text: "approvals: not used yet" };
			}
		},
	};
}
