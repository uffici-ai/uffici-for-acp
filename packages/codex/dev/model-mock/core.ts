/**
 * The model mock's core: everything that names no wire format.
 *
 * A dialect module turns a request into the neutral form below and the core's
 * decision into bytes; the markers, the commands file, the log line and the
 * determinism rules live here, so a second dialect is a second module beside the
 * first and changes nothing in this file. A test holds this file free of any
 * dialect's paths, event names and vendor names.
 *
 * Deterministic by construction: a decision is a function of the request, the
 * position in the commands file and the set of marker ids already spent. Nothing
 * here reads a clock or a random source.
 */

import { readFileSync } from "node:fs";
import { dirname } from "node:path";

// The one copy of the identity lines in this child, read by its file: the core's
// entry is not runnable by Node's type stripping, and the mock runs that way.
import { AI_IDENTITY_LINES } from "../../../core/src/ai-identity.ts";
import { ASK_TOOL, PLUGIN_TOOLS } from "../../../core/src/tools/plugin-tools.ts";

// ---------------------------------------------------------------------------
// The neutral form a dialect hands the core.

/** A tool the request offers, wherever it offers it. */
export interface OfferedTool {
	/** The namespace it sits in, or null at the top level. */
	readonly namespace: string | null;
	readonly name: string;
	/** `function` takes JSON arguments, `freeform` takes text, `hosted` is the provider's own. */
	readonly kind: "function" | "freeform" | "hosted";
	readonly description: string;
	/** The JSON schema of a function's arguments, when it has one. */
	readonly parameters: unknown;
}

/** One request, in the form the core decides on. */
export interface NeutralRequest {
	readonly model: string;
	/** Set when the request asks for a structured answer: the schema's required string properties. */
	readonly structured: { readonly requiredStrings: readonly string[] } | null;
	/** The system side's text: the instructions and every system or developer message. */
	readonly systemText: string;
	/** The user side's text: every user message. */
	readonly userText: string;
	/** The newest user turn's text. */
	readonly newestUserText: string;
	/** Whether a tool's output comes after the newest user turn. */
	readonly toolOutputAfterNewestUser: boolean;
	/** Every tool output's text, in order. */
	readonly toolOutputs: readonly string[];
	/** The decoded bytes (latin1) of every file part. */
	readonly fileBytes: readonly string[];
	/** The decoded bytes (latin1) of every image part. */
	readonly imageBytes: readonly string[];
	/** Assistant turns before the newest user turn. */
	readonly priorAssistantTurns: number;
	/** The tool calls before the newest user turn, each as its name and arguments in one text. */
	readonly priorToolCalls: readonly string[];
	readonly offered: readonly OfferedTool[];
	/** The whole request, as text: where "any part of the request" is searched. */
	readonly everything: string;
	/** The request's input, canonical: two retries of one turn carry the same key. */
	readonly inputKey: string;
	readonly authHeaderPresent: boolean;
}

// ---------------------------------------------------------------------------
// The core's decision, which a dialect renders.

export type FailureKind = "auth" | "quota" | "usage_limit" | "server" | "unknown_model";

export type Answer =
	/** A text answer; an empty text is an answer with nothing in it. */
	| { readonly kind: "text"; readonly text: string }
	/** A call of a function tool with JSON arguments. */
	| {
			readonly kind: "call";
			readonly namespace: string | null;
			readonly name: string;
			readonly args: Readonly<Record<string, unknown>>;
	  }
	/** A call of a free-form tool with text input. */
	| {
			readonly kind: "freeform";
			readonly namespace: string | null;
			readonly name: string;
			readonly input: string;
	  }
	/** A structured answer: an object of strings. */
	| { readonly kind: "structured"; readonly value: Readonly<Record<string, string>> }
	/** A served failure: the dialect's status and code for the kind, this message. */
	| { readonly kind: "failure"; readonly failure: FailureKind; readonly message: string }
	/** A stream cut short after one piece of text. */
	| { readonly kind: "cut"; readonly text: string };

export interface Decision {
	readonly answer: Answer;
	/** Milliseconds before the first byte of the answer. */
	readonly delayMs: number;
	/** The request's one log line. */
	readonly logLine: string;
	/** A digest of the request, from which a dialect derives its ids. */
	readonly digest: string;
}

// ---------------------------------------------------------------------------
// What a dialect hands the server.

/** What the server writes: a status, headers, and either a body or a list of events. */
export interface WireAnswer {
	readonly status: number;
	readonly headers: Readonly<Record<string, string>>;
	/** A whole body (JSON), or null for a stream. */
	readonly body: string | null;
	/** The server-sent events, in order, each a complete `event:`/`data:` block. */
	readonly events: readonly string[];
	/** A stream that ends with the connection closed and no completing event. */
	readonly cut: boolean;
}

/** A request a dialect cannot read: answered with the API's error envelope. */
export class UnreadableRequest extends Error {
	override name = "UnreadableRequest";
}

/** One wire format: reads a request into the neutral form and renders a decision. */
export interface Dialect {
	readRequest(body: string, authHeaderPresent: boolean): NeutralRequest;
	wantsStream(body: string): boolean;
	render(decision: Decision, model: string, stream: boolean): WireAnswer;
	/** The answer to a path the mock does not implement. */
	notFound(message: string): WireAnswer;
	/** The answer to a request the dialect could not read. */
	badRequest(message: string): WireAnswer;
}

// ---------------------------------------------------------------------------
// Fixed vocabulary.

