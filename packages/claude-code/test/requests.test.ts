import { describe, expect, it } from "vitest";

import { mapQuestion } from "../src/questions.ts";
import {
	answerUnexpectedRequest,
	classifyPermissionRequest,
	DECLINE_OPTION_ID,
} from "../src/requests.ts";

/** The options the pinned adapter offers on every request (captured on the mock). */
const OPTIONS = [
	{ optionId: "allow-once", kind: "allow_once", name: "Allow" },
	{ optionId: "allow-with-updates", kind: "allow_always", name: "Always" },
	{ optionId: "reject", kind: "reject_once", name: "Reject" },
];

const request = (toolCall: unknown, options = OPTIONS) =>
	({ sessionId: "s", toolCall, options }) as never;

describe("a permission request", () => {
	it.each([
		["read", "read_outside"],
		["search", "read_outside"],
		["edit", "edit_outside"],
		["delete", "edit_outside"],
		["move", "edit_outside"],
		["fetch", "web"],
		["execute", "other"],
		["think", "other"],
	])("of kind %s is %s", (kind, classified) => {
		expect(classifyPermissionRequest(request({ kind }))).toEqual({ kind: classified });
	});

	it("without a tool call is other", () => {
		expect(classifyPermissionRequest(request(undefined))).toEqual({ kind: "other" });
	});

	it("is declined once with reject, never an allowance that persists", () => {
		expect(answerUnexpectedRequest(request({ kind: "read" }))).toEqual({
			endTurn: false,
			declineOptionId: DECLINE_OPTION_ID,
		});
	});

	it("ends the turn when no one-time refusal is offered", () => {
		const options = OPTIONS.map((o) =>
			o.optionId === "reject" ? { ...o, kind: "reject_always" } : o,
		);
		expect(answerUnexpectedRequest(request({ kind: "read" }, options))).toEqual({ endTurn: true });
		expect(answerUnexpectedRequest(request({ kind: "read" }, []))).toEqual({ endTurn: true });
	});
});

describe("a form the adapter sends", () => {
	it("is never a question: the agent asks with Uffici's own tool", () => {
		expect(mapQuestion({ message: "Pick one", requestedSchema: {} } as never)).toBeUndefined();
	});
});
