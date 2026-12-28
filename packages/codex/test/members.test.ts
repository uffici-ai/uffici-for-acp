/**
 * The members a first conversation needs (#3387, #3388 reduced): failures from codes
 * and the thread status only, a permission request declined once, a call's closed
 * kind, the limits hint, the title call, and the model's window.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { InstanceNotReady, type PermissionRequest, type TurnOutcome } from "@uffici-for-acp/core";
import { SESSION_TITLE, setSessionTitle } from "@uffici-for-acp/core/kit";
import { describe, expect, it } from "vitest";
import { createActivityReader } from "../src/activity.ts";
import {
	type CodexSettings,
	DEFAULT_MODEL_ID,
	DEFAULT_REASONING_EFFORT,
	DEFAULT_SETTINGS,
} from "../src/config.ts";
import { classifyFailure, lastThreadStatus, restartsMessage } from "../src/failures.ts";
import { buildLimitsHint, LIMITS_HINT } from "../src/hint.ts";
import { codexPackage, RESERVED_PROMPT_PREFIXES, TURN_LIMIT_MS } from "../src/index.ts";
import { contextWindowFor, MODEL_TABLE, modelChoice } from "../src/model.ts";
import {
	actionOf,
	answerUnexpectedRequest,
	classifyPermissionRequest,
	DECLINE_OPTION_IDS,
	EXTRA_STABLE_ACTION_FIELDS,
	PERSISTING_OPTION_IDS,
} from "../src/requests.ts";

const FACTS = JSON.parse(
	readFileSync(join(import.meta.dirname, "..", "dev", "probe-facts.json"), "utf8"),
) as {
	defaults: { DEFAULT_MODEL_ID: string; DEFAULT_REASONING_EFFORT: string };
	modelCatalog: Record<string, { efforts: string[]; codexWindow?: { declared: number } }>;
	threadStatus: { success: string; failure: string };
	allowedBackground: Record<string, { afterCancel?: boolean }>;
};

function status(type: string): unknown {
	return { sessionUpdate: "session_info_update", _meta: { codex: { threadStatus: { type } } } };
}
function returned(infoUpdates: unknown[], text = "anything"): TurnOutcome {
	return { stopReason: "end_turn", text, parts: [], infoUpdates };
}

describe("classifyFailure", () => {
	it("reads an answer from the thread status alone, whatever its text says", () => {
		const quoting = [
			"Authentication required",
			"429 Too Many Requests",
			"Quota exceeded",
			"500 Internal Server Error",
			"stream disconnected before completion",
			"model not found",
			"Error: unauthorized",
			"[SYSTEM_ERROR] Prompt failed",
			"usageLimitExceeded",
			"rate limited, try again",
			"systemError",
			"the request failed",
		];
		for (const text of quoting) {
			expect(
				classifyFailure(returned([status("active"), status(FACTS.threadStatus.success)], text)),
			).toBe(null);
		}
	});
	it("fails closed: a failed status or none at all is a model error", () => {
		expect(classifyFailure(returned([status("active"), status(FACTS.threadStatus.failure)]))).toBe(
			"model_error",
		);
		expect(classifyFailure(returned([]))).toBe("model_error");
		expect(classifyFailure(returned([status("active")]))).toBe("model_error");
	});
	it("makes a failed turn quota only from a 429 retry update", () => {
		const retry = {
			sessionUpdate: "session_info_update",
			_meta: {
				codex: {
					error: { codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 429 } } },
				},
			},
		};
		const other = {
			sessionUpdate: "session_info_update",
			_meta: {
				codex: {
					error: { codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 500 } } },
				},
			},
		};
		expect(classifyFailure(returned([retry, status("systemError")]))).toBe("quota");
		expect(classifyFailure(returned([other, status("systemError")]))).toBe("model_error");
		// A 429 retry on a turn that then answered is still an answer.
		expect(classifyFailure(returned([retry, status("idle")]))).toBe(null);
	});
	it("reads an error by its codes only", () => {
		expect(classifyFailure({ error: { code: -32000, message: "Authentication required" } })).toBe(
			"not_signed_in",
		);
		expect(
			classifyFailure({
				error: { code: -32603, message: "x", data: { codexErrorInfo: "usageLimitExceeded" } },
			}),
		).toBe("quota");
		expect(classifyFailure({ error: { code: -32603, message: "usageLimitExceeded" } })).toBe(
			"other",
		);
		expect(classifyFailure({ error: "a string" })).toBe("other");
	});
	it("takes the LAST thread status", () => {
		expect(lastThreadStatus([status("systemError"), status("idle")])).toBe("idle");
		expect(lastThreadStatus([{}, 3, { _meta: { codex: { threadStatus: {} } } }])).toBe(undefined);
	});
});

describe("a permission request under never", () => {
	const options = [
		{ optionId: "allow_once", name: "Allow", kind: "allow_once" },
		{ optionId: "accept_execpolicy_amendment", name: "Always", kind: "allow_always" },
		{ optionId: "cancel", name: "Cancel", kind: "reject_once" },
	];
	function request(toolCall: unknown, offered = options): PermissionRequest {
		return { sessionId: "s", toolCall, options: offered };
	}
	it("declines once with cancel, never a persisting option, and ends the turn without one", () => {
		expect(answerUnexpectedRequest(request({ kind: "execute" }))).toEqual({
			endTurn: false,
			declineOptionId: "cancel",
		});
		expect(answerUnexpectedRequest(request({ kind: "execute" }, options.slice(0, 2)))).toEqual({
			endTurn: true,
		});
		for (const id of DECLINE_OPTION_IDS) {
			expect(PERSISTING_OPTION_IDS as readonly string[]).not.toContain(id);
		}
	});
	it("classifies by the tool call's kind and never as Uffici's tool", () => {
		expect(classifyPermissionRequest(request({ kind: "edit" }))).toEqual({ kind: "edit_outside" });
		expect(classifyPermissionRequest(request({ kind: "think" }))).toEqual({ kind: "other" });
		expect(classifyPermissionRequest(request(null))).toEqual({ kind: "other" });
		expect(classifyPermissionRequest(request({ kind: "execute" }), FOLDER)).toEqual({
			kind: "other",
		});
	});
});

const FOLDER = { folder: "/work/conv-1" };

describe("a command a person can allow (#3418 requirement 2)", () => {
	const FOLDER_PATH = "/work/conv-1";
	const options = [
		{ optionId: "allow_once", name: "Allow", kind: "allow_once" },
		{ optionId: "accept_execpolicy_amendment", name: "Always", kind: "allow_always" },
		{ optionId: "cancel", name: "Cancel", kind: "reject_once" },
	];
	function command(
		text: string,
		extra: { input?: Record<string, unknown>; call?: Record<string, unknown> } = {},
		offered = options,
	): PermissionRequest {
		return {
			sessionId: "s",
			toolCall: {
				toolCallId: "t1",
				kind: "execute",
				status: "pending",
				title: text,
				rawInput: { command: text, cwd: FOLDER_PATH, ...extra.input },
				...extra.call,
			},
			options: offered,
		};
	}
	const at = { folder: FOLDER_PATH };

	it("is a command with its action and allow_once only when every check holds", () => {
		expect(classifyPermissionRequest(command("touch x"), at)).toEqual({
			kind: "command",
			action: "touch x",
			onceOptionId: "allow_once",
		});
	});

	it("is `other` for each failed check", () => {
		const cases: PermissionRequest[] = [
			command("touch x", { input: { cwd: "/elsewhere" } }),
			command("touch x", { input: { additionalPermissions: {} } }),
			command("touch x", { input: { url: "https://example.com" } }),
			command(
				"touch x",
				{},
				options.filter((option) => option.optionId !== "allow_once"),
			),
			command(
				"touch x",
				{},
				options.filter((option) => option.optionId !== "cancel"),
			),
			command("touch x", {}, [
				...options,
				{ optionId: "apply_network_policy_amendment-0", name: "Host", kind: "allow_always" },
			]),
			command("touch x", { call: { title: "tcp network access to example.com" } }),
			command("", {}),
			// An `allow_once` id whose kind is not allow_once, a `cancel` whose kind is not reject_once.
			command("touch x", {}, [
				{ optionId: "allow_once", name: "Allow", kind: "allow_always" },
				options[2] as (typeof options)[number],
			]),
			command("touch x", {}, [
				options[0] as (typeof options)[number],
				{ optionId: "cancel", name: "Cancel", kind: "reject_always" },
			]),
		];
		for (const entry of cases) {
			expect(classifyPermissionRequest(entry, at)).toEqual({ kind: "other" });
		}
		// No working folder known: never a command.
		expect(classifyPermissionRequest(command("touch x"))).toEqual({ kind: "other" });
		// Not a string command.
		expect(
			classifyPermissionRequest(command("ls", { input: { command: ["ls", "-a"] } }), at),
		).toEqual({ kind: "other" });
	});

	it("builds the action from rawInput.command alone on the pinned record, for every spelling", () => {
		const facts = JSON.parse(
			readFileSync(join(import.meta.dirname, "..", "dev", "probe-facts.json"), "utf8"),
		) as {
			permissionCommand: {
				spellings: Record<
					string,
					{ stable: { title: string; kind: string; rawInput: { command: string; cwd: string } } }
				>;
			};
		};
		const spellings = Object.values(facts.permissionCommand.spellings);
		expect(spellings.length).toBeGreaterThanOrEqual(8);
		for (const { stable } of spellings) {
			const request: PermissionRequest = {
				sessionId: "s",
				toolCall: { toolCallId: "t", status: "pending", ...stable },
				options,
			};
			expect(actionOf(request)).toBe(stable.rawInput.command);
			expect(classifyPermissionRequest(request, { folder: stable.rawInput.cwd })).toEqual({
				kind: "command",
				action: stable.rawInput.command,
				onceOptionId: "allow_once",
			});
		}
		expect(EXTRA_STABLE_ACTION_FIELDS).toEqual([]);
	});

	it("gives two asks of one command one action, and one title over two programs two", () => {
		const first = command("ls", {
			call: { toolCallId: "a", status: "pending", _meta: { reason: "x" } },
		});
		const second = command("ls", {
			call: { toolCallId: "b", status: "in_progress", _meta: { reason: "other reason" } },
		});
		expect(actionOf(first)).toBe(actionOf(second));
		const bash = command("bash -lc 'ls'", { call: { title: "ls" } });
		const fake = command(`${FOLDER_PATH}/sh -c 'ls'`, { call: { title: "ls" } });
		expect(actionOf(bash)).toBe("bash -lc 'ls'");
		expect(actionOf(fake)).toBe(`${FOLDER_PATH}/sh -c 'ls'`);
		expect(actionOf(bash)).not.toBe(actionOf(fake));
		// The title never enters it.
		expect(actionOf(command("touch x", { call: { title: "TITLE-MARK" } }))).not.toContain(
			"TITLE-MARK",
		);
		// Bytes as received: a trailing space is another action.
		expect(actionOf(command("ls "))).toBe("ls ");
	});
});

describe("activityKind", () => {
	it("answers a closed kind and outcome, and null for Uffici's own calls and their later updates", () => {
		const read = createActivityReader();
		expect(
			read({ sessionUpdate: "tool_call", toolCallId: "1", kind: "execute", status: "pending" }),
		).toEqual({
			kind: "command",
			outcome: null,
		});
		expect(
			read({
				sessionUpdate: "tool_call_update",
				toolCallId: "1",
				kind: "execute",
				status: "completed",
			}),
		).toEqual({ kind: "command", outcome: "ok" });
		expect(
			read({ sessionUpdate: "tool_call_update", toolCallId: "2", kind: "fetch", status: "failed" }),
		).toEqual({
			kind: "web",
			outcome: "failed",
		});
		expect(read({ sessionUpdate: "tool_call", toolCallId: "3", kind: "weird" })).toEqual({
			kind: "other",
			outcome: null,
		});
		const ours = {
			sessionUpdate: "tool_call",
			toolCallId: "u",
			kind: "other",
			_meta: { is_mcp_tool_call: true },
			rawInput: { server: "uffici", tool: "list_boards" },
		};
		expect(read(ours)).toBe(null);
		expect(read({ sessionUpdate: "tool_call_update", toolCallId: "u", status: "completed" })).toBe(
			null,
		);
		// Another server's tool is a harness call like any.
		expect(read({ ...ours, toolCallId: "v", rawInput: { server: "other" } })).toEqual({
			kind: "other",
			outcome: null,
		});
		expect(read({ sessionUpdate: "agent_message_chunk" })).toBe(null);
		expect(read("x")).toBe(null);
	});
});

describe("the limits hint", () => {
	it("is the default text under the defaults, and every variant fits in 300 characters", () => {
		expect(buildLimitsHint(DEFAULT_SETTINGS)).toBe(LIMITS_HINT);
		for (const network of ["off", "on"] as const) {
			for (const web of ["uffici", "codex", "none"] as const) {
				for (const extra of [[], ["/srv/data"]]) {
					const settings = {
						...DEFAULT_SETTINGS,
						"sandbox.network": network,
						"tools.webSearch": web,
						"sandbox.extraReadFolders": extra,
					} as CodexSettings;
					const hint = buildLimitsHint(settings);
					expect(hint.length).toBeLessThanOrEqual(300);
					expect(hint.includes("with no network")).toBe(network === "off");
					expect(hint.includes("folders opened to you")).toBe(extra.length > 0);
				}
			}
		}
	});
});

describe("the title call", () => {
	it("sends the fixed title for the session and refuses the session when it fails", async () => {
		const sent: unknown[] = [];
		await setSessionTitle({
			sessionId: "s1",
			modeState: { modes: null, configOptions: null },
			send: async (method, params) => {
				sent.push([method, params]);
				return {};
			},
		});
		expect(sent).toEqual([["session/set_title", { sessionId: "s1", title: SESSION_TITLE }]]);
		expect(SESSION_TITLE).toBe("Uffici conversation");
		await expect(
			setSessionTitle({
				sessionId: "s1",
				modeState: { modes: null, configOptions: null },
				send: async () => {
					throw new Error("refused");
				},
			}),
		).rejects.toBeInstanceOf(InstanceNotReady);
	});
});

describe("the model", () => {
	it("holds #3290's defaults and every recorded id with its declared window and efforts", () => {
		expect(DEFAULT_MODEL_ID).toBe(FACTS.defaults.DEFAULT_MODEL_ID);
		expect(DEFAULT_REASONING_EFFORT).toBe(FACTS.defaults.DEFAULT_REASONING_EFFORT);
		const recorded = Object.entries(FACTS.modelCatalog).filter(
			([, entry]) => entry.codexWindow !== undefined,
		);
		expect(MODEL_TABLE.map((entry) => entry.id).sort()).toEqual(recorded.map(([id]) => id).sort());
		for (const [id, entry] of recorded) {
			const row = MODEL_TABLE.find((candidate) => candidate.id === id);
			expect(row?.contextWindowTokens).toBe(entry.codexWindow?.declared);
			expect(row?.reasoningEfforts).toEqual(entry.efforts);
		}
	});
	it("reports 95% of the chosen model's window, the default for an id outside the table", () => {
		expect(contextWindowFor(DEFAULT_SETTINGS)).toBe(475_000);
		expect(contextWindowFor({ ...DEFAULT_SETTINGS, model: "gpt-5.5" })).toBe(258_400);
		expect(modelChoice({ ...DEFAULT_SETTINGS, model: "no-such" })).toEqual({
			id: DEFAULT_MODEL_ID,
			fellBack: true,
		});
	});
});

describe("the package's fixed answers", () => {
	it("holds the turn limit, the reserved prefix and the account notifications", async () => {
		expect(codexPackage.turnLimitMs()).toBe(TURN_LIMIT_MS);
		expect(TURN_LIMIT_MS).toBe(300_000);
		expect(codexPackage.reservedPromptPrefixes).toEqual(RESERVED_PROMPT_PREFIXES);
		expect([...RESERVED_PROMPT_PREFIXES]).toEqual(["/"]);
		expect(codexPackage.ignoredNotifications).toEqual([
			"_auth/status_update",
			"auth/status_update",
		]);
		expect(codexPackage.limitsHint).toBe(LIMITS_HINT);
		const instance = { home: "/h", dataDir: "/d", machine: {} };
		expect(await codexPackage.signInState(instance)).toBe("unknown");
		expect(await codexPackage.contextWindowTokens(instance)).toBe(475_000);
		expect(await codexPackage.checkBeforePrompt(instance)).toEqual({ restart: false, changed: [] });
		expect(codexPackage.mapQuestion({})).toBe(undefined);
		expect(codexPackage.logLineFilter?.({ a: 1 })).toEqual({ a: 1 });
		const session = {
			sessionId: "s",
			modeState: { modes: null, configOptions: null },
			send: async () => ({}),
		};
		await expect(codexPackage.alignSession(session)).resolves.toBe(undefined);
		await expect(codexPackage.stopTurn(session)).resolves.toBe("close");
	});
});

describe("stopTurn (#3388 requirement 5)", () => {
	it("asks for the session's close, because a recorded command outlives a cancel", async () => {
		const outlives = Object.values(FACTS.allowedBackground).some(
			(row) => typeof row === "object" && row?.afterCancel === true,
		);
		const session = {
			sessionId: "s",
			modeState: { modes: null, configOptions: null },
			send: async () => ({}),
		};
		// The reason: the probe records a detached command outliving a cancel. Were that
		// ever recorded false, this answer is the one to revisit (#3388 requirement 5).
		expect(outlives).toBe(true);
		await expect(codexPackage.stopTurn(session)).resolves.toBe("close");
	});
});

describe("restartsMessage (#3388 requirement 1)", () => {
	it("is a retry update of a cut stream, from its code alone", () => {
		const retry = (cut: unknown) => ({
			sessionUpdate: "session_info_update",
			_meta: { codex: { error: { codexErrorInfo: { responseStreamDisconnected: cut } } } },
		});
		expect(restartsMessage(retry({ httpStatusCode: null }))).toBe(true);
		expect(restartsMessage(retry({ httpStatusCode: 429 }))).toBe(true);
		expect(restartsMessage(retry("stream disconnected"))).toBe(false);
		expect(
			restartsMessage({ _meta: { codex: { threadStatus: { type: FACTS.threadStatus.failure } } } }),
		).toBe(false);
		expect(restartsMessage({ _meta: { codex: { error: { codexErrorInfo: "other" } } } })).toBe(
			false,
		);
		for (const value of [null, "x", [], {}, { _meta: [] }, { _meta: { codex: [] } }]) {
			expect(restartsMessage(value)).toBe(false);
		}
		expect(codexPackage.restartsMessage(retry({}))).toBe(true);
	});
});