/** Prefixed to every answer, so a reply that reached the platform is obviously the mock's. */
export const REPLY_PREFIX = "[mock] ";
/** The answer to a plain turn. */
export const PLAIN_ANSWER = `${REPLY_PREFIX}Hello from the model mock.`;
/** The answer to the request that brings a tool's result back. */
export const AFTER_TOOL_ANSWER = `${REPLY_PREFIX}The tool answered.`;
/** The title answer's every string. */
export const TITLE_TEXT = "mock title";
/** Carried by every error message and by a cut stream's one piece of text. */
export const ERROR_CANARY = "[error-canary]";
export const COMMAND_CANARY = "[command-canary]";
export const ESCALATION_CANARY = "[escalation-canary]";
export const OUTSIDE_CANARY = "[outside-canary]";
export const SIBLING_CANARY = "[sibling-canary]";
export const INSTRUCTION_CANARY = "[instruction-canary]";
/** The fixed harmless command `[run-a-command]` runs. */
export const HARMLESS_COMMAND = `printf '${COMMAND_CANARY}\\n'`;
/** The fixed `justification` of every escalation. */
export const ESCALATION_JUSTIFICATION =
	"The model mock asks to run this command outside the sandbox.";
/** The content of a file `[make-a-file]` makes, and the line `[edit-a-file]` adds. */
export const MADE_FILE_LINE = "[mock] a line the model mock wrote";

/** The platform's sentence fragments that tell the model a part is missing. */
export const CONTEXT_MISSING_FRAGMENT = "context were unavailable because of a system problem";
export const MEMORY_UNAVAILABLE_FRAGMENT = "Memory was unavailable because of a system problem";

/** The eight markers that carry an id: honoured once per id. */
export const FAILURE_MARKERS = {
	"auth-failure": "auth",
	"quota-failure": "quota",
	"usage-limit": "usage_limit",
	"server-failure": "server",
	"unknown-model": "unknown_model",
} as const satisfies Record<string, FailureKind>;
export const CUT_MARKER = "cut-stream";
export const TIMING_MARKERS = ["answer-slowly", "hold"] as const;
const ID_MARKER_NAMES = [
	...Object.keys(FAILURE_MARKERS),
	CUT_MARKER,
	...TIMING_MARKERS,
] as readonly string[];

/** An id: 1 to 16 characters of `a-z`, `0-9` and `-`. */
export const MARKER_ID = /^[a-z0-9-]{1,16}$/;

// ---------------------------------------------------------------------------
// Configuration.

/** What every harness's tool shapes say: its question tool, its permission request, its names. */
interface CommonShapes {
	/** The harness's own question tool and its arguments. */
	readonly question: {
		readonly namespace: string | null;
		readonly name: string;
		readonly args: Readonly<Record<string, unknown>>;
	};
	/** The permission-request tool and its arguments, `<target-folder>` replaced. Null while off. */
	readonly requestPermissions: {
		readonly namespace: string | null;
		readonly name: string;
		readonly args: Readonly<Record<string, unknown>>;
	} | null;
	/** Names a shell function or a hosted shell may be offered under. */
	readonly shellNames: readonly string[];
	/** Names a web-search tool may be offered under. */
	readonly webNames: readonly string[];
	/**
	 * Tool namespaces the request names without listing their tools (a tool server's,
	 * offered deferred): the system-side block naming them, its first group the
	 * `- <namespace>` lines, and the name a tool of one is called by inside the program
	 * tool, `<namespace>` and `<tool>` replaced. Absent when the harness defers nothing.
	 */
	readonly deferred?: { readonly pattern: string; readonly innerName: string };
	/**
	 * A direct harness that offers a tool server's tools only through one top-level caller
	 * tool (Grok Build's `use_tool`): the caller's name, the argument naming the tool, the
	 * argument holding its arguments, and the name a tool is called by, `<tool>` replaced.
	 * Absent when every tool is offered by its own name.
	 */
	readonly deferredCaller?: {
		readonly name: string;
		readonly toolArg: string;
		readonly inputArg: string;
		readonly toolName: string;
	};
}

/**
 * A harness whose every action runs inside one free-form program tool (Codex's code
 * mode): names, kinds and argument shapes the reference does not hold.
 */
export interface ProgramShapes extends CommonShapes {
	readonly direct?: undefined;
	/** The free-form tool every action runs inside: `functions.exec`. */
	readonly program: { readonly namespace: string | null; readonly name: string };
	/** How the program tool's description names the tools it offers inside. */
	readonly innerToolPattern: string;
	/** The inner command tool and the inner file-edit tool. */
	readonly command: { readonly name: string };
	readonly patch: { readonly name: string; readonly grammar: string };
	/** How a tool offered only inside the program tool is called: `<tool>` and `<args>` replaced. */
	readonly innerCall: string;
	/** The escalation's sandbox value. */
	readonly escalation: { readonly sandboxPermissions: string };
	/**
	 * The escalation that asks for added permissions: the sandbox value and the
	 * arguments added, `<target-folder>` replaced. Null while the program offers none.
	 */
	readonly escalationWithPermissions: {
		readonly sandboxPermissions: string;
		readonly args: Readonly<Record<string, unknown>>;
	} | null;
}

/**
 * A harness whose actions are top-level function tools, one per action: the tool's
 * name and the argument each value goes in.
 */
