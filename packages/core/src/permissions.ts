/**
 * The one seam a harness's request is answered through (#3258 requirements 9 and 27).
 *
 * Uffici's own tools are allowed by the client before this module. Every other
 * request comes here, to {@link answerHarnessRequest}: the ONE caller of the
 * package's `answerUnexpectedRequest` and of the policy's two members. It decides
 * only WHAT to do; the client sends every answer through its one sender, which
 * refuses an option that persists anything.
 */

import type {
	ClassifiedPermission,
	HarnessPackage,
	HarnessSession,
	PermissionKind,
	PermissionRequest,
} from "./harness-package.ts";

/** A person's answer to a harness's request, through the platform (#3418). */
export type HarnessRequestAnswer =
	| { readonly answer: "allow_once"; readonly optionId: string }
	| { readonly answer: "decline" }
	| { readonly answer: "end_turn"; readonly relay?: string }
	| { readonly answer: "unavailable" };

/** The agent's `approvals` setting (#3431) and the platform's question to a person (#3418). */
export interface HarnessRequestPolicy {
	approvals(): "never" | "ask";
	ask?(
		session: HarnessSession,
		request: PermissionRequest,
		kind: PermissionKind,
		/** The package's classification: its `action` is what an approval is opened and claimed for. */
		classified?: ClassifiedPermission,
	): Promise<HarnessRequestAnswer>;
	/** Writes the policy's own counts line(s); called with the core's `counts` line. */
	flushCounts?(): void;
}

/** What the client does with the request; it acts on this and on nothing else. */
export type HarnessRequestDecision =
	/** Send this option: it is one of the request's and its kind is `allow_once`. */
	| { readonly act: "allow_once"; readonly optionId: string }
	/** Send this option: it is one of the request's and its kind is `reject_once`; the turn goes on. */
	| { readonly act: "decline"; readonly optionId: string; readonly driftReport: boolean }
	/** End the turn through `endTurn` and post the kind's sentence. */
	| { readonly act: "end_turn"; readonly driftReport: boolean }
	/** End the turn through `endTurn`, post no sentence, prompt once more with `relay`. */
	| { readonly act: "relay"; readonly relay: string }
	/** End the turn through `endTurn` with the "approvals unavailable" row. */
	| { readonly act: "unavailable" };

export interface HarnessRequestDeps {
	readonly pkg: HarnessPackage;
	readonly policy?: HarnessRequestPolicy;
}

function optionOfKind(
	request: PermissionRequest,
	optionId: string,
	kind: "allow_once" | "reject_once",
): boolean {
	return request.options.some((option) => option.optionId === optionId && option.kind === kind);
}

/** The policy's `approvals()`: `never` when none is registered, and whenever it throws. */
function approvalsOf(policy: HarnessRequestPolicy | undefined): "never" | "ask" {
	if (policy === undefined) return "never";
	try {
		return policy.approvals() === "ask" ? "ask" : "never";
	} catch {
		return "never";
	}
}

/** The package's path: decline this one request, or end the turn. */
function unexpected(
	deps: HarnessRequestDeps,
	request: PermissionRequest,
	classified: ClassifiedPermission,
	driftReport: boolean,
): HarnessRequestDecision {
	let answer: ReturnType<HarnessPackage["answerUnexpectedRequest"]>;
	try {
		answer = deps.pkg.answerUnexpectedRequest(request, classified);
	} catch {
		return { act: "end_turn", driftReport };
	}
	if (answer.endTurn === false && optionOfKind(request, answer.declineOptionId, "reject_once")) {
		return { act: "decline", optionId: answer.declineOptionId, driftReport };
	}
	return { act: "end_turn", driftReport };
}

/**
 * The ONE answer to a harness's request that is not one of Uffici's own tools:
 * under `never` the package's path, with an instance fault reported; under `ask`
 * the person's answer.
 */
export async function answerHarnessRequest(
	deps: HarnessRequestDeps,
	session: HarnessSession,
	request: PermissionRequest,
	classified: ClassifiedPermission,
): Promise<HarnessRequestDecision> {
	const policy = deps.policy;
	if (approvalsOf(policy) === "never") return unexpected(deps, request, classified, true);
	if (policy?.ask === undefined) return { act: "unavailable" };
	let answer: HarnessRequestAnswer;
	try {
		answer = await policy.ask(session, request, classified.kind, classified);
	} catch {
		return { act: "unavailable" };
	}
	switch (answer.answer) {
		case "allow_once":
			return optionOfKind(request, answer.optionId, "allow_once")
				? { act: "allow_once", optionId: answer.optionId }
				: unexpected(deps, request, classified, false);
		case "decline":
			return unexpected(deps, request, classified, false);
		case "end_turn":
			return answer.relay === undefined
				? { act: "end_turn", driftReport: false }
				: { act: "relay", relay: answer.relay };
		default:
			return { act: "unavailable" };
	}
}