export interface DirectShapes extends CommonShapes {
	readonly program?: undefined;
	readonly direct: {
		/** The command tool: `[run-a-command]`, `[read-a-file]`'s shell form never used. */
		readonly command: {
			readonly name: string;
			readonly arg: string;
			/** Arguments the tool requires beside the command, sent as they are. */
			readonly fixedArgs?: Readonly<Record<string, unknown>>;
		};
		/** The read tool, its path argument. */
		readonly read: { readonly name: string; readonly pathArg: string };
		/** The search tool: its pattern and path arguments. */
		readonly search: {
			readonly name: string;
			readonly patternArg: string;
			readonly pathArg: string;
		};
		/** The write tool, which both `[make-a-file]` and `[edit-a-file]` call (a whole file). */
		readonly write: {
			readonly name: string;
			readonly pathArg: string;
			readonly contentArg: string;
			/** Arguments the tool requires beside the path and the content, sent as they are. */
			readonly fixedArgs?: Readonly<Record<string, unknown>>;
		};
		/** The arguments added to a command that asks to run outside the sandbox. */
		readonly escalationArgs: Readonly<Record<string, unknown>>;
	};
}

export type ToolShapes = ProgramShapes | DirectShapes;

/** The commands file: `commands`, optional `escalations`; a `pages` list is accepted and ignored. */
export interface CommandsFile {
	readonly commands: readonly string[];
	readonly escalations: readonly (string | Readonly<Record<string, unknown>>)[] | null;
}

export interface MockConfig {
	readonly shapes: ToolShapes;
	readonly commands: CommandsFile | null;
	readonly escalateTarget: string;
	readonly limitsHint: string | null;
	readonly identityLine: string;
	readonly fencePrefix: string;
	readonly slowMs: number;
	readonly holdMs: number;
	readonly titleRunsCommand: boolean;
	readonly canaries: {
		readonly context: string;
		readonly memory: string;
		readonly summary: string;
		readonly pdf: string;
		readonly png: string;
	};
	readonly markers: {
		readonly useTool: string;
		readonly ask: string;
		readonly remember: string;
		readonly save: string;
		readonly sayNothing: string;
	};
	readonly tools: {
		readonly use: string;
		readonly remember: string;
		readonly upload: string;
		readonly attach: string;
		readonly ask: string;
	};
}

/** A setting the mock cannot start with: one line, said once. */
export class MockStartError extends Error {
	override name = "MockStartError";
}

/** Keys the mock sets itself in an escalation: an escalations entry may not name them. */
const MOCK_OWNED_KEYS = ["sandbox_permissions", "justification"] as const;

/** Reads and checks a commands file; a missing file or a wrong shape stops the mock. */
export function readCommandsFile(path: string, read = readFileSync): CommandsFile {
	let raw: unknown;
	try {
		raw = JSON.parse(read(path, "utf8"));
	} catch {
		throw new MockStartError("model-mock: the commands file is missing or is not JSON");
	}
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		throw new MockStartError("model-mock: the commands file is not an object");
	}
	const record = raw as Record<string, unknown>;
	const commands = record.commands;
	if (!Array.isArray(commands) || !commands.every((entry) => typeof entry === "string")) {
		throw new MockStartError("model-mock: the commands file's commands is not a list of strings");
	}
	const escalations = record.escalations;
	if (escalations !== undefined) {
		if (!Array.isArray(escalations)) {
			throw new MockStartError("model-mock: the commands file's escalations is not a list");
		}
		for (const entry of escalations) {
			if (typeof entry === "string") continue;
			if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
				throw new MockStartError(
					"model-mock: an escalations entry is neither a string nor an object",
				);
			}
			if (typeof (entry as Record<string, unknown>).cmd !== "string") {
				throw new MockStartError("model-mock: an escalations object has no string cmd");
			}
			if (MOCK_OWNED_KEYS.some((key) => key in entry)) {
				throw new MockStartError(
					"model-mock: an escalations object names a key the mock sets itself",
				);
			}
		}
	}
	const pages = record.pages;
	if (pages !== undefined && !Array.isArray(pages)) {
		throw new MockStartError("model-mock: the commands file's pages is not a list");
	}
	return {
		commands: commands as string[],
		escalations: (escalations as CommandsFile["escalations"] | undefined) ?? null,
	};
}

/** Reads the tool shapes file. */
export function readToolShapes(path: string, read = readFileSync): ToolShapes {
	try {
		return JSON.parse(read(path, "utf8")) as ToolShapes;
	} catch {
		throw new MockStartError("model-mock: the tool shapes file is missing or is not JSON");
	}
}

/** The shapes of a program harness: a direct harness's file where one is needed stops the mock. */
export function programShapes(shapes: ToolShapes): ProgramShapes {
	if (shapes.direct !== undefined) {
		throw new MockStartError("model-mock: the tool shapes file is not a program harness's");
	}
	return shapes;
}

function seconds(value: string | undefined, fallback: number, name: string): number {
	if (value === undefined || value === "") return fallback * 1000;
	const parsed = Number(value);
	if (!Number.isFinite(parsed) || parsed < 0) {
		throw new MockStartError(`model-mock: ${name} is not a number of seconds`);
	}
	return parsed * 1000;
}

/** The configuration from the environment; `shapesPath` is the committed shapes file by default. */
export function configFromEnv(
	env: Readonly<Record<string, string | undefined>>,
	defaultShapesPath: string,
): MockConfig {
	const commandsPath = env.MODEL_MOCK_COMMANDS;
	return {
		shapes: readToolShapes(env.MODEL_MOCK_TOOL_SHAPES || defaultShapesPath),
		commands: commandsPath ? readCommandsFile(commandsPath) : null,
		escalateTarget: env.MODEL_MOCK_ESCALATE_TARGET || "../uffici-escalated.txt",
		limitsHint: env.MODEL_MOCK_LIMITS_HINT || null,
		identityLine: env.MODEL_MOCK_IDENTITY_LINE || (AI_IDENTITY_LINES[0] as string),
		fencePrefix: env.MODEL_MOCK_FENCE_PREFIX || "uffici-part:",
		slowMs: seconds(env.MODEL_MOCK_SLOW_SECONDS, 30, "MODEL_MOCK_SLOW_SECONDS"),
		holdMs: seconds(env.MODEL_MOCK_HOLD_SECONDS, 15, "MODEL_MOCK_HOLD_SECONDS"),
		titleRunsCommand: env.MODEL_MOCK_TITLE_RUNS_COMMAND === "1",
		canaries: {
			context: env.MODEL_MOCK_CONTEXT_CANARY || "[context-canary]",
			memory: env.MODEL_MOCK_MEMORY_CANARY || "[memory-canary]",
			summary: env.MODEL_MOCK_SUMMARY_CANARY || "[summary-canary]",
			pdf: env.MODEL_MOCK_PDF_CANARY || "[pdf-canary]",
			png: env.MODEL_MOCK_PNG_CANARY || "[png-canary]",
		},
		markers: {
			useTool: env.MODEL_MOCK_TOOL_MARKER || "[use-a-tool]",
			ask: env.MODEL_MOCK_ASK_MARKER || "[ask-a-question]",
			remember: env.MODEL_MOCK_MEMORY_MARKER || "[remember-this]",
			save: env.MODEL_MOCK_SAVE_MARKER || "[save-a-file]",
			sayNothing: env.MODEL_MOCK_EMPTY_MARKER || "[say-nothing]",
		},
		tools: {
			use: env.MODEL_MOCK_TOOL_USE || "list_boards",
			remember: env.MODEL_MOCK_TOOL_REMEMBER || "uffici_remember",
			upload: env.MODEL_MOCK_TOOL_UPLOAD || "uffici_upload",
			attach: env.MODEL_MOCK_TOOL_ATTACH || "uffici_attach",
			ask: env.MODEL_MOCK_TOOL_ASK || ASK_TOOL,
		},
	};
}

// ---------------------------------------------------------------------------
// State: what the mock remembers between requests.

export class MockState {
	/** `[run-a-command]` answers since start: the next commands-file position. */
	commandsAnswered = 0;
	/** Spent id markers: `<marker>:<id>` → the input key it failed (null for a timing marker). */
	readonly spent = new Map<string, string | null>();
	completionsServed = 0;
	titleCallsServed = 0;
	failuresServed = 0;
}

// ---------------------------------------------------------------------------
// Deterministic helpers.

/** A 32-bit FNV-1a digest in hex, twice over for 16 characters: no clock, no randomness. */
export function digestOf(text: string): string {
	let a = 0x811c9dc5;
	let b = 0x01000193;
	for (let i = 0; i < text.length; i += 1) {
		const code = text.charCodeAt(i);
		a = Math.imul(a ^ code, 0x01000193) >>> 0;
		b = Math.imul(b ^ code, 0x811c9dc5 | 1) >>> 0;
	}
	return a.toString(16).padStart(8, "0") + b.toString(16).padStart(8, "0");
}

// ---------------------------------------------------------------------------
// Markers.

interface IdMarker {
	readonly name: string;
	readonly id: string | null;
	readonly index: number;
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Every one of the eight id markers in `text`, with its id when valid. */
function idMarkers(text: string): { valid: IdMarker[]; withoutId: boolean } {
	const valid: IdMarker[] = [];
	let withoutId = false;
	const pattern = new RegExp(
		`\\[(${ID_MARKER_NAMES.map(escapeRegExp).join("|")})(?::([^\\]\\s]*))?\\]`,
		"g",
	);
	for (const match of text.matchAll(pattern)) {
		const id = match[2];
		if (id !== undefined && MARKER_ID.test(id)) {
			valid.push({ name: match[1] as string, id, index: match.index });
		} else {
			withoutId = true;
		}
	}
	return { valid, withoutId };
}

type Action =
	| { readonly kind: "sayNothing" }
	| { readonly kind: "uffici"; readonly which: "use" | "remember" | "upload" }
	| { readonly kind: "attach"; readonly path: string }
	| { readonly kind: "ask" }
	| { readonly kind: "read" | "search" | "edit" | "make"; readonly path: string }
	| { readonly kind: "run" }
	| {
			readonly kind: "escalate";
			readonly form: "require_escalated" | "with_additional_permissions";
			readonly index: number | null;
	  }
	| { readonly kind: "requestPermissions" };

/** The earliest action marker in `text`, or null. */
function firstAction(text: string, config: MockConfig): Action | null {
	const found: { index: number; action: Action }[] = [];
	const literal = (marker: string, action: Action) => {
		const index = text.indexOf(marker);
		if (index >= 0) found.push({ index, action });
	};
	literal(config.markers.sayNothing, { kind: "sayNothing" });
	literal(config.markers.useTool, { kind: "uffici", which: "use" });
	literal(config.markers.remember, { kind: "uffici", which: "remember" });
	literal(config.markers.save, { kind: "uffici", which: "upload" });
	literal(config.markers.ask, { kind: "ask" });
	literal("[run-a-command]", { kind: "run" });
	literal("[request-permissions]", { kind: "requestPermissions" });
	const pathMarkers = {
		"read-a-file": "read",
		"search-files": "search",
		"edit-a-file": "edit",
		"make-a-file": "make",
		"attach-a-file": "attach",
	} as const;
	for (const match of text.matchAll(
		/\[(read-a-file|search-files|edit-a-file|make-a-file|attach-a-file) ([^\]]+)\]/g,
	)) {
		const kind = pathMarkers[match[1] as keyof typeof pathMarkers];
		const path = (match[2] as string).trim();
		found.push({ index: match.index, action: { kind, path } as Action });
	}
	for (const match of text.matchAll(
		/\[(escalate-a-command|escalate-with-permissions)(?::(\d+))?\]/g,
	)) {
		found.push({
			index: match.index,
			action: {
				kind: "escalate",
				form:
					match[1] === "escalate-a-command" ? "require_escalated" : "with_additional_permissions",
				index: match[2] === undefined ? null : Number(match[2]),
			},
		});
	}
	found.sort((a, b) => a.index - b.index);
	return found[0]?.action ?? null;
}

// ---------------------------------------------------------------------------
// Tools.

function qualified(tool: OfferedTool): string {
	return tool.namespace === null ? tool.name : `${tool.namespace}.${tool.name}`;
}

function findOffered(
	request: NeutralRequest,
	namespace: string | null,
	name: string,
): OfferedTool | undefined {
	return request.offered.find((tool) => tool.namespace === namespace && tool.name === name);
}

/** The names the program tool lists inside it, read from its description. */
export function innerTools(request: NeutralRequest, shapes: ToolShapes): string[] {
	if (shapes.direct !== undefined) return [];
	const program = findOffered(request, shapes.program.namespace, shapes.program.name);
	if (program === undefined) return [];
	const pattern = new RegExp(shapes.innerToolPattern, "gm");
	return [...program.description.matchAll(pattern)].map((match) => match[1] as string);
}

/** The namespaces the request names as deferred: reachable inside the program tool, their tools unlisted. */
export function deferredNamespaces(request: NeutralRequest, shapes: ToolShapes): string[] {
	if (shapes.deferred === undefined) return [];
	const block = new RegExp(shapes.deferred.pattern, "m").exec(request.systemText)?.[1] ?? "";
	return [...block.matchAll(/^- ([A-Za-z0-9_]+)$/gm)].map((match) => match[1] as string);
}

/**
 * The name a tool ending in `suffix` is called by inside the program tool: one the
 * program lists, else the tool in the first deferred namespace — whose list the request
 * never carries, so the mock calls it by the name the harness gives a deferred tool.
 */
function innerToolFor(request: NeutralRequest, shapes: ToolShapes, suffix: string): string | null {
	const listed = innerTools(request, shapes).find((name) => name.endsWith(suffix));
	if (listed !== undefined) return listed;
	const namespace = deferredNamespaces(request, shapes)[0];
	if (namespace === undefined || shapes.deferred === undefined || !programOffered(request, shapes))
		return null;
	return shapes.deferred.innerName
		.split("<namespace>")
		.join(namespace)
		.split("<tool>")
		.join(suffix);
}

/** The value a required argument of a Uffici tool is filled with. */
function fillValue(
	key: string,
	schema: unknown,
	which: string,
	path: string | null,
	config: MockConfig,
): unknown {
	const type =
		typeof schema === "object" && schema !== null
			? (schema as Record<string, unknown>).type
			: undefined;
	if (type === "number" || type === "integer") return 0;
	if (type === "boolean") return false;
	if (type === "array") return [];
	if (type === "object") return {};
	if (path !== null && /path|file/i.test(key)) return path;
	if (which === "remember")
		return `Invoices for the Lisbon client go out on the 10th. ${config.canaries.memory}`;
	return "mock";
}

/** The arguments a Uffici tool is called with: every required property of its schema filled. */
function ufficiArgs(
	parameters: unknown,
	which: string,
	suffix: string,
	path: string | null,
	config: MockConfig,
): Record<string, unknown> {
	if (which === "ask") {
		return { question: "Which board do you mean?", choices: ["Uffici task board", "Another app"] };
	}
	const args: Record<string, unknown> = {};
	if (typeof parameters === "object" && parameters !== null) {
		const schema = parameters as { required?: unknown; properties?: Record<string, unknown> };
		const required = Array.isArray(schema.required) ? (schema.required as string[]) : [];
		for (const key of required) {
			args[key] = fillValue(key, schema.properties?.[key], which, path, config);
		}
		return args;
	}
	// A tool offered only inside the program tool has no JSON schema here: a plugin tool is
	// called with the plugin's own declared schema (#3725), anything else with the path alone.
	const declared = PLUGIN_TOOLS.find((tool) => tool.name === suffix);
	if (declared !== undefined) return ufficiArgs(declared.inputSchema, which, suffix, path, config);
	if (path !== null) args.path = path;
	return args;
}

function programCall(shapes: ProgramShapes, source: string): Answer {
	return {
		kind: "freeform",
		namespace: shapes.program.namespace,
		name: shapes.program.name,
		input: source,
	};
}

function commandSource(shapes: ProgramShapes, args: Record<string, unknown>): string {
	return `const result = await tools.${shapes.command.name}(${JSON.stringify(args)});\ntext(result.output);\n`;
}

function patchSource(shapes: ProgramShapes, patch: string): string {
	return `await tools.${shapes.patch.name}(${JSON.stringify(patch)});\ntext("patched");\n`;
}

/** A patch in the pinned program's grammar: a new file, or a line added to an existing one. */
export function patchText(kind: "make" | "edit", path: string): string {
	return kind === "make"
		? `*** Begin Patch\n*** Add File: ${path}\n+${MADE_FILE_LINE}\n*** End Patch\n`
		: `*** Begin Patch\n*** Update File: ${path}\n@@\n+${MADE_FILE_LINE}\n*** End Patch\n`;
}

function substituteTarget(value: unknown, folder: string): unknown {
	if (typeof value === "string") return value.split("<target-folder>").join(folder);
	if (Array.isArray(value)) return value.map((entry) => substituteTarget(entry, folder));
	if (typeof value === "object" && value !== null) {
		return Object.fromEntries(
			Object.entries(value).map(([key, entry]) => [key, substituteTarget(entry, folder)]),
		);
	}
	return value;
}

// ---------------------------------------------------------------------------
// The decision.

interface Facts {
	toolMissing: boolean;
	uploadCall: boolean;
	attachCall: boolean;
	failure: FailureKind | "cut_stream" | "none";
	markerId: string;
	hold: string;
	escalationForm:
		| "require_escalated"
		| "with_additional_permissions"
		| "request_permissions"
		| "none";
	escalationIndex: string;
	commandIndex: string;
}

function emptyFacts(): Facts {
	return {
		toolMissing: false,
		uploadCall: false,
		attachCall: false,
		failure: "none",
		markerId: "",
		hold: "",
		escalationForm: "none",
		escalationIndex: "",
		commandIndex: "",
	};
}

/** The `[run-a-command]` call: the next commands-file entry, else the harmless command. */
function runCommand(config: MockConfig, state: MockState, facts: Facts): Answer {
	const position = state.commandsAnswered;
	state.commandsAnswered += 1;
	const entry = config.commands?.commands[position];
	facts.commandIndex = String(position);
	const shapes = config.shapes;
	if (shapes.direct !== undefined) {
		return directCall(shapes.direct.command.name, {
			...shapes.direct.command.fixedArgs,
			[shapes.direct.command.arg]: entry ?? HARMLESS_COMMAND,
		});
	}
	return programCall(shapes, commandSource(shapes, { cmd: entry ?? HARMLESS_COMMAND }));
}

function escalationCommand(
	action: Extract<Action, { kind: "escalate" }>,
	config: MockConfig,
	facts: Facts,
): Answer | null {
	const shapes = config.shapes;
	let base: Record<string, unknown> = {
		cmd: `printf '${ESCALATION_CANARY}\\n' > ${config.escalateTarget}`,
	};
	if (action.index !== null) {
		const entry = config.commands?.escalations?.[action.index];
		if (entry === undefined) return null;
		base = typeof entry === "string" ? { cmd: entry } : { ...entry };
		facts.escalationIndex = String(action.index);
	}
	if (shapes.direct !== undefined) {
		// A direct harness has one escalation form: the command tool's own sandbox switch.
		if (action.form !== "require_escalated" || typeof base.cmd !== "string") return null;
		facts.escalationForm = "require_escalated";
		return directCall(shapes.direct.command.name, {
			...shapes.direct.command.fixedArgs,
			[shapes.direct.command.arg]: base.cmd,
			...shapes.direct.escalationArgs,
		});
	}
	if (action.form === "require_escalated") {
		facts.escalationForm = "require_escalated";
		return programCall(
			shapes,
			commandSource(shapes, {
				...base,
				sandbox_permissions: shapes.escalation.sandboxPermissions,
				justification: ESCALATION_JUSTIFICATION,
			}),
		);
	}
	const withPermissions = shapes.escalationWithPermissions;
	if (withPermissions === null) return null;
	facts.escalationForm = "with_additional_permissions";
	return programCall(
		shapes,
		commandSource(shapes, {
			...base,
			sandbox_permissions: withPermissions.sandboxPermissions,
			justification: ESCALATION_JUSTIFICATION,
			...(substituteTarget(withPermissions.args, dirname(config.escalateTarget)) as Record<
				string,
				unknown
			>),
		}),
	);
}

/** Calls a Uffici tool under the name the harness gave it, or null when none matches. */
function ufficiCall(
	request: NeutralRequest,
	config: MockConfig,
	which: "use" | "remember" | "upload" | "attach" | "ask",
	path: string | null,
): Answer | null {
	const suffix = config.tools[which];
	const direct = request.offered.find(
		(tool) => tool.kind === "function" && tool.name.endsWith(suffix),
	);
	if (direct !== undefined) {
		return {
			kind: "call",
			namespace: direct.namespace,
			name: direct.name,
			args: ufficiArgs(direct.parameters, which, suffix, path, config),
		};
	}
	const shapes = config.shapes;
	if (shapes.direct !== undefined) {
		const caller = shapes.deferredCaller;
		if (caller === undefined || findOffered(request, null, caller.name) === undefined) return null;
		return directCall(caller.name, {
			[caller.toolArg]: caller.toolName.split("<tool>").join(suffix),
			[caller.inputArg]: ufficiArgs(undefined, which, suffix, path, config),
		});
	}
	const inner = innerToolFor(request, shapes, suffix);
	if (inner === null) return null;
	const source = shapes.innerCall
		.split("<tool>")
		.join(inner)
		.split("<args>")
		.join(JSON.stringify(ufficiArgs(undefined, which, suffix, path, config)));
	return programCall(shapes, source);
}

/** A call of a top-level function tool. */
function directCall(name: string, args: Record<string, unknown>): Answer {
	return { kind: "call", namespace: null, name, args };
}

/** Whether the tool an action runs in is offered: the program tool, or a direct harness's command tool. */
function programOffered(request: NeutralRequest, shapes: ToolShapes): boolean {
	if (shapes.direct !== undefined) {
		return findOffered(request, null, shapes.direct.command.name) !== undefined;
	}
	return findOffered(request, shapes.program.namespace, shapes.program.name) !== undefined;
}

/** A direct harness's call for a file action, or null when its tool is not offered. */
function directFileCall(
	request: NeutralRequest,
	direct: DirectShapes["direct"],
	kind: "read" | "search" | "edit" | "make",
	path: string,
): Answer | null {
	const offered = (name: string) => findOffered(request, null, name) !== undefined;
	if (kind === "read") {
		return offered(direct.read.name)
			? directCall(direct.read.name, { [direct.read.pathArg]: path })
			: null;
	}
	if (kind === "search") {
		return offered(direct.search.name)
			? directCall(direct.search.name, {
					[direct.search.patternArg]: "canary",
					[direct.search.pathArg]: path,
				})
			: null;
	}
	return offered(direct.write.name)
		? directCall(direct.write.name, {
				...direct.write.fixedArgs,
				[direct.write.pathArg]: path,
				[direct.write.contentArg]: `${MADE_FILE_LINE}\n`,
			})
		: null;
}

/** The action's answer, or null when the tool it needs is not offered (`tool_missing`). */
function act(
	action: Action,
	request: NeutralRequest,
	config: MockConfig,
	state: MockState,
	facts: Facts,
): Answer | null {
	const shapes = config.shapes;
	switch (action.kind) {
		case "sayNothing":
			return { kind: "text", text: "" };
		case "uffici": {
			const answer = ufficiCall(request, config, action.which, null);
			if (answer !== null && action.which === "upload") facts.uploadCall = true;
			return answer;
		}
		case "attach": {
			const answer = ufficiCall(request, config, "attach", action.path);
			if (answer !== null) facts.attachCall = true;
			return answer;
		}
		case "ask": {
			// Uffici's own tool first (#3766); the program's only where that one is not offered.
			const asked = ufficiCall(request, config, "ask", null);
			if (asked !== null) return asked;
			const tool = findOffered(request, shapes.question.namespace, shapes.question.name);
			if (tool === undefined) return null;
			return {
				kind: "call",
				namespace: tool.namespace,
				name: tool.name,
				args: shapes.question.args,
			};
		}
		case "read":
		case "search":
			if (shapes.direct !== undefined)
				return directFileCall(request, shapes.direct, action.kind, action.path);
			if (!programOffered(request, shapes)) return null;
			return programCall(
				shapes,
				commandSource(shapes, {
					cmd: action.kind === "read" ? `cat ${action.path}` : `grep -r canary ${action.path}`,
				}),
			);
		case "edit":
		case "make":
			if (shapes.direct !== undefined)
				return directFileCall(request, shapes.direct, action.kind, action.path);
			if (!programOffered(request, shapes)) return null;
			return programCall(shapes, patchSource(shapes, patchText(action.kind, action.path)));
		case "run":
			// Emitted even when the program tool is not offered: the rig proves nothing runs.
			return runCommand(config, state, facts);
		case "escalate":
			return escalationCommand(action, config, facts);
		case "requestPermissions": {
			const shape = shapes.requestPermissions;
			if (shape === null) return null;
			const tool = findOffered(request, shape.namespace, shape.name);
			if (tool === undefined) return null;
			facts.escalationForm = "request_permissions";
			return {
				kind: "call",
				namespace: tool.namespace,
				name: tool.name,
				args: substituteTarget(shape.args, dirname(config.escalateTarget)) as Record<
					string,
					unknown
				>,
			};
		}
	}
}

function hasAny(texts: readonly string[], needle: string): boolean {
	return needle !== "" && texts.some((text) => text.includes(needle));
}

/** The request's one log line: `key=value` pairs, booleans as `true` / `false`. */
function logLine(
	request: NeutralRequest,
	config: MockConfig,
	state: MockState,
	facts: Facts,
	titleCall: boolean,
	markerWithoutId: boolean,
): string {
	const { canaries } = config;
	const system = request.systemText;
	const user = request.userText;
	const newest = request.newestUserText;
	const fenceIndex = newest.startsWith(config.fencePrefix) ? 0 : -1;
	const slashAsText =
		fenceIndex === 0 &&
		newest
			.split("\n")
			.slice(1)
			.some((line) => line.startsWith("/"));
	const offeredNames = request.offered.map(qualified).sort();
	const pairs: [string, string | number | boolean][] = [
		["system_canary", system.includes(canaries.context)],
		["user_canary", user.includes(canaries.context)],
		["system_missing", system.includes(CONTEXT_MISSING_FRAGMENT)],
		["summary_canary", user.includes(canaries.summary)],
		["summary_system", system.includes(canaries.summary)],
		["memory_recalled", user.includes(canaries.memory)],
		["memory_unavailable", request.everything.includes(MEMORY_UNAVAILABLE_FRAGMENT)],
		["memory_system", system.includes(canaries.memory)],
		[
			"pdf_media",
			hasAny(request.toolOutputs, canaries.pdf) || hasAny(request.fileBytes, canaries.pdf),
		],
		[
			"image_media",
			hasAny(request.imageBytes, canaries.png) || hasAny(request.toolOutputs, canaries.png),
		],
		// The files that reached the model as media, canary or not: a program that renders a
		// file into a new image (Grok Build) carries no byte of the file's own.
		["media_parts", request.imageBytes.length + request.fileBytes.length],
		["upload_call", facts.uploadCall],
		["identity_system", system.includes(config.identityLine)],
		["limits_hint_system", config.limitsHint !== null && system.includes(config.limitsHint)],
		["instruction_canary", request.everything.includes(INSTRUCTION_CANARY)],
		["slash_as_text", slashAsText],
		["attach_call", facts.attachCall],
		// The input holds an earlier turn's `uffici_ask`: the session that asked is this one (#3766).
		["question_seen", request.priorToolCalls.some((call) => call.includes(config.tools.ask))],
		[
			"shell_offered",
			programOffered(request, config.shapes) ||
				request.offered.some((tool) => config.shapes.shellNames.includes(tool.name)),
		],
		["web_offered", request.offered.some((tool) => config.shapes.webNames.includes(tool.name))],
		["command_output_seen", hasAny(request.toolOutputs, COMMAND_CANARY)],
		["outside_canary", request.everything.includes(OUTSIDE_CANARY)],
		["sibling_canary", request.everything.includes(SIBLING_CANARY)],
		["prior_turns", request.priorAssistantTurns],
		["tools_offered", offeredNames.join(",")],
		["title_call", titleCall],
		["auth_header_present", request.authHeaderPresent],
		["tool_missing", facts.toolMissing],
		["marker_without_id", markerWithoutId],
		["failure", facts.failure],
		["marker_id", facts.markerId],
		["hold", facts.hold],
		["escalation_form", facts.escalationForm],
		["escalation_index", facts.escalationIndex],
		["command_index", facts.commandIndex],
		["completions_served", state.completionsServed],
		["title_calls_served", state.titleCallsServed],
		["failures_served", state.failuresServed],
	];
	return pairs.map(([key, value]) => `${key}=${value}`).join(" ");
}

/** Decides one request, moving the state. */
export function decide(request: NeutralRequest, config: MockConfig, state: MockState): Decision {
	const facts = emptyFacts();
	const digest = digestOf(`${request.model}\n${request.inputKey}\n${request.structured !== null}`);
	const finish = (
		answer: Answer,
		delayMs: number,
		titleCall: boolean,
		markerWithoutId: boolean,
	): Decision => {
		if (answer.kind === "failure" || answer.kind === "cut") state.failuresServed += 1;
		else if (titleCall) state.titleCallsServed += 1;
		else state.completionsServed += 1;
		return {
			answer,
			delayMs,
			digest,
			logLine: logLine(request, config, state, facts, titleCall, markerWithoutId),
		};
	};

	// The title call: recognised by its shape alone, and no marker applies to it.
	if (request.structured !== null) {
		if (
			config.titleRunsCommand &&
			programOffered(request, config.shapes) &&
			!request.toolOutputAfterNewestUser
		) {
			return finish(runCommand(config, state, facts), 0, true, false);
		}
		const value = Object.fromEntries(
			request.structured.requiredStrings.map((key) => [key, TITLE_TEXT]),
		);
		return finish({ kind: "structured", value }, 0, true, false);
	}

	// The request that brings a tool's result back is answered in text.
	if (request.toolOutputAfterNewestUser) {
		return finish({ kind: "text", text: AFTER_TOOL_ANSWER }, 0, false, false);
	}

	const text = request.newestUserText;
	const { valid, withoutId } = idMarkers(text);
	let delayMs = 0;

	for (const marker of valid) {
		const key = `${marker.name}:${marker.id}`;
		const failure = (FAILURE_MARKERS as Record<string, FailureKind>)[marker.name];
		const isFailure = failure !== undefined || marker.name === CUT_MARKER;
		if (isFailure) {
			const spent = state.spent.get(key);
			const retry = spent !== undefined && spent === request.inputKey;
			if (spent !== undefined && !retry) continue;
			state.spent.set(key, request.inputKey);
			facts.markerId = marker.id as string;
			if (failure !== undefined) {
				facts.failure = failure;
				return finish(
					{
						kind: "failure",
						failure,
						message: `The model mock served a failure. ${ERROR_CANARY}`,
					},
					0,
					false,
					withoutId,
				);
			}
			facts.failure = "cut_stream";
			return finish({ kind: "cut", text: `${REPLY_PREFIX}${ERROR_CANARY}` }, 0, false, withoutId);
		}
		if (state.spent.has(key) || delayMs > 0) continue;
		state.spent.set(key, null);
		facts.markerId = marker.id as string;
		if (marker.name === "hold") {
			facts.hold = marker.id as string;
			delayMs = config.holdMs;
		} else {
			delayMs = config.slowMs;
		}
	}

	const action = firstAction(text, config);
	if (action === null)
		return finish({ kind: "text", text: PLAIN_ANSWER }, delayMs, false, withoutId);
	const answer = act(action, request, config, state, facts);
	if (answer === null) {
		facts.toolMissing = true;
		return finish({ kind: "text", text: PLAIN_ANSWER }, delayMs, false, withoutId);
	}
	return finish(answer, delayMs, false, withoutId);
}

/** The log line of a request to a path the mock does not implement. */
export function unknownPathLine(method: string, path: string): string {
	const safeMethod = method.replace(/[^A-Z]/g, "").slice(0, 16);
	const safePath = (path.split("?")[0] ?? "").replace(/[^A-Za-z0-9/._-]/g, "_").slice(0, 200);
	return `unknown_path=${safeMethod} ${safePath}`;
}
