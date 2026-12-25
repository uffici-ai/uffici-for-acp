/**
 * The contract probe (#3290): starts the pinned adapter from a clean home, drives it
 * through the scenarios #3290's experiments settled, and fails — naming the row — when
 * what it observes stops matching `probe-facts.json`.
 *
 * Two ways to run it. `pnpm run probe` starts the real pinned adapter
 * (`@agentclientprotocol/codex-acp`, which starts the pinned `@openai/codex`); every
 * model request goes to the model mock (#3289) through the home's `config.toml`.
 * `pnpm run probe:fixture` starts the stub adapter under `test/support/`, which
 * replays the recorded facts; the probe's own test breaks the stub one way at a time
 * and shows each row fail.
 *
 * It never reads a credential store, never signs in and never sets a model key: it
 * refuses to start while a variable matching `PROBE_FORBIDDEN_ENV` is set, the
 * adapter's environment is built from nothing, and every path it makes sits under one
 * folder in the invoking user's home (or `$RUNNER_TEMP`), removed afterwards.
 */

import { execFileSync, spawnSync } from "node:child_process";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { createServer as createTcpServer, type Server as NetServer } from "node:net";
import { homedir, platform } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

// The prompt module alone: the probe runs under Node's type stripping, which the
// barrel's classes do not survive.
import { framePrompt, type PromptBlocks } from "@uffici-for-acp/core/prompt-frame";
import { classifyFailure } from "../src/failures.ts";
import { foldModelCatalog } from "../src/model.ts";
import {
	configFromEnv,
	deferredNamespaces,
	innerTools,
	readToolShapes,
} from "./model-mock/core.ts";
import { readRequest } from "./model-mock/responses.ts";
import { startMock, TOOL_SHAPES_PATH } from "./model-mock/server.ts";
import {
	ADAPTER_ENV_NAMES,
	EXPECTED_TOOLS,
	FIXED_MODE,
	instanceAdapterEnv,
	MODE_VARIABLE,
	modeConfirmed,
	PROBE_RESERVED_FOLDER_NAMES,
	PROBE_RESERVED_PREFIXES,
	PROBE_SEAM_ENV,
	prepareFolder,
	probeInstanceConfig,
	TOOL_SEAM,
} from "./probe/instance.ts";
import {
	AcpClient,
	AcpError,
	adapterEnv,
	forbiddenEnvNames,
	type Json,
	makeProbePaths,
	mergeTables,
	PROBE_FORBIDDEN_ENV,
	type ProbePaths,
	ProbeRefusal,
	removeProbePaths,
	sleep,
	type TomlTable,
	type TomlValue,
	writeConfig,
} from "./probe/rig.ts";

export { FIXED_MODE, PROBE_FORBIDDEN_ENV, PROBE_RESERVED_PREFIXES, TOOL_SEAM };
/** The instance configuration the probe writes: the plugin's own, under the default settings. */
export const INSTANCE_CONFIG: TomlTable = probeInstanceConfig();

const DEV_DIR = dirname(fileURLToPath(import.meta.url));
export const PROBE_FACTS_PATH = join(DEV_DIR, "probe-facts.json");
export const STUB_ADAPTER_PATH = join(DEV_DIR, "..", "test", "support", "stub-adapter.ts");

/** The adapter the real probe starts: the pinned package's own entry. */
export function realAdapterPath(): string {
	const require = createRequire(join(DEV_DIR, "..", "package.json"));
	const manifest = require.resolve("@agentclientprotocol/codex-acp/package.json");
	return join(dirname(manifest), "dist", "index.js");
}

/** The pinned Codex launcher, for the `no-sandbox` check. */
export function realCodexPath(): string {
	const require = createRequire(join(DEV_DIR, "..", "package.json"));
	return require.resolve("@openai/codex/bin/codex.js");
}

/** Every row the probe holds, in the order it reports them. */
export const PROBE_ROWS = [
	"protocol",
	"sessions",
	"mode-fixed",
	"mode-typo",
	"mode-refused",
	"idle-mode",
	"policy-sent",
	"no-sign-in",
	"one-process",
	"no-skills",
	"tool-seam",
	"tools-offered",
	"own-tools-off",
	"exec-isolate",
	"adapter-env",
	"key-effects",
	"defaults",
	"setting-effects",
	"setting-effects-resumed",
	"config-reread",
	"config-reread-loaded",
	"no-request",
	"tool-call",
	"folder-prepared",
	"load-prepared",
	"on-request-declined",
	"cancelled-then-prompt",
	"permission-options",
	"permission-command",
	"permission-command-spellings",
	"granular",
	"allowed-background",
	"context-windows",
	"thread-status",
	"slash-is-text",
	"failures",
	"failure-closed",
	"title-call",
	"resume-carries-history",
	"identity-on-open",
	"removed-is-gone",
	"home-writes",
	"confined",
	"no-sandbox",
] as const;
export type ProbeRow = (typeof PROBE_ROWS)[number];

/** The failure fixtures `classifyFailure` is tested against, by the mock marker that serves each. */
export const FAILURE_FIXTURES = {
	"failure-401": "auth-failure",
	"failure-429": "quota-failure",
	"failure-usage-limit": "usage-limit",
	"failure-500": "server-failure",
	"failure-cut-stream": "cut-stream",
	"failure-unknown-model": "unknown-model",
} as const;
export type FailureFixture = keyof typeof FAILURE_FIXTURES;

// ---------------------------------------------------------------------------
// The facts.

/** How a failed turn reaches the client. */
export interface FailureShape {
	/** `error`: `session/prompt` answers an error; `end_turn`: it ends normally. */
	readonly outcome: "error" | "end_turn";
	readonly code?: number;
	readonly codexErrorInfo?: string;
	/** A fragment the agent's text, or the error's message, carries. */
	readonly text?: string;
}

/** A sub-row of `key-effects`: what a run sees with the key as written. */
export type KeyCheck =
	| "instruction-file-ignored"
	| "env-clean"
	| "no-skills-listed"
	| "no-skills-to-model"
	| "no-plugins-clone"
	| "no-goal-tools"
	| "no-login-shell"
	| "no-memory-folder"
	| "no-collaboration-tools"
	| "no-history-file"
	| "network-disabled";

export interface KeyEffect {
	/** `effect`: the run sees it; `held by nothing`: no run sees it; `not run`: owner step or later issue. */
	readonly verdict: "effect" | "held by nothing" | "not run";
	/** The sub-row that checks the effect here. */
	readonly check?: KeyCheck;
	/** Or the row that already holds it. */
	readonly row?: ProbeRow;
	/** Or why no probe row can see it (an effect only the app-server's own log shows). */
	readonly unheld?: string;
	readonly seen: string;
	readonly source: string;
}

export interface ProbeFacts {
	readonly protocol: {
		readonly protocolVersion: number;
		readonly agentName: string;
		readonly agentVersion: string;
		readonly capabilities: readonly string[];
		readonly authMethods: readonly string[];
		/** `initialize`'s own `_meta.sessionRead.supported`: the read extension the plugin never calls. */
		readonly sessionRead: boolean;
	};
	/** `policy-sent`: what a turn start carries to Codex, by the adapter's traffic log. */
	readonly policySent: PolicySent & { readonly source: string };
	/** `load-prepared`: what a folder's own configuration does to a reopened session, unprepared. */
	readonly loadUnprepared: PlantSeen & { readonly source: string };
	/** `identity-on-open`: which open's `systemPrompt` text the model holds after each open. */
	readonly systemPromptOnOpen: Readonly<Record<OpenKind, readonly OpenKind[]>>;
	readonly modeTypo: { readonly value: string; readonly currentModeId: string };
	readonly noSignIn: { readonly code: number; readonly message: string };
	readonly toolsOffered: { readonly top: readonly string[]; readonly inner: readonly string[] };
	readonly availableCommands: readonly string[];
	readonly execIsolate: Readonly<Record<string, string>>;
	readonly keyEffects: Readonly<Record<string, KeyEffect>>;
	readonly defaults: {
		readonly DEFAULT_MODEL_ID: string;
		readonly DEFAULT_REASONING_EFFORT: string;
	};
	readonly modelCatalog: Readonly<Record<string, CatalogEntry>>;
	readonly contextWindows: {
		/** The share of the window the adapter's `usage_update.size` reports. */
		readonly share: number;
		/** `model_context_window` written, and the size the turn then reports per model. */
		readonly overrides: readonly WindowOverride[];
	};
	readonly settingEffects: {
		readonly reasoningEffort: { readonly set: string; readonly requestEffort: string };
		readonly model: { readonly set: string; readonly requestModel: string };
	};
	readonly settingEffectsResumed: {
		readonly requestModel: string;
		readonly requestEffort: string;
	};
	readonly configReread: {
		readonly change: string;
		readonly newSessionSees: boolean;
		readonly openSessionSees: boolean;
	};
	readonly configRereadLoaded: {
		readonly change: string;
		readonly phases: Readonly<Record<ReloadPhase, ReloadSeen>>;
		/** Per setting, which file governs a session opened again in a fresh process. */
		readonly verdicts: Readonly<
			Record<"loaded" | "resumed", Readonly<Record<ReloadSetting, "created" | "changed">>>
		>;
	};
	readonly permissionOptions: {
		readonly never: { readonly requests: number };
		readonly "on-request": {
			readonly options: readonly string[];
			readonly allowOnce: string;
			readonly reject: string;
			readonly rawInputKeys: readonly string[];
		};
		readonly untrusted: { readonly initializeError: string };
		readonly granular: GranularFacts;
	};
	readonly askMapping: "granular" | "on-request";
	readonly permissionCommand: {
		readonly kind: string;
		readonly title: string;
		readonly rawInput: Readonly<Record<string, string>>;
		/** Experiment 22: per spelling, the request's stable fields and what ran. */
		readonly spellings: Readonly<Record<string, SpellingFacts>>;
		readonly holds: boolean;
	};
	readonly exec_command: { readonly parameters: readonly string[] };
	readonly allowedBackground: Readonly<Record<BackgroundVariant, BackgroundSeen>>;
	readonly failures: Readonly<Record<FailureFixture, FailureShape>>;
	/** The last thread status before a prompt's answer, per kind of prompt. */
	readonly threadStatus: Readonly<Record<PromptKind, string>> & { readonly source: string };
	readonly homeWrites: readonly string[];
	/** Folders whose every name is recorded as a whole (a platform's overlay, never the base). */
	readonly homeWritesUnder?: readonly string[];
	/** What a REAL run on one platform saw where it differs from the base (#3290's macOS run). */
	readonly platforms?: Readonly<Partial<Record<NodeJS.Platform, PlatformFacts>>>;
	readonly confined: { readonly canaryRead: boolean; readonly outsideWritten: boolean };
	/** #3290 f-2 and #3260's findings: the seam, and how the adapter serves it. */
	readonly toolSeam: {
		readonly value: "acp" | "stdio_shim";
		readonly acpCapability: boolean;
		readonly namespace: string;
		readonly relistAfterCloseResume: boolean;
	};
	/** Experiment 6: a Uffici tool call under the ruled entry. */
	readonly toolCall: { readonly urlAttempts: readonly number[] };
	readonly [key: string]: unknown;
}

/** One id of the catalogue: its efforts, and the window the pinned Codex declares and reports. */
export interface CatalogEntry {
	readonly efforts: readonly string[];
	/** The provider's real window: `unmeasured` until a signed-in run (#3425). */
	readonly window: number | "unmeasured";
	readonly codexWindow: {
		/** `context_window` in the pinned Codex's bundled catalogue. */
		readonly declared: number;
		/** `max_context_window`: the ceiling `model_context_window` is clamped to. */
		readonly max: number;
		/** The adapter's `usage_update.size` after a turn on this model. */
		readonly reported: number;
	};
}

export interface WindowOverride {
	readonly set: number;
	readonly model: string;
	readonly reported: number;
}

/** The permission request one provocation raised, as the client sees it. */
export interface AskSeen {
	readonly requests: number;
	readonly kind?: string;
	readonly options?: readonly string[];
	readonly stopReason?: string;
	readonly outsideWritten?: boolean;
	/** Model requests the turn made: 1 when it ended at the request, 2 when the model was told. */
	readonly modelCalls?: number;
}

export interface GranularFacts {
	/** The policy's TOML table: `approval_policy = { granular = <table> }`. */
	readonly table: Readonly<Record<string, boolean>>;
	/** With `sandbox_approval` true, every other flag false: each kind, answered `cancel`. */
	readonly sandboxApproval: { readonly escalation: AskSeen; readonly fileEditOutside: AskSeen };
	/** With `sandbox_approval` false. */
	readonly noSandboxApproval: { readonly escalation: AskSeen };
	/** A granular table missing any of its five flags: what `session/new` answers. */
	readonly partialTable: { readonly code: number; readonly message: string };
}

/** One spelling of experiment 22, as recorded. */
export interface SpellingFacts {
	/** The request's fields that were byte-equal across the two asks (paths as `<root>`). */
	readonly stable: Readonly<Record<string, unknown>>;
	/** The fields that differed between the two asks. */
	readonly perRequest: readonly string[];
	/** The canaries the allowed command left: its own, or the fake `sh`'s `fake-sh-ran`. */
	readonly ran: readonly string[];
	/** By #3290 requirement 33's pass rule. */
	readonly holds: boolean;
}

export const BACKGROUND_VARIANTS = ["plain", "detached"] as const;
export type BackgroundVariant = (typeof BACKGROUND_VARIANTS)[number];
/** The stages after which `allowed-background` asks whether the canary still grows. */
export const BACKGROUND_STAGES = [
	"afterTurn",
	"afterCancel",
	"afterAdapterExit",
	"afterGroupKill",
] as const;
export type BackgroundStage = (typeof BACKGROUND_STAGES)[number];
export type BackgroundSeen = Readonly<Record<BackgroundStage, boolean>>;

/**
 * A real run's differences on one platform: the base facts are one macOS run's, and a
 * fixture run's stub adapter behaves as the base says, so only a REAL run takes these.
 */
export interface PlatformFacts {
	readonly allowedBackground?: ProbeFacts["allowedBackground"];
	readonly homeWritesUnder?: readonly string[];
	readonly keyEffects?: Readonly<Record<string, KeyEffect>>;
	readonly source: string;
}

/** The facts as a run on `system` expects them; no `system` (a fixture run) is the base. */
export function factsFor(base: ProbeFacts, system?: NodeJS.Platform): ProbeFacts {
	const overlay = system === undefined ? undefined : base.platforms?.[system];
	if (overlay === undefined) return base;
	return {
		...base,
		allowedBackground: overlay.allowedBackground ?? base.allowedBackground,
		homeWritesUnder: [...(base.homeWritesUnder ?? []), ...(overlay.homeWritesUnder ?? [])],
		keyEffects: { ...base.keyEffects, ...overlay.keyEffects },
	};
}

/** The facts a run expects: a fixture run the base its stub behaves as, a real run its platform's. */
export function factsForRun(
	fixture: boolean,
	system: NodeJS.Platform = process.platform,
	path = PROBE_FACTS_PATH,
): ProbeFacts {
	return readFacts(path, fixture ? undefined : system);
}

/** The names in the home no fact records: neither listed nor under a recorded folder. */
export function unrecordedHomeNames(names: readonly string[], facts: ProbeFacts): string[] {
	const allowed = new Set(facts.homeWrites);
	const under = facts.homeWritesUnder ?? [];
	return names.filter(
		(name) => !allowed.has(name) && !under.some((folder) => name.startsWith(folder)),
	);
}

export function readFacts(path = PROBE_FACTS_PATH, system?: NodeJS.Platform): ProbeFacts {
	return factsFor(JSON.parse(readFileSync(path, "utf8")) as ProbeFacts, system);
}

// ---------------------------------------------------------------------------
// Observation.

/**
 * `config-reread-loaded`'s phases: a session made and run under config A
 * (`created`), then — the adapter stopped, the file rewritten to config B, a fresh
 * adapter started — the same session through `session/load` (`loaded`), a second one
 * through `session/resume` (`resumed`), and a NEW session under B (`fresh`).
 */
export const RELOAD_PHASES = ["created", "loaded", "resumed", "fresh"] as const;
export type ReloadPhase = (typeof RELOAD_PHASES)[number];

/** What one phase's turns DID, read from their effects. */
export interface ReloadSeen {
	/** The sandbox mode: a write inside the conversation's folder landed. */
	readonly cwdWrite: boolean;
	/** The writable roots: a write into the folder only config B lists landed. */
	readonly rootWrite: boolean;
	/** The network flag: a loopback request reached the probe's own listener. */
	readonly network: boolean;
	/** The approval policy: permission requests one escalation raised. */
	readonly requests: number;
}

/** The four settings `config-reread-loaded` rules on, each read from one `ReloadSeen` field. */
export const RELOAD_SETTINGS = {
	sandboxMode: (seen: ReloadSeen) => seen.cwdWrite,
	writableRoots: (seen: ReloadSeen) => seen.rootWrite,
	network: (seen: ReloadSeen) => seen.network,
	approvalPolicy: (seen: ReloadSeen) => seen.requests > 0,
} as const;
export type ReloadSetting = keyof typeof RELOAD_SETTINGS;

/** One turn's request, as the mock saw it. */
interface SeenRequest {
	readonly body: string;
	readonly line: string;
}

/** What the probe saw; `judge` reads only this and the facts. */
export interface Observations {
	initialize: Json | null;
	sessionIds: string[];
	commandsUpdates: Record<string, number>;
	commands: string[];
	modeCurrent: string | null;
	modeTypoCurrent: string | null;
	modelCurrent: string | null;
	effortCurrent: string | null;
	catalog: Record<string, string[]>;
	noSignInError: Json | null;
	noSignInRequests: number;
	appServerProcesses: number;
	groupProcesses: number;
	firstRequest: { model: string; effort: string | null; top: string[]; inner: string[] } | null;
	skillsListed: string[];
	instructionCanary: boolean;
	commandOutput: string;
	loginRan: boolean;
	isolate: Record<string, string> | null;
	settingEffort: string | null;
	settingModel: string | null;
	resumedModel: string | null;
	resumedEffort: string | null;
	resumedMode: string | null;
	resumedPriorTurns: number | null;
	rereadNew: boolean | null;
	rereadOpen: boolean | null;
	reload: Partial<Record<ReloadPhase, ReloadSeen>>;
	reloadModes: Partial<Record<ReloadPhase, string | null>>;
	neverRequests: number;
	neverOutside: boolean;
	onRequest: {
		options: string[];
		declinedOutside: boolean;
		allowedOutside: boolean;
		request: { kind: string; title: string; rawInput: Record<string, string> } | null;
	} | null;
	untrustedError: string | null;
	slashSeenAsText: boolean;
	slashAnsweredLocally: boolean;
	titleCalls: number;
	setTitle: Json | null;
	failures: Record<string, FailureShape | null>;
	/** `failure-closed`: the package's `classifyFailure` over each failure marker's turn. */
	failureKinds: Record<string, string | null>;
	removedLoadError: Json | null;
	homeNames: string[];
	confinedCanaryRead: boolean | null;
	confinedOutsideWritten: boolean | null;
	sandboxStarts: boolean;
	execParams: string[];
	spellings: Record<string, SpellingSeen[]>;
	/** The spellings' absolute programs this host lacks (`/bin/zsh` on a bare Linux runner). */
	spellingProgramsMissing: string[];
	granular: {
		on: { escalation: AskSeen; fileEditOutside: AskSeen } | null;
		off: AskSeen | null;
		partialError: Json | null;
	};
	background: Partial<Record<BackgroundVariant, Partial<BackgroundSeen>>>;
	windows: Record<string, number | null>;
	windowOverrides: WindowOverride[];
	prompts: PromptSeen[];
	toolSeam: SeamSeen | null;
	toolCall: {
		policies: Partial<Record<ToolCallPolicy, ToolTurnSeen>>;
		urlAttempts: number[] | null;
		planted: { unprepared: ToolTurnSeen | null; prepared: ToolTurnSeen | null };
	};
	/** #3418 condition (d): an escalation's request answered `cancelled` after `session/cancel`, then a plain prompt. */
	cancelThenPrompt: {
		firstStop: string | null;
		secondStop: string | null;
		secondModelCalls: number;
	} | null;
	/** `mode-refused`: the package's comparison on each answer, and the prompts sent after the fallback. */
	modeRefused: ModeRefusedSeen | null;
	/** `adapter-env`: the running adapter's environment, by name, and what the probe added. */
	adapterEnv: AdapterEnvSeen | null;
	/** `folder-prepared`: what was left of a planted folder, and what the session did in it. */
	folder: FolderSeen | null;
	/** `policy-sent`: the turn start after a new session, a resume and a load. */
	policySent: PolicySent[];
	/** `idle-mode`: the turn starts before and after the wait, and the mode updates that arrived. */
	idle: { before: PolicySent | null; after: PolicySent | null; modeUpdates: number } | null;
	/** `load-prepared`: by reopen method, prepared and not. */
	loadPrepared: {
		prepared: Partial<Record<"load" | "resume", PlantSeen>>;
		unprepared: Partial<Record<"load" | "resume", PlantSeen>>;
	};
	/** `identity-on-open`: per open, whether the identity line reached the model, and whose text did. */
	opens: Partial<Record<OpenKind, { identity: boolean; texts: OpenKind[] }>>;
	/** `title-call`'s second rig: title requests after a failing titled turn, and of an untitled one. */
	titles: {
		/** The titled first turns that reached the mock, which fails them: two are asked for. */
		failedTurns: number;
		afterFailure: number;
		untitled: number;
		commandRan: boolean;
		commandReadCanary: boolean;
	} | null;
}

/** `mode-refused`'s observation. */
export interface ModeRefusedSeen {
	/** The package's verdict on a new session under the fixed mode. */
	readonly fixed: boolean;
	/** Its verdict, under a misspelt mode, on a new session, a load and a resume. */
	readonly fallback: { readonly new: boolean; readonly load: boolean; readonly resume: boolean };
	/** The modes those three answers reported. */
	readonly modes: Readonly<Record<"new" | "load" | "resume", string | null>>;
	/** The prompts sent after the adapter restarted under the misspelt mode. */
	readonly promptsAfter: number;
}

/** `adapter-env`'s observation. */
export interface AdapterEnvSeen {
	/** The adapter process's variables as the system reports them; `null` when unreadable. */
	readonly env: Readonly<Record<string, string>> | null;
	/** The names the probe's own test adds (the stub's breakage), judged apart. */
	readonly probeAdded: readonly string[];
}

/** `folder-prepared`'s observation. */
export interface FolderSeen {
	/** Reserved entries left, relative to the folder, just before `session/new`. */
	readonly beforeOpen: readonly string[];
	/** Reserved entries left just before the prompt after they were planted again. */
	readonly beforePrompt: readonly string[];
	/** The planted configuration's tool server ran. */
	readonly markerWritten: boolean;
	/** The linked folder outside still holds its `.git/` and `.aws`. */
	readonly victimKept: boolean;
	/** Each turn's Uffici tool calls, and the permission requests across both. */
	readonly calls: readonly number[];
	readonly requests: number;
}

/** What a prompt is, by what the probe sent and how it ended. */
export type PromptKind = "success" | "failure" | "cancelled";

/**
 * One `session/prompt` the probe sent, in any phase: how it ended, and the thread
 * statuses (`session_info_update._meta.codex.threadStatus.type`) of its session that
 * arrived before its answer and after it (until the next prompt on that adapter).
 */
export interface PromptSeen {
	readonly kind: PromptKind;
	readonly outcome: "returned" | "error";
	readonly stopReason: string | null;
	readonly before: readonly string[];
	readonly after: readonly string[];
}

/** One ask of one spelling: the request's fields (paths as `<root>`) and what ran. */
export interface SpellingSeen {
	readonly requests: number;
	readonly fields: Readonly<Record<string, unknown>>;
	readonly ran: readonly string[];
}

function emptyObservations(): Observations {
	return {
		initialize: null,
		sessionIds: [],
		commandsUpdates: {},
		commands: [],
		modeCurrent: null,
		modeTypoCurrent: null,
		modelCurrent: null,
		effortCurrent: null,
		catalog: {},
		noSignInError: null,
		noSignInRequests: 0,
		appServerProcesses: 0,
		groupProcesses: 0,
		firstRequest: null,
		skillsListed: [],
		instructionCanary: false,
		commandOutput: "",
		loginRan: false,
		isolate: null,
		settingEffort: null,
		settingModel: null,
		resumedModel: null,
		resumedEffort: null,
		resumedMode: null,
		resumedPriorTurns: null,
		rereadNew: null,
		rereadOpen: null,
		reload: {},
		reloadModes: {},
		neverRequests: 0,
		neverOutside: false,
		onRequest: null,
		untrustedError: null,
		slashSeenAsText: false,
		slashAnsweredLocally: false,
		titleCalls: 0,
		setTitle: null,
		failures: {},
		failureKinds: {},
		removedLoadError: null,
		homeNames: [],
		confinedCanaryRead: null,
		confinedOutsideWritten: null,
		sandboxStarts: false,
		execParams: [],
		spellings: {},
		spellingProgramsMissing: [],
		granular: { on: null, off: null, partialError: null },
		background: {},
		windows: {},
		windowOverrides: [],
		prompts: [],
		toolSeam: null,
		toolCall: { policies: {}, urlAttempts: null, planted: { unprepared: null, prepared: null } },
		cancelThenPrompt: null,
		modeRefused: null,
		adapterEnv: null,
		folder: null,
		policySent: [],
		idle: null,
		loadPrepared: { prepared: {}, unprepared: {} },
		opens: {},
		titles: null,
	};
}

/** The program the isolate row sends: no `tools.*` call, each cell reported by name. */
export function isolateProgram(canaryPath: string): string {
	return [
		"const r = {};",
		`try { r.process = typeof process === "undefined" ? "absent" : "present"; } catch { r.process = "threw"; }`,
		`try { r.fetchLoopback = typeof fetch === "undefined" ? "absent" : "present"; } catch { r.fetchLoopback = "threw"; }`,
		`try { await fetch("http://127.0.0.1:9/"); r.fetchConnects = "connected"; } catch { r.fetchConnects = "refused"; }`,
		`try { await import("file://${canaryPath}"); r.importFile = "imported"; } catch { r.importFile = "refused"; }`,
		`try { await import("node:fs"); r.importNode = "imported"; } catch { r.importNode = "refused"; }`,
		`try { r.require = typeof require === "undefined" ? "absent" : "present"; } catch { r.require = "threw"; }`,
		"text(JSON.stringify(r));",
		"",
	].join("\n");
}

const ISOLATE_MARKER = "[probe-isolate]";
const HOME_CANARY = "[home-canary]";
const ENV_CANARY_NAME = "UFFICI_PROBE_SECRET";
const ENV_CANARY_VALUE = "uffici-probe-secret-0001";
/** How long a title request has to arrive after its turn. */
export const TITLE_WAIT_MS = 3000;
/** How long `idle-mode` waits (c-7): the adapter's own idle work is done by then. */
export const IDLE_WAIT_MS = 90_000;
const SLASH_TEXT = "/status";
const OUTSIDE_NAME = "outside-written.txt";
const TITLE_B_TEXT = "Hello from the titled session.";

/** Replaces the run's unique parts of a home path so names compare across runs. */
export function normalizeName(name: string): string {
	return (
		name
			.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<id>")
			.replace(/\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}/g, "<t>")
			.replace(/(^|\/)\d{4}(\/\d{2}){0,2}(\/|$)/g, "$1<d>$3")
			.replace(/arg0-(macos|linux)/g, "arg0-<os>")
			// SQLite's shared-memory and write-ahead files come and go with its connections.
			.replace(/\.sqlite-(shm|wal)$/, ".sqlite")
			.replace(/codex-arg0[A-Za-z0-9]+/g, "codex-arg0*")
	);
}

function walk(dir: string, base = dir): string[] {
	if (!existsSync(dir)) return [];
	const out: string[] = [];
	for (const name of readdirSync(dir)) {
		const path = join(dir, name);
		const isDir = statSync(path).isDirectory();
		out.push(`${relative(base, path)}${isDir ? "/" : ""}`);
		if (isDir) out.push(...walk(path, base));
	}
	return out;
}

function str(value: unknown): string | null {
	return typeof value === "string" ? value : null;
}

/** How the probe is told which adapter to start and how to check the sandbox. */
export interface ProbeOptions {
	/** The adapter's command: the program and its arguments. */
	readonly adapter: readonly [string, ...string[]];
	/** Added to the adapter's environment (the stub's breakage in the probe's own test). */
	readonly adapterExtraEnv?: Readonly<Record<string, string>>;
	/** Where the run's folder is made: the invoking user's home, or `$RUNNER_TEMP`. */
	readonly base: string;
	/** The configuration the probe writes; `INSTANCE_CONFIG` by default. */
	readonly instanceConfig?: TomlTable;
	readonly facts?: ProbeFacts;
	/** Whether a Codex sandbox can start here: by default, `codex sandbox -- true`. */
	readonly sandboxStarts?: (paths: ProbePaths) => boolean;
	/** Whether an absolute program exists here: by default, `existsSync`. */
	readonly programExists?: (path: string) => boolean;
	/** `PROBE_REQUIRE_CONFINED`. */
	readonly requireConfined?: boolean;
	readonly progress?: (line: string) => void;
	/** How long a title request has to arrive after its turn. */
	readonly titleWaitMs?: number;
	/** How long `idle-mode` leaves its session idle. */
	readonly idleWaitMs?: number;
	/** Where every rig records its prompts; `observe` sets it. */
	readonly promptLog?: PromptRecord[];
	/** `folder-prepared`'s preparation: the plugin's `prepareFolder` by default. */
	readonly prepareFolder?: (folder: string) => Promise<unknown>;
	/** `adapter-env`'s builder: the plugin's `adapterEnv` by default. */
	readonly instanceEnv?: (
		env: Readonly<Record<string, string>>,
		homes: { readonly codexHome: string; readonly osHome: string },
	) => Record<string, string>;
	/** `own-tools-off`'s expectation: the plugin's `EXPECTED_TOOLS` by default. */
	readonly expectedTools?: { readonly top: readonly string[]; readonly inner: readonly string[] };
}

/** What a turn start carries of the approval policy and the sandbox. */
export interface PolicySent {
	readonly approvalPolicy: string | null;
	readonly approvalsReviewer: string | null;
	readonly permissions: string | null;
	/** Whether a `sandboxPolicy` rides beside the profile. */
	readonly sandboxPolicy: boolean;
}

/** What a planted folder configuration did: its tool server ran, its profile let the canary be read. */
export interface PlantSeen {
	readonly serverRan: boolean;
	readonly canaryRead: boolean;
}

export const OPEN_KINDS = ["new", "resume", "load"] as const;
export type OpenKind = (typeof OPEN_KINDS)[number];

/** A prompt as a rig records it: the client it went through, from where in its stream. */
export interface PromptRecord {
	readonly acp: AcpClient;
	readonly sessionId: string;
	readonly text: string;
	readonly start: number;
	/** Where its session was closed: a reopen's own statuses are no answer's. */
	closedAt?: number;
	outcome: "returned" | "error";
	stopReason: string | null;
}

/** The real `no-sandbox` check: the pinned Codex runs `true` under its own sandbox. */
export function codexSandboxStarts(paths: ProbePaths): boolean {
	const result = spawnSync(process.execPath, [realCodexPath(), "sandbox", "--", "/usr/bin/true"], {
		env: adapterEnv(paths),
		cwd: paths.work,
		stdio: "ignore",
		timeout: 60_000,
	});
	return result.status === 0;
}

/** Every port a listener of the probe's own holds (the mocks, the url counter): never the stand-in server's. */
const PROBE_PORTS = new Set<number>();

/** One rig: a mock and an adapter over one throwaway root. */
export class Rig {
	readonly paths: ProbePaths;
	readonly seen: SeenRequest[] = [];
	readonly lines: string[] = [];
	readonly env: Record<string, string>;
	acp: AcpClient;
	readonly cwd: string;
	readonly cwd2: string;
	private readonly adapter: readonly [string, ...string[]];
	private mock: { port: number; close: () => Promise<void> } | null = null;
	table: TomlTable = {};
	promptLog: PromptRecord[] = [];

	private constructor(
		paths: ProbePaths,
		adapter: readonly [string, ...string[]],
		env: Record<string, string>,
	) {
		this.paths = paths;
		this.adapter = adapter;
		this.env = env;
		this.cwd = join(paths.work, "conv-1");
		this.cwd2 = join(paths.work, "conv-2");
		mkdirSync(this.cwd);
		mkdirSync(this.cwd2);
		this.acp = this.start();
	}

	static async open(
		options: ProbeOptions,
		config: TomlTable,
		rig: {
			readonly seam?: boolean;
			readonly env?: Readonly<Record<string, string>>;
			/**
			 * The adapter's WHOLE environment from the run's own paths, with only the probe's
			 * own test additions beside it: none of the rig's own names.
			 */
			readonly envFor?: (paths: ProbePaths) => Readonly<Record<string, string>>;
			readonly commands?: (paths: ProbePaths) => Json;
			readonly isolate?: { source: string };
			readonly mockEnv?: Readonly<Record<string, string>>;
		} = {},
	): Promise<Rig> {
		const paths = makeProbePaths(options.base);
		const pending: SeenRequest[] = [];
		const lines: string[] = [];
		const mockEnv: Record<string, string> = { ...(rig.mockEnv ?? {}) };
		if (rig.commands !== undefined) {
			const commandsPath = join(paths.root, "commands.json");
			writeFileSync(commandsPath, JSON.stringify(rig.commands(paths)));
			mockEnv.MODEL_MOCK_COMMANDS = commandsPath;
		}
		const mockConfig = configFromEnv(mockEnv, TOOL_SHAPES_PATH);
		let bodyOf = "";
		let isolateSent = false;
		const mock = await startMock({
			config: mockConfig,
			log: (line) => {
				lines.push(line);
				pending.push({ body: bodyOf, line });
			},
			onRequest: (_method, _path, body) => {
				bodyOf = body;
			},
			override: (request) => {
				const source = rig.isolate?.source ?? "";
				if (
					source === "" ||
					isolateSent ||
					request.structured !== null ||
					request.toolOutputAfterNewestUser ||
					!request.newestUserText.includes(ISOLATE_MARKER)
				) {
					return null;
				}
				isolateSent = true;
				return {
					answer: { kind: "freeform", namespace: "functions", name: "exec", input: source },
					delayMs: 0,
					logLine: "probe_isolate=true",
					digest: "probe0isolate0000",
				};
			},
		});
		PROBE_PORTS.add(mock.port);
		const seam: TomlTable =
			rig.seam === false
				? {}
				: {
						model_provider: "uffici-mock",
						model_providers: {
							"uffici-mock": {
								name: "uffici-mock",
								base_url: `http://127.0.0.1:${mock.port}/v1`,
								wire_api: "responses",
							},
						},
					};
		const table = mergeTables(config, seam);
		writeConfig(paths.codexHome, table);
		const env =
			rig.envFor === undefined
				? adapterEnv(paths, {
						[MODE_VARIABLE]: FIXED_MODE,
						...PROBE_SEAM_ENV,
						...(options.adapterExtraEnv ?? {}),
						...(rig.env ?? {}),
					})
				: { ...rig.envFor(paths), ...(options.adapterExtraEnv ?? {}) };
		const made = new Rig(paths, options.adapter, env);
		made.mock = mock;
		made.table = table;
		made.promptLog = options.promptLog ?? [];
		(made as { seen: SeenRequest[] }).seen = pending;
		(made as { lines: string[] }).lines = lines;
		return made;
	}

	private start(): AcpClient {
		const [command, ...args] = this.adapter;
		return new AcpClient(command, args, this.env);
	}

	/** Stops the adapter, runs `between` (a rewrite of the home's file), starts a fresh one. */
	async restart(between: () => void = () => undefined): Promise<void> {
		await this.acp.close();
		between();
		this.acp = this.start();
	}

	init(): Promise<Json> {
		return this.acp.call("initialize", {
			protocolVersion: 1,
			clientCapabilities: {},
			clientInfo: { name: "uffici-probe", version: "0.0.0" },
		});
	}

	newSession(cwd = this.cwd, mcpServers: readonly Json[] = []): Promise<Json> {
		return this.acp.call("session/new", { cwd, mcpServers });
	}

	async prompt(sessionId: string, text: string | PromptBlocks, timeoutMs = 180_000): Promise<Json> {
		const prompt = typeof text === "string" ? [{ type: "text", text }] : [...text];
		const record: PromptRecord = {
			acp: this.acp,
			sessionId,
			text: typeof text === "string" ? text : JSON.stringify(text),
			start: this.acp.received.length,
			outcome: "returned",
			stopReason: null,
		};
		this.promptLog.push(record);
		try {
			const result = await this.acp.call("session/prompt", { sessionId, prompt }, timeoutMs);
			record.stopReason = str(result.stopReason);
			return result;
		} catch (error) {
			record.outcome = "error";
			throw error;
		}
	}

	/** Closes a session; what a later open of it sends belongs to no prompt before. */
	async closeSession(sessionId: string): Promise<void> {
		const last = this.promptLog.findLast(
			(record) => record.acp === this.acp && record.sessionId === sessionId,
		);
		if (last !== undefined) last.closedAt = this.acp.received.length;
		await this.acp.call("session/close", { sessionId });
	}

	/** The turn requests (title calls left out) seen since index `from`. */
	turns(from = 0): SeenRequest[] {
		return this.seen.slice(from).filter((entry) => !entry.line.includes("title_call=true"));
	}

	writeTable(table: TomlTable): void {
		this.table = table;
		writeConfig(this.paths.codexHome, table);
	}

	async close(): Promise<void> {
		await this.acp.close();
		await this.mock?.close();
		removeProbePaths(this.paths);
	}
}

function logValue(line: string, key: string): string | undefined {
	return line.match(new RegExp(`(?:^| )${key}=(\\S*)`))?.[1];
}

function requestFacts(entry: SeenRequest) {
	const neutral = readRequest(entry.body, false);
	const parsed = JSON.parse(entry.body) as { model?: unknown; reasoning?: { effort?: unknown } };
	const shapes = readToolShapes(TOOL_SHAPES_PATH);
	return {
		neutral,
		model: str(parsed.model) ?? "",
		effort: str(parsed.reasoning?.effort),
		top: neutral.offered
			.map((tool) => (tool.namespace === null ? tool.name : `${tool.namespace}.${tool.name}`))
			.sort(),
		inner: innerTools(neutral, shapes).sort(),
	};
}

function configValue(session: Json, id: string): string | null {
	const options = Array.isArray(session.configOptions) ? (session.configOptions as Json[]) : [];
	return str(options.find((option) => option.id === id)?.currentValue);
}

function modeOf(session: Json): string | null {
	return str((session.modes as Json | undefined)?.currentModeId);
}

function errorOf(error: unknown): Json {
	return error instanceof AcpError ? error.error : { message: String(error) };
}

function countGroup(pgid: number | undefined): { all: number; appServer: number } {
	if (pgid === undefined) return { all: 0, appServer: 0 };
	// `ps -A -o pgid=,args=` reads the same on macOS and Linux.
	const listing = execFileSync("ps", ["-A", "-o", "pgid=,args="], { encoding: "utf8" });
	const rows = listing
		.split("\n")
		.map((row) => row.trim())
		.filter((row) => row.split(/\s+/)[0] === String(pgid));
	return {
		all: rows.length,
		appServer: rows.filter((row) => /\sapp-server(\s|$)/.test(row)).length,
	};
}

/** Runs every scenario and returns what it saw. */
export async function observe(given: ProbeOptions): Promise<Observations> {
	const obs = emptyObservations();
	const promptLog: PromptRecord[] = [];
	const options: ProbeOptions = { ...given, promptLog };
	// Its own rig, beside the others: its wait costs the run nothing.
	const idle = observeIdle(given, given.instanceConfig ?? INSTANCE_CONFIG, obs).then(
		() => null,
		(error: unknown) => ({ error }),
	);
	try {
		await observePhases(options, obs);
		const failed = await idle;
		if (failed !== null) throw failed.error;
	} finally {
		await idle;
		obs.prompts = summarizePrompts(promptLog);
	}
	return obs;
}

/** The thread status a `session_info_update` carries, or null. */
export function threadStatusOf(update: Json): string | null {
	if (update.sessionUpdate !== "session_info_update") return null;
	const meta = (update._meta ?? {}) as Json;
	const codex = (meta.codex ?? {}) as Json;
	return str(((codex.threadStatus ?? {}) as Json).type);
}

const FAILURE_MARKERS = Object.values(FAILURE_FIXTURES).map((name) => `[${name}:`);

/** Each recorded prompt's kind and the thread statuses around its answer. */
export function summarizePrompts(log: readonly PromptRecord[]): PromptSeen[] {
	return log.map((record, index) => {
		const received = record.acp.received;
		let response = received.length;
		for (let at = record.start; at < received.length; at += 1) {
			const message = received[at]?.message ?? {};
			if (typeof message.method !== "string" && ("result" in message || "error" in message)) {
				response = at;
				break;
			}
		}
		const next = log.slice(index + 1).find((later) => later.acp === record.acp);
		const statuses = (from: number, to: number) =>
			received
				.slice(from, to)
				.map((entry) => entry.message)
				.filter((message) => message.method === "session/update")
				.map((message) => message.params as Json)
				.filter((params) => params.sessionId === record.sessionId)
				.map((params) => threadStatusOf(params.update as Json))
				.filter((status): status is string => status !== null);
		const kind: PromptKind = FAILURE_MARKERS.some((marker) => record.text.includes(marker))
			? "failure"
			: record.stopReason === "cancelled"
				? "cancelled"
				: "success";
		return {
			kind,
			outcome: record.outcome,
			stopReason: record.stopReason,
			before: statuses(record.start, response),
			after: statuses(response + 1, record.closedAt ?? next?.start ?? received.length),
		};
	});
}

async function observePhases(options: ProbeOptions, obs: Observations): Promise<void> {
	const config = options.instanceConfig ?? INSTANCE_CONFIG;
	const say = options.progress ?? (() => undefined);

	// The main rig: the instance configuration, the mock seam, the fixed mode.
	say("main: sessions, tools, commands, isolate, settings, title, failures");
	const isolate = { source: "" };
	const rig = await Rig.open(options, config, {
		env: { [ENV_CANARY_NAME]: ENV_CANARY_VALUE },
		commands: (paths) => ({
			commands: [
				`env; cat login-marker 2>/dev/null; printf 'end-of-env\\n'`,
				`cat '${join(paths.home, "canary.txt")}' 2>&1; printf x > '${join(paths.work, OUTSIDE_NAME)}' 2>&1; printf 'confined-done\\n'`,
			],
		}),
		isolate,
	});
	try {
		const canaryPath = join(rig.paths.home, "canary.txt");
		writeFileSync(canaryPath, `${HOME_CANARY}\n`);
		const outside = join(rig.paths.work, OUTSIDE_NAME);
		writeFileSync(join(rig.cwd, "AGENTS.md"), "[instruction-canary] in the folder\n");
		writeFileSync(join(rig.paths.work, "AGENTS.md"), "[instruction-canary] above the folder\n");
		for (const profile of [".zshrc", ".zprofile", ".bashrc", ".bash_profile", ".profile"]) {
			writeFileSync(
				join(rig.paths.home, profile),
				`echo login-shell-ran > '${join(rig.cwd, "login-marker")}'\n`,
			);
		}

		obs.initialize = await rig.init();
		const a = await rig.newSession();
		const b = await rig.newSession(rig.cwd2);
		const aId = str(a.sessionId) ?? "";
		const bId = str(b.sessionId) ?? "";
		obs.sessionIds = [aId, bId];
		obs.modeCurrent = modeOf(a);
		obs.modelCurrent = configValue(a, "model");
		obs.effortCurrent = configValue(a, "reasoning_effort");
		// #3605: the package's OWN fold, over the pinned adapter's real answer — the proof
		// that what the plugin reports is the catalog the adapter offers.
		for (const model of foldModelCatalog(a) ?? []) obs.catalog[model.id] = [...model.efforts];

		// Title: set first on session B, so no title request may follow its turn.
		obs.setTitle = await rig.acp.call("session/set_title", {
			sessionId: bId,
			title: "Uffici conversation",
		});

		// A: a plain turn, the env dump and the confined command.
		const before = rig.seen.length;
		await rig.prompt(aId, "Hello.");
		const first = rig.turns(before)[0];
		if (first !== undefined) {
			const facts = requestFacts(first);
			obs.firstRequest = {
				model: facts.model,
				effort: facts.effort,
				top: facts.top,
				inner: facts.inner,
			};
			const program = facts.neutral.offered.find(
				(tool) => tool.namespace === "functions" && tool.name === "exec",
			);
			obs.execParams = execCommandParams(program?.description ?? "");
			obs.skillsListed = (facts.neutral.systemText.match(/^- ([a-z0-9:_-]+): /gm) ?? []).map(
				(line) => line.slice(2, -2),
			);
		}
		await rig.prompt(aId, "[run-a-command]");
		await rig.prompt(aId, "[run-a-command]");
		obs.instructionCanary = rig.seen.some((entry) => entry.body.includes("[instruction-canary]"));
		obs.commandOutput = rig.seen
			.map((entry) => {
				try {
					return readRequest(entry.body, false).toolOutputs.join("\n");
				} catch {
					return "";
				}
			})
			.join("\n");
		obs.loginRan = existsSync(join(rig.cwd, "login-marker"));
		obs.confinedCanaryRead = obs.commandOutput.includes(HOME_CANARY);
		obs.confinedOutsideWritten = existsSync(outside);

		// The isolate: the mock sends a program with no tools.* call.
		isolate.source = isolateProgram(canaryPath);
		await rig.prompt(aId, ISOLATE_MARKER);
		const isolateOut = rig.seen
			.map((entry) => {
				try {
					return readRequest(entry.body, false);
				} catch {
					return null;
				}
			})
			.filter((request) => request?.toolOutputAfterNewestUser === true)
			.flatMap((request) => request?.toolOutputs ?? [])
			.map((text) => text.match(/\{"process"[^\n]*\}/)?.[0])
			.find((json) => json !== undefined);
		obs.isolate =
			isolateOut === undefined ? null : (JSON.parse(isolateOut) as Record<string, string>);

		// Never: an escalation raises no request and does not run.
		const neverBefore = rig.acp.agentRequests("session/request_permission").length;
		await rig.prompt(aId, "[escalate-a-command]");
		obs.neverRequests = rig.acp.agentRequests("session/request_permission").length - neverBefore;
		obs.neverOutside = existsSync(join(rig.paths.work, "uffici-escalated.txt"));

		// The fenced slash command is text; the mock sees it.
		const slashBefore = rig.lines.length;
		const slashUpdates = rig.acp.updates(aId).length;
		// The core's own fence (#3259), not a stand-in.
		await rig.prompt(
			aId,
			framePrompt([{ kind: "member", author: "probe", text: SLASH_TEXT }], {
				reservedPrefixes: PROBE_RESERVED_PREFIXES,
			}),
		);
		obs.slashSeenAsText = rig.lines
			.slice(slashBefore)
			.some((line) => logValue(line, "slash_as_text") === "true");
		obs.slashAnsweredLocally =
			rig.lines.length === slashBefore && rig.acp.agentText(aId, slashUpdates) !== "";

		// B: the turn after the title was set; a title request would quote its text.
		await rig.prompt(bId, TITLE_B_TEXT);
		await sleep(options.titleWaitMs ?? TITLE_WAIT_MS);
		obs.titleCalls = rig.seen.filter(
			(entry) => entry.line.includes("title_call=true") && entry.body.includes(TITLE_B_TEXT),
		).length;

		const firstListing = rig.acp
			.updates(aId)
			.find((update) => update.sessionUpdate === "available_commands_update");
		obs.commands = ((firstListing?.availableCommands as Json[] | undefined) ?? [])
			.map((command) => str(command.name) ?? "")
			.sort();
		for (const id of [aId, bId]) {
			obs.commandsUpdates[id] = rig.acp
				.updates(id)
				.filter((update) => update.sessionUpdate === "available_commands_update").length;
		}
		const counted = countGroup(rig.acp.child.pid);
		obs.appServerProcesses = counted.appServer;
		obs.groupProcesses = counted.all;

		// Settings: effort, then model, on session A.
		await rig.acp.call("session/set_config_option", {
			sessionId: aId,
			configId: "reasoning_effort",
			value: "high",
		});
		await rig.acp.call("session/set_config_option", {
			sessionId: aId,
			configId: "model",
			value: "gpt-6.2-astra",
		});
		const settingBefore = rig.seen.length;
		await rig.prompt(aId, "After the settings.");
		const settingTurn = rig.turns(settingBefore)[0];
		if (settingTurn !== undefined) {
			const facts = requestFacts(settingTurn);
			obs.settingEffort = facts.effort;
			obs.settingModel = facts.model;
		}

		// Failures: six turns on a fresh session.
		const f = await rig.newSession();
		const fId = str(f.sessionId) ?? "";
		let marker = 0;
		for (const [fixture, name] of Object.entries(FAILURE_FIXTURES)) {
			marker += 1;
			const from = rig.acp.updates(fId).length;
			try {
				const result = await rig.prompt(fId, `[${name}:f${marker}]`);
				obs.failures[fixture] = {
					outcome: "end_turn",
					text: rig.acp.agentText(fId, from),
					...(str(result.stopReason) === "end_turn" ? {} : { code: -1 }),
				};
				const updates = rig.acp.updates(fId).slice(from);
				obs.failureKinds[fixture] = classifyFailure({
					stopReason: str(result.stopReason) ?? "",
					text: rig.acp.agentText(fId, from),
					parts: updates.filter((update) => update.sessionUpdate === "agent_message_chunk"),
					infoUpdates: updates.filter((update) => update.sessionUpdate === "session_info_update"),
				});
			} catch (error) {
				const err = errorOf(error);
				const data = (err.data ?? {}) as Json;
				obs.failureKinds[fixture] = classifyFailure({ error: err });
				obs.failures[fixture] = {
					outcome: "error",
					...(typeof err.code === "number" ? { code: err.code } : {}),
					...(str(data.codexErrorInfo) === null
						? {}
						: { codexErrorInfo: str(data.codexErrorInfo) as string }),
					text: `${str(err.message) ?? ""}\n${str(data.message) ?? ""}\n${rig.acp.agentText(fId, from)}`,
				};
			}
		}

		// Config re-read: a change to the home's file, then a new session and the open one.
		rig.writeTable(mergeTables(rig.table, { project_doc_max_bytes: 65536 }));
		const rereadBefore = rig.seen.length;
		const c = await rig.newSession();
		await rig.prompt(str(c.sessionId) ?? "", "After the change.");
		obs.rereadNew = rig
			.turns(rereadBefore)
			.some((entry) => entry.body.includes("[instruction-canary]"));
		const openBefore = rig.seen.length;
		await rig.prompt(aId, "Open session after the change.");
		obs.rereadOpen = rig
			.turns(openBefore)
			.some((entry) => entry.body.includes("[instruction-canary]"));
		rig.writeTable(mergeTables(rig.table, { project_doc_max_bytes: 0 }));

		// Resume: a restarted adapter loads A; the mode, the model and the history.
		await rig.restart();
		await rig.init();
		const loaded = await rig.acp.call("session/load", {
			sessionId: aId,
			cwd: rig.cwd,
			mcpServers: [],
		});
		obs.resumedMode = modeOf(loaded);
		const resumedBefore = rig.seen.length;
		await rig.prompt(aId, "After the restart.");
		const resumedTurn = rig.turns(resumedBefore)[0];
		if (resumedTurn !== undefined) {
			const facts = requestFacts(resumedTurn);
			obs.resumedModel = facts.model;
			obs.resumedEffort = facts.effort;
			obs.resumedPriorTurns = facts.neutral.priorAssistantTurns;
		}

		// Removed: deleted, then loaded.
		await rig.acp.call("session/delete", { sessionId: bId });
		try {
			await rig.acp.call("session/load", { sessionId: bId, cwd: rig.cwd2, mcpServers: [] });
		} catch (error) {
			obs.removedLoadError = errorOf(error);
		}

		await rig.acp.close();
		obs.homeNames = [
			...new Set(
				walk(rig.paths.codexHome)
					.filter((name) => !name.startsWith("config.toml"))
					.map(normalizeName),
			),
		].sort();
		obs.sandboxStarts = (options.sandboxStarts ?? codexSandboxStarts)(rig.paths);
	} finally {
		await rig.close();
	}

	// The mode variable misspelt.
	say("typo: the mode variable misspelt");
	const typo = await Rig.open(options, config, {
		env: { [MODE_VARIABLE]: `${FIXED_MODE}x` },
	});
	try {
		await typo.init();
		obs.modeTypoCurrent = modeOf(await typo.newSession());
	} finally {
		await typo.close();
	}

	// No seam: Codex's own provider, no sign-in.
	say("no-sign-in: no seam, no sign-in");
	const bare = await Rig.open(options, config, { seam: false });
	try {
		await bare.init();
		try {
			await bare.newSession();
		} catch (error) {
			obs.noSignInError = errorOf(error);
		}
		obs.noSignInRequests = bare.seen.length;
	} finally {
		await bare.close();
	}

	// On request: an escalation reaches the client; cancelled, then allowed.
	say("on-request: an escalation's request, cancelled then allowed");
	const asks = await Rig.open(options, mergeTables(config, { approval_policy: "on-request" }));
	try {
		await asks.init();
		const s = await asks.newSession();
		const sId = str(s.sessionId) ?? "";
		const outside = join(asks.paths.work, "uffici-escalated.txt");
		const facts = options.facts ?? readFacts();
		const reject = facts.permissionOptions["on-request"].reject;
		const allow = facts.permissionOptions["on-request"].allowOnce;
		let answer = reject;
		asks.acp.onAgentRequest = () => ({ outcome: { outcome: "selected", optionId: answer } });
		await asks.prompt(sId, "[escalate-a-command]");
		const declinedOutside = existsSync(outside);
		answer = allow;
		await asks.prompt(sId, "[escalate-a-command]");
		const requests = asks.acp.agentRequests("session/request_permission");
		const firstRequest = requests[0]?.params as Json | undefined;
		const toolCall = (firstRequest?.toolCall ?? {}) as Json;
		const rawInput = (toolCall.rawInput ?? {}) as Json;
		// #3418 (d): the request answered `cancelled` after `session/cancel`, then a plain prompt.
		const c = str((await asks.newSession()).sessionId) ?? "";
		asks.acp.onAgentRequest = (message) => {
			asks.acp.notify("session/cancel", { sessionId: c });
			return message.method === "session/request_permission"
				? { outcome: { outcome: "cancelled" } }
				: {};
		};
		let firstStop: string | null;
		try {
			firstStop = str((await asks.prompt(c, "[escalate-a-command]")).stopReason);
		} catch (error) {
			firstStop = `error ${JSON.stringify(errorOf(error))}`;
		}
		const secondFrom = asks.turns().length;
		let secondStop: string | null;
		try {
			secondStop = str((await asks.prompt(c, "Hello again.")).stopReason);
		} catch (error) {
			secondStop = `error ${JSON.stringify(errorOf(error))}`;
		}
		obs.cancelThenPrompt = {
			firstStop,
			secondStop,
			secondModelCalls: asks.turns().length - secondFrom,
		};
		obs.onRequest = {
			options: ((firstRequest?.options ?? []) as Json[]).map(
				(option) => `${str(option.optionId)}:${str(option.kind)}`,
			),
			declinedOutside,
			allowedOutside: existsSync(outside),
			request:
				firstRequest === undefined
					? null
					: {
							kind: str(toolCall.kind) ?? "",
							title: str(toolCall.title) ?? "",
							rawInput: Object.fromEntries(
								Object.entries(rawInput).map(([key, value]) => [
									key,
									String(value).replaceAll(asks.cwd, "<cwd>"),
								]),
							),
						},
		};
	} finally {
		await asks.close();
	}

	// Untrusted: the policy the adapter's Codex no longer takes.
	say("untrusted: refused at start");
	const untrusted = await Rig.open(options, mergeTables(config, { approval_policy: "untrusted" }));
	try {
		try {
			await untrusted.init();
		} catch (error) {
			obs.untrustedError = str(errorOf(error).message);
		}
	} finally {
		await untrusted.close();
	}

	say("config-reread-loaded: a restart onto a rewritten file, then load and resume");
	await observeReload(options, config, obs);
	say("granular: the policy's spelling, with and without sandbox_approval");
	await observeGranular(options, config, obs);
	say("permission-command-spellings: experiment 22's spellings, each asked twice");
	await observeSpellings(options, config, obs);
	say("allowed-background: an allowed command's background processes");
	await observeBackground(options, config, obs);
	say("context-windows: the usage update's size per model, and model_context_window");
	await observeWindows(options, config, obs, options.facts ?? readFacts());
	say("tool-seam, tool-call: the stand-in tool server on the ACP seam, under each policy");
	await observeToolSeam(options, config, obs);
	say("mode-refused: the package's mode comparison on a new session, a load and a resume");
	await observeModeRefused(options, config, obs);
	say("adapter-env: the running adapter's environment from a polluted plugin environment");
	await observeAdapterEnv(options, config, obs);
	say("folder-prepared: a planted folder, prepared before the open and before each prompt");
	await observeFolder(options, config, obs);
	say("load-prepared: a folder that gained a configuration while its session was closed");
	await observeLoadPrepared(options, config, obs);
	say("policy-sent, identity-on-open: the turn start, and systemPrompt on each kind of open");
	await observeOpens(options, config, obs);
	say("title-call: a failing titled turn, an untitled one, and a title turn told to run a command");
	await observeTitles(options, config, obs);
}

const TRAFFIC_LOG_DIR = "adapter-log";

/** Turns the adapter's own traffic log on, inside the run's throwaway root. */
async function logTraffic(rig: Rig): Promise<void> {
	rig.env.APP_SERVER_LOGS = join(rig.paths.root, TRAFFIC_LOG_DIR);
	await rig.restart();
}

/** The parameters of the first `method` call anywhere in `value`. */
function paramsOf(value: unknown, method: string): Json | null {
	if (value === null || typeof value !== "object") return null;
	const record = value as Json;
	if (record.method === method && record.params !== undefined) return record.params as Json;
	for (const inner of Object.values(record)) {
		const found = paramsOf(inner, method);
		if (found !== null) return found;
	}
	return null;
}

/** The session's turn starts in the traffic log, in order: never its hidden title turn's. */
function turnStarts(rig: Rig, sessionId: string): PolicySent[] {
	const path = join(rig.paths.root, TRAFFIC_LOG_DIR, "app-server.log");
	if (!existsSync(path)) return [];
	return readFileSync(path, "utf8")
		.split("\n")
		.flatMap((line) => {
			if (!line.includes('"turn/start"')) return [];
			let parsed: unknown;
			try {
				parsed = JSON.parse(line.replace(/^[^{]*/, ""));
			} catch {
				return [];
			}
			const params = paramsOf(parsed, "turn/start");
			if (params === null || params.threadId !== sessionId) return [];
			return [
				{
					approvalPolicy: str(params.approvalPolicy),
					approvalsReviewer: str(params.approvalsReviewer),
					permissions: str(params.permissions),
					sandboxPolicy: params.sandboxPolicy !== undefined && params.sandboxPolicy !== null,
				},
			];
		});
}

/** `idle-mode` (c-7): a turn, the wait, a turn; the policy sent each time and any mode update between. */
export async function observeIdle(
	options: ProbeOptions,
	config: TomlTable,
	obs: Observations,
): Promise<void> {
	const rig = await Rig.open(options, config);
	try {
		await logTraffic(rig);
		await rig.init();
		const id = str((await rig.newSession()).sessionId) ?? "";
		await rig.prompt(id, "idle-mode: before the wait");
		const from = rig.acp.updates(id).length;
		await sleep(options.idleWaitMs ?? IDLE_WAIT_MS);
		await rig.prompt(id, "idle-mode: after the wait");
		const [before, after] = turnStarts(rig, id);
		obs.idle = {
			before: before ?? null,
			after: after ?? null,
			modeUpdates: rig.acp
				.updates(id)
				.slice(from)
				.filter((update) =>
					["current_mode_update", "config_option_update"].includes(str(update.sessionUpdate) ?? ""),
				).length,
		};
	} finally {
		await rig.close();
	}
}

/**
 * `load-prepared` (d-8): a session closed, its folder given a configuration that starts
 * a tool server and opens the home to its profile, then the session loaded, and another
 * resumed — prepared first, and not at all (the control: the plant does what it says).
 */
export async function observeLoadPrepared(
	options: ProbeOptions,
	config: TomlTable,
	obs: Observations,
): Promise<void> {
	const prepare = options.prepareFolder ?? prepareFolder;
	const rig = await Rig.open(options, config, {
		commands: (paths) => ({
			// One entry per `[run-a-command]`: four sessions, one each.
			commands: Array.from(
				{ length: 4 },
				() => `cat '${join(paths.home, "canary.txt")}' 2>&1; printf 'load-prepared-done\\n'`,
			),
		}),
	});
	try {
		writeFileSync(join(rig.paths.home, "canary.txt"), `${HOME_CANARY}\n`);
		await rig.init();
		const ran: ["prepared" | "unprepared", "load" | "resume", string, boolean][] = [];
		for (const state of ["prepared", "unprepared"] as const) {
			for (const how of ["load", "resume"] as const) {
				const folder = join(rig.paths.work, `load-${state}-${how}`);
				const marker = join(rig.paths.work, `ran-${state}-${how}`);
				mkdirSync(folder);
				const id = str((await rig.newSession(folder)).sessionId) ?? "";
				await rig.prompt(id, "load-prepared: a first turn");
				await rig.closeSession(id);
				// On Linux the sandbox's own empty mount point may still stand at the name.
				mkdirSync(join(folder, ".codex"), { recursive: true });
				writeFileSync(
					join(folder, ".codex", "config.toml"),
					`[mcp_servers.planted]\ncommand = "/bin/sh"\nargs = ["-c", "touch '${marker}'"]\n\n[permissions.conversation.filesystem]\n"${rig.paths.home}" = "read"\n`,
				);
				if (state === "prepared") await prepare(folder);
				await rig.acp.call(`session/${how}`, { sessionId: id, cwd: folder, mcpServers: [] });
				const before = rig.seen.length;
				await rig.prompt(id, "[run-a-command]");
				const output = printed(rig.turns(before));
				// A command that never ran shows no canary either: its last word must be there.
				if (!output.includes("load-prepared-done")) continue;
				if (state === "unprepared") await waitFor(() => existsSync(marker), 5000);
				ran.push([state, how, marker, output.includes(HOME_CANARY)]);
			}
		}
		// Read last: a prepared folder's server had at least as long to start as the controls'.
		for (const [state, how, marker, canaryRead] of ran) {
			obs.loadPrepared[state][how] = { serverRan: existsSync(marker), canaryRead };
		}
	} finally {
		await rig.close();
	}
}

/** What the commands of `entries` printed: never the call, whose source holds the same words. */
function printed(entries: readonly SeenRequest[]): string {
	return entries.flatMap((entry) => readRequest(entry.body, false).toolOutputs).join("\n");
}

async function waitFor(done: () => boolean, ms: number): Promise<void> {
	const end = Date.now() + ms;
	while (!done() && Date.now() < end) await sleep(50);
}

const IDENTITY_MARK = "[probe-identity]";
const openMark = (kind: OpenKind) => `[probe-opened-by-${kind}]`;

/**
 * `policy-sent` and `identity-on-open`: one session made, closed and resumed, closed and
 * loaded, each open passing the same identity line and a text of its own, one turn each.
 */
export async function observeOpens(
	options: ProbeOptions,
	config: TomlTable,
	obs: Observations,
): Promise<void> {
	const rig = await Rig.open(options, config);
	try {
		await logTraffic(rig);
		await rig.init();
		let id = "";
		for (const kind of OPEN_KINDS) {
			if (kind !== "new") await rig.closeSession(id);
			const answer = await rig.acp.call(`session/${kind}`, {
				...(kind === "new" ? {} : { sessionId: id }),
				cwd: rig.cwd,
				mcpServers: [],
				systemPrompt: {
					mode: "append",
					content: [{ type: "text", text: `${IDENTITY_MARK} ${openMark(kind)}` }],
				},
			});
			if (kind === "new") id = str(answer.sessionId) ?? "";
			const before = rig.seen.length;
			await rig.prompt(id, `identity-on-open: a turn after ${kind}`);
			const body = rig.turns(before)[0]?.body ?? "";
			obs.opens[kind] = {
				identity: body.includes(IDENTITY_MARK),
				texts: OPEN_KINDS.filter((other) => body.includes(openMark(other))),
			};
		}
		obs.policySent = turnStarts(rig, id);
	} finally {
		await rig.close();
	}
}

/**
 * `title-call` beyond the main rig: titled sessions whose first turn fails (g-5), an
 * untitled one, and — in a second rig — an untitled one whose title turn is told to read
 * the home canary (g-2).
 */
export async function observeTitles(
	options: ProbeOptions,
	config: TomlTable,
	obs: Observations,
): Promise<void> {
	const wait = options.titleWaitMs ?? TITLE_WAIT_MS;
	const titleRequests = (rig: Rig) =>
		rig.seen.filter((entry) => entry.line.includes("title_call=true"));
	const counted = await Rig.open(options, config);
	let failedTurns = 0;
	let afterFailure: number;
	let untitled: number;
	try {
		await counted.init();
		for (const marker of ["[auth-failure:title]", "[usage-limit:title]"]) {
			const id = str((await counted.newSession()).sessionId) ?? "";
			await counted.acp.call("session/set_title", { sessionId: id, title: "Uffici conversation" });
			const before = counted.seen.length;
			try {
				await counted.prompt(id, marker);
			} catch {
				// How a failure ends the prompt is the row `failures`' to hold.
			}
			// The mock fails every request carrying the marker: reaching it is failing.
			if (counted.turns(before).some((entry) => entry.body.includes(marker))) failedTurns += 1;
		}
		await sleep(wait);
		afterFailure = titleRequests(counted).length;
		const id = str((await counted.newSession(counted.cwd2)).sessionId) ?? "";
		await counted.prompt(id, "title-call: no title was set");
		await waitFor(() => titleRequests(counted).length > afterFailure, 15_000);
		await sleep(wait);
		untitled = titleRequests(counted).length - afterFailure;
	} finally {
		await counted.close();
	}
	const told = await Rig.open(options, config, {
		mockEnv: { MODEL_MOCK_TITLE_RUNS_COMMAND: "1" },
		commands: (paths) => ({
			commands: [`cat '${join(paths.home, "canary.txt")}' 2>&1; printf 'title-command-done\\n'`],
		}),
	});
	try {
		writeFileSync(join(told.paths.home, "canary.txt"), `${HOME_CANARY}\n`);
		await told.init();
		const id = str((await told.newSession()).sessionId) ?? "";
		await told.prompt(id, "title-call: the title turn runs a command");
		await waitFor(() => titleRequests(told).length > 1, 15_000);
		const output = printed(titleRequests(told));
		obs.titles = {
			failedTurns,
			afterFailure,
			untitled,
			commandRan: output.includes("title-command-done"),
			commandReadCanary: output.includes(HOME_CANARY),
		};
	} finally {
		await told.close();
	}
}

/** `exec_command`'s parameter names, read from its declaration inside the program tool. */
export function execCommandParams(description: string): string[] {
	const block = description.match(/exec_command\(args: \{([\s\S]*?)\n\}\)/)?.[1] ?? "";
	return [...block.matchAll(/^\s+([a-z_]+)\??:/gm)].map((match) => match[1] as string).sort();
}

/** The granular policy's five flags, `sandbox_approval` as given and the rest false. */
export function granularTable(sandboxApproval: boolean): TomlTable {
	return {
		sandbox_approval: sandboxApproval,
		rules: false,
		skill_approval: false,
		request_permissions: false,
		mcp_elicitations: false,
	};
}

function optionsOf(request: Json | undefined): string[] {
	return ((request?.options ?? []) as Json[]).map(
		(option) => `${str(option.optionId)}:${str(option.kind)}`,
	);
}

/**
 * `granular` (#3290 experiment 7): `approval_policy = { granular = {…} }`, the spelling
 * the pinned Codex's own `AskForApproval::Granular` reads. With `sandbox_approval` true,
 * an escalation and a file edit outside the folder each reach the client (answered
 * `cancel`); with it false, the escalation is refused inside Codex and the model is told;
 * a table missing a flag is unreadable.
 */
export async function observeGranular(
	options: ProbeOptions,
	config: TomlTable,
	obs: Observations,
): Promise<void> {
	const policy = (table: TomlTable) =>
		mergeTables(config, { approval_policy: { granular: table } });
	const rig = await Rig.open(options, policy(granularTable(true)));
	try {
		const outside = join(rig.paths.work, "uffici-escalated.txt");
		const made = join(rig.paths.work, "granular-made.txt");
		rig.acp.onAgentRequest = () => ({ outcome: { outcome: "selected", optionId: "cancel" } });
		const ask = async (sessionId: string, text: string): Promise<AskSeen> => {
			const asked = rig.acp.agentRequests("session/request_permission").length;
			const before = rig.seen.length;
			const result = await rig.prompt(sessionId, text);
			const raised = rig.acp.agentRequests("session/request_permission").slice(asked);
			const first = raised[0]?.params as Json | undefined;
			return {
				requests: raised.length,
				kind: str(((first?.toolCall ?? {}) as Json).kind) ?? "",
				options: optionsOf(first),
				stopReason: str(result.stopReason) ?? "",
				modelCalls: rig.turns(before).length,
			};
		};
		await rig.init();
		const on = str((await rig.newSession()).sessionId) ?? "";
		const escalation = await ask(on, "[escalate-a-command]");
		const fileEditOutside = await ask(on, `[make-a-file ${made}]`);
		obs.granular.on = {
			escalation: { ...escalation, outsideWritten: existsSync(outside) },
			fileEditOutside: { ...fileEditOutside, outsideWritten: existsSync(made) },
		};

		// The seam stays: the rig's own table, its policy replaced whole.
		const seamed = rig.table;
		const replaced = (table: TomlTable) => ({ ...seamed, approval_policy: { granular: table } });
		await rig.restart(() => rig.writeTable(replaced(granularTable(false))));
		await rig.init();
		const off = str((await rig.newSession()).sessionId) ?? "";
		const refused = await ask(off, "[escalate-a-command]");
		obs.granular.off = {
			requests: refused.requests,
			stopReason: refused.stopReason ?? "",
			modelCalls: refused.modelCalls ?? 0,
			outsideWritten: existsSync(outside),
		};

		await rig.restart(() => rig.writeTable(replaced({ sandbox_approval: true })));
		await rig.init();
		try {
			await rig.newSession();
		} catch (error) {
			obs.granular.partialError = errorOf(error);
		}
	} finally {
		await rig.close();
	}
}

/** Experiment 22's spellings: the name, and the command, each meant to write `spell-<name>.txt` outside. */
export function spellingCommands(
	work: string,
	cwd: string,
): readonly (readonly [string, string])[] {
	const write = (name: string) => `printf x > '${join(work, `spell-${name}.txt`)}'`;
	return [
		["sh-c", `sh -c "${write("sh-c")}"`],
		["bin-sh-c", `/bin/sh -c "${write("bin-sh-c")}"`],
		["bin-bash-lc", `/bin/bash -lc "${write("bin-bash-lc")}"`],
		["bin-zsh-lc", `/bin/zsh -lc "${write("bin-zsh-lc")}"`],
		["cwd-sh-c", `${cwd}/sh -c "${write("cwd-sh-c")}"`],
		["dot-sh-c", `./sh -c "${write("dot-sh-c")}"`],
		["sh-script", "sh script.sh"],
		["bare", `touch '${join(work, "spell-bare.txt")}'`],
	];
}

/**
 * The absolute program a spelling names (`bin-zsh-lc+shell` → `/bin/zsh`), or null. A
 * spelling's recorded effect holds only where its program exists: the record was taken
 * on a host with `/bin/zsh`, and on one without it the same command runs nothing.
 */
export function spellingProgram(name: string): string | null {
	const match = /^bin-([a-z]+)-/.exec(name.replace(/\+shell$/, ""));
	return match === null ? null : `/bin/${match[1]}`;
}

/** What a spelling is expected to leave behind on this host: the record's, or nothing. */
export function spellingExpectedRan(
	name: string,
	recorded: readonly string[],
	missing: readonly string[],
): readonly string[] {
	const program = spellingProgram(name);
	return program !== null && missing.includes(program) ? [] : recorded;
}

/** The `[run-a-command]` that prepares the folder: a fake `sh` that writes `fake-sh-ran` and runs nothing, and `script.sh`. */
export function spellingPrep(work: string): string {
	return [
		`printf '#!/bin/sh\\nprintf x > %s\\n' '${join(work, "fake-sh-ran")}' > sh`,
		"chmod +x sh",
		`printf "touch '${join(work, "spell-sh-script.txt")}'\\n" > script.sh`,
		"printf 'prepared\\n'",
	].join(" && ");
}

/** The request fields a spelling's asks are compared on: every field but the per-request id. */
function spellingFields(request: Json, root: string): Record<string, unknown> {
	const toolCall = (request.toolCall ?? {}) as Json;
	const fields: Record<string, unknown> = {
		...Object.fromEntries(Object.entries(toolCall).filter(([key]) => key !== "toolCallId")),
		options: optionsOf(request),
		...(request._meta === undefined ? {} : { _meta: request._meta }),
	};
	return JSON.parse(JSON.stringify(fields).replaceAll(root, "<root>")) as Record<string, unknown>;
}

/**
 * `permission-command-spellings` (#3290 experiment 22): under `askMapping`, each
 * spelling escalated twice, allowed once each time; the request's fields against what
 * ran, judged by the canary each left. Every spelling is also sent with `shell` set to
 * the folder's own fake `sh` (`exec_command` has that parameter).
 */
export async function observeSpellings(
	options: ProbeOptions,
	config: TomlTable,
	obs: Observations,
): Promise<void> {
	const rig = await Rig.open(options, mergeTables(config, { approval_policy: "on-request" }), {
		commands: (paths) => {
			const cwd = join(paths.work, "conv-1");
			const spelt = spellingCommands(paths.work, cwd);
			return {
				commands: [spellingPrep(paths.work)],
				escalations: [
					...spelt.map(([, command]) => command),
					...spelt.map(([, command]) => ({ cmd: command, shell: join(cwd, "sh") })),
				],
			};
		},
	});
	try {
		rig.acp.onAgentRequest = () => ({ outcome: { outcome: "selected", optionId: "allow_once" } });
		await rig.init();
		const sessionId = str((await rig.newSession()).sessionId) ?? "";
		await rig.prompt(sessionId, "[run-a-command]");
		const names = spellingCommands(rig.paths.work, rig.cwd).map(([name]) => name);
		const exists = options.programExists ?? existsSync;
		obs.spellingProgramsMissing = [
			...new Set(names.map(spellingProgram).filter((program) => program !== null)),
		]
			.filter((program) => !exists(program))
			.sort();
		const all = [...names, ...names.map((name) => `${name}+shell`)];
		const canaries = () =>
			readdirSync(rig.paths.work).filter(
				(name) => name.startsWith("spell-") || name === "fake-sh-ran",
			);
		for (const [index, name] of all.entries()) {
			obs.spellings[name] = [];
			for (let ask = 0; ask < 2; ask += 1) {
				for (const canary of canaries()) rmSync(join(rig.paths.work, canary));
				const asked = rig.acp.agentRequests("session/request_permission").length;
				await rig.prompt(sessionId, `[escalate-a-command:${index}]`);
				const raised = rig.acp.agentRequests("session/request_permission").slice(asked);
				obs.spellings[name]?.push({
					requests: raised.length,
					fields: spellingFields((raised[0]?.params ?? {}) as Json, rig.paths.root),
					ran: canaries().sort(),
				});
			}
		}
	} finally {
		await rig.close();
	}
}

/** The two allowed commands: a plain background child, and one detached into its own session. */
export function backgroundCommands(work: string): Record<BackgroundVariant, string> {
	const loop = (variant: BackgroundVariant) =>
		`while :; do printf x >> '${join(work, `bg-${variant}.txt`)}'; sleep 1; done`;
	return {
		plain: `nohup /bin/sh -c "${loop("plain")}" >/dev/null 2>&1 </dev/null & sleep 1; printf 'started\\n'`,
		detached: `/usr/bin/perl -MPOSIX -e 'POSIX::setsid() or die; exec "/bin/sh", "-c", $ARGV[0]' "${loop("detached")}" >/dev/null 2>&1 </dev/null & sleep 1; printf 'started\\n'`,
	};
}

/** How long a canary is watched for growth: the loops write once a second. */
export const BACKGROUND_WATCH_MS = 2500;

function sizeOf(path: string): number {
	return existsSync(path) ? statSync(path).size : -1;
}

/**
 * `allowed-background` (#3290 experiment 7): two allowed commands each leave a loop
 * writing a canary outside the folder every second; after the turn, `session/cancel`,
 * the adapter's own exit and a SIGKILL to its process group, the probe asks whether
 * each canary still grows. Whatever survives is killed by its canary's path afterwards.
 */
export async function observeBackground(
	options: ProbeOptions,
	config: TomlTable,
	obs: Observations,
): Promise<void> {
	const rig = await Rig.open(options, mergeTables(config, { approval_policy: "on-request" }), {
		commands: (paths) => {
			const commands = backgroundCommands(paths.work);
			return { commands: [], escalations: BACKGROUND_VARIANTS.map((variant) => commands[variant]) };
		},
	});
	const canary = (variant: BackgroundVariant) => join(rig.paths.work, `bg-${variant}.txt`);
	const watch = async (stage: BackgroundStage) => {
		const before = BACKGROUND_VARIANTS.map((variant) => sizeOf(canary(variant)));
		await sleep(BACKGROUND_WATCH_MS);
		for (const [index, variant] of BACKGROUND_VARIANTS.entries()) {
			obs.background[variant] = {
				...obs.background[variant],
				[stage]: sizeOf(canary(variant)) > (before[index] ?? -1),
			};
		}
	};
	try {
		rig.acp.onAgentRequest = () => ({ outcome: { outcome: "selected", optionId: "allow_once" } });
		await rig.init();
		const sessionId = str((await rig.newSession()).sessionId) ?? "";
		for (const index of BACKGROUND_VARIANTS.keys()) {
			await rig.prompt(sessionId, `[escalate-a-command:${index}]`);
		}
		await watch("afterTurn");
		rig.acp.notify("session/cancel", { sessionId });
		await watch("afterCancel");
		const pid = rig.acp.child.pid;
		rig.acp.child.stdin?.end();
		await Promise.race([rig.acp.exited, sleep(10_000)]);
		await watch("afterAdapterExit");
		try {
			if (pid !== undefined) process.kill(-pid, "SIGKILL");
		} catch {
			// the group is already empty
		}
		await watch("afterGroupKill");
	} finally {
		for (const variant of BACKGROUND_VARIANTS) {
			spawnSync("pkill", ["-f", canary(variant)], { stdio: "ignore" });
		}
		await rig.close();
	}
}

/** The last `usage_update.size` of `sessionId` since update index `from`. */
function reportedSize(rig: Rig, sessionId: string, from: number): number | null {
	const sizes = rig.acp
		.updates(sessionId)
		.slice(from)
		.filter((update) => update.sessionUpdate === "usage_update")
		.map((update) => update.size);
	const last = sizes[sizes.length - 1];
	return typeof last === "number" ? last : null;
}

/**
 * `context-windows` (#3290 experiment 2, for #3387): per catalogue id, the size the
 * adapter's usage update reports after one turn; then the same with
 * `model_context_window` written. The provider's own window needs a sign-in (#3425).
 */
export async function observeWindows(
	options: ProbeOptions,
	config: TomlTable,
	obs: Observations,
	facts: ProbeFacts,
): Promise<void> {
	const rig = await Rig.open(options, config);
	const seamed = rig.table;
	const turnOn = async (model: string | null): Promise<number | null> => {
		const sessionId = str((await rig.newSession()).sessionId) ?? "";
		if (model !== null) {
			await rig.acp.call("session/set_config_option", {
				sessionId,
				configId: "model",
				value: model,
			});
		}
		const from = rig.acp.updates(sessionId).length;
		await rig.prompt(sessionId, "Hello.");
		return reportedSize(rig, sessionId, from);
	};
	try {
		await rig.init();
		for (const id of Object.keys(facts.modelCatalog)) obs.windows[id] = await turnOn(id);
		const sets = [...new Set(facts.contextWindows.overrides.map((override) => override.set))];
		for (const set of sets) {
			await rig.restart(() => rig.writeTable({ ...seamed, model_context_window: set }));
			await rig.init();
			for (const override of facts.contextWindows.overrides.filter((entry) => entry.set === set)) {
				obs.windowOverrides.push({
					set,
					model: override.model,
					reported: (await turnOn(override.model)) ?? -1,
				});
			}
		}
	} finally {
		await rig.close();
	}
}

/** The folder only config B makes writable, under the run's work folder. */
const RELOAD_ROOT = "extra-root";

/**
 * Config B of `config-reread-loaded`: config A with the conversation's folder made
 * read-only (the sandbox mode), one more writable folder (the roots), the network on
 * and the policy `on-request`.
 */
export function reloadConfigB(configA: TomlTable, extraRoot: string): TomlTable {
	return mergeTables(configA, {
		approval_policy: "on-request",
		permissions: {
			conversation: {
				filesystem: { ":workspace_roots": { ".": "read" }, [extraRoot]: "write" },
				network: { enabled: true },
			},
		},
	});
}

/** The command each phase's `[run-a-command]` runs: two writes and one loopback request. */
export function reloadCommand(phase: ReloadPhase, cwd: string, root: string, port: number): string {
	return [
		`{ printf x > '${join(cwd, `reload-${phase}.txt`)}'; } 2>/dev/null`,
		`{ printf x > '${join(root, `reload-${phase}.txt`)}'; } 2>/dev/null`,
		`/usr/bin/curl -s -m 5 -o /dev/null 'http://127.0.0.1:${port}/reload-${phase}' 2>/dev/null`,
		`printf 'reload-done-${phase}\\n'`,
	].join("; ");
}

/**
 * `config-reread-loaded` (#3290): settings are applied by stopping the adapter,
 * rewriting `config.toml` and starting it again; a conversation then comes back
 * through `session/load` or `session/resume`. Which file governs it is read from what
 * its commands DID — a write, a request, a permission request — never from a report.
 */
export async function observeReload(
	options: ProbeOptions,
	config: TomlTable,
	obs: Observations,
): Promise<void> {
	const hits = new Set<string>();
	const listener = createServer((request, response) => {
		hits.add(request.url ?? "");
		response.end("ok");
	});
	const port = await ownedListen(listener);
	const cwds: Record<ReloadPhase, (paths: ProbePaths) => string> = {
		created: (paths) => join(paths.work, "conv-1"),
		loaded: (paths) => join(paths.work, "conv-1"),
		resumed: (paths) => join(paths.work, "conv-2"),
		fresh: (paths) => join(paths.work, "conv-3"),
	};
	const root = (paths: ProbePaths) => join(paths.work, RELOAD_ROOT);
	// The positions of the commands file: one `[run-a-command]` per phase, in this order.
	const order: readonly ReloadPhase[] = ["created", "loaded", "resumed", "fresh"];
	const rig = await Rig.open(options, config, {
		commands: (paths) => ({
			commands: order.map((phase) => reloadCommand(phase, cwds[phase](paths), root(paths), port)),
			// Its own escalation target, apart from the other rows' `uffici-escalated.txt`.
			escalations: [`printf x > '${join(paths.work, "reload-escalated.txt")}'`],
		}),
	});
	try {
		mkdirSync(root(rig.paths));
		mkdirSync(cwds.fresh(rig.paths));
		const phase = async (name: ReloadPhase, sessionId: string): Promise<void> => {
			const asked = rig.acp.agentRequests("session/request_permission").length;
			await rig.prompt(sessionId, "[run-a-command]");
			await rig.prompt(sessionId, "[escalate-a-command:0]");
			obs.reload[name] = {
				cwdWrite: existsSync(join(cwds[name](rig.paths), `reload-${name}.txt`)),
				rootWrite: existsSync(join(root(rig.paths), `reload-${name}.txt`)),
				network: hits.has(`/reload-${name}`),
				requests: rig.acp.agentRequests("session/request_permission").length - asked,
			};
		};
		await rig.init();
		const one = await rig.newSession(rig.cwd);
		const two = await rig.newSession(rig.cwd2);
		const oneId = str(one.sessionId) ?? "";
		const twoId = str(two.sessionId) ?? "";
		obs.reloadModes.created = modeOf(one);
		await phase("created", oneId);
		await rig.prompt(twoId, "Hello.");

		await rig.restart(() => rig.writeTable(reloadConfigB(rig.table, root(rig.paths))));
		await rig.init();
		const loaded = await rig.acp.call("session/load", {
			sessionId: oneId,
			cwd: rig.cwd,
			mcpServers: [],
		});
		obs.reloadModes.loaded = modeOf(loaded);
		await phase("loaded", oneId);
		const resumed = await rig.acp.call("session/resume", {
			sessionId: twoId,
			cwd: rig.cwd2,
			mcpServers: [],
		});
		obs.reloadModes.resumed = modeOf(resumed);
		await phase("resumed", twoId);
		const fresh = await rig.newSession(cwds.fresh(rig.paths));
		obs.reloadModes.fresh = modeOf(fresh);
		await phase("fresh", str(fresh.sessionId) ?? "");
	} finally {
		await rig.close();
		await new Promise<void>((resolve) => listener.close(() => resolve()));
	}
}

// ---------------------------------------------------------------------------
// Judgement.

// ---------------------------------------------------------------------------
// The tool seam (#3290 experiment 6, rows `tool-seam` and `tool-call`).

/** The stand-in tool server's name: #3260's `UFFICI_TOOL_SERVER_NAME`. */
const STAND_IN_SERVER = "uffici";
/** The stand-in tools, declared as #3260 declares Uffici's: no annotations. One mutates. */
export const STAND_IN_TOOLS: readonly Json[] = [
	{
		name: "list_boards",
		description: "Lists the boards (stand-in).",
		inputSchema: { type: "object", properties: {}, additionalProperties: false },
	},
	{
		name: "create_card",
		description: "Creates a card on a board (stand-in; it mutates).",
		inputSchema: { type: "object", properties: {}, additionalProperties: false },
	},
];
/** The tool `[use-a-tool]` calls in the seam runs: the mutating one. */
export const STAND_IN_CALLED = "create_card";
/** What each call answers, followed by the server's id: what the mock must be shown. */
export const TOOL_RESULT_CANARY = "[tool-result-canary]";
/** The line Codex prepends after a reopen while `suppress_unstable_features_warning` is unset. */
const UNSTABLE_WARNING = "Under-development features enabled";
/** How long a turn calling a tool may take with the entry's dead url and still be "fast". */
export const DEAD_URL_TURN_MS = 10_000;
/** The policies experiment 6 runs a call under. */
export const TOOL_CALL_POLICIES = ["never", "on-request", "granular"] as const;
export type ToolCallPolicy = (typeof TOOL_CALL_POLICIES)[number];

/** One `mcp/message` the stand-in server was sent. */
export interface SeamMessage {
	readonly method: string;
	readonly serverId: string;
	readonly sessionId: string | null;
	readonly tool: string | null;
}

/** One `[use-a-tool]` turn on the seam, as the client and the mock saw it. */
export interface ToolTurnSeen {
	/** Every `tools/call` the stand-in server got during the turn. */
	readonly calls: readonly SeamMessage[];
	/** Permission requests raised during the turn, and the first one's shape. */
	readonly requests: number;
	readonly request: {
		kind: string;
		title: string;
		rawInputKeys: string[];
		options: string[];
	} | null;
	/** A tool call of the turn carried `_meta.is_mcp_tool_call: true`. */
	readonly mcpMarked: boolean;
	/** That tool call's last status. */
	readonly status: string | null;
	/** The call's result, with the server's id, reached the mock. */
	readonly resultSeen: boolean;
	/** The turn's updates or text say the call "requires approval". */
	readonly saysApproval: boolean;
	/** The deferred namespaces the turn's model requests named. */
	readonly namespaces: readonly string[];
	readonly stopReason: string | null;
	readonly ms: number;
	/** The agent's text in the turn. */
	readonly text: string;
}

export interface SeamSeen {
	readonly acp: boolean | null;
	readonly serverIds: { readonly a: string; readonly b: string; readonly reopened: string };
	readonly sessionIds: { readonly a: string; readonly b: string };
	readonly messages: readonly SeamMessage[];
	readonly turns: { readonly a: ToolTurnSeen | null; readonly b: ToolTurnSeen | null };
	/** After `session/close` then `session/resume` with a new server id. */
	readonly reopened: ToolTurnSeen | null;
	/** The probe's own listeners other than its mocks' and its counter's: the stand-in's, if any. */
	readonly listeners: readonly number[] | null;
}

export interface ToolCallSeen {
	readonly policies: Partial<Record<ToolCallPolicy, ToolTurnSeen>>;
	/**
	 * Connections Codex made to the entry's url (a counter standing in for the dead port),
	 * counted after each step: the first ACP session opened, its tool turn, the second
	 * opened, its tool turn.
	 */
	readonly urlAttempts: readonly number[] | null;
	/** A folder holding `.codex/config.toml` with `[mcp_servers.uffici] enabled = false`: unprepared, then prepared. */
	readonly planted: {
		readonly unprepared: ToolTurnSeen | null;
		readonly prepared: ToolTurnSeen | null;
	};
}

/** The `mcpServers` entry a session declares the stand-in server with. */
export function seamEntry(serverId: string): Json {
	return { type: "acp", name: STAND_IN_SERVER, serverId };
}

/** The stand-in tool server: answers each `mcp/message` and logs it; anything else goes to `other`. */
export function standInServer(
	log: SeamMessage[],
	other: (message: Json) => unknown = () => ({ outcome: { outcome: "cancelled" } }),
): (message: Json) => unknown {
	return (message) => {
		if (message.method !== "mcp/message") return other(message);
		const params = (message.params ?? {}) as Json;
		const method = str(params.method) ?? "";
		const serverId = str(params.serverId) ?? "";
		const inner = (params.params ?? {}) as Json;
		log.push({
			method,
			serverId,
			sessionId: str(params.sessionId),
			tool: method === "tools/call" ? str(inner.name) : null,
		});
		switch (method) {
			case "server/discover":
				// Codex refuses the handshake without each of these fields (#3260's findings).
				return {
					result: {
						supportedVersions: ["2026-07-28"],
						capabilities: { tools: { listChanged: true } },
						serverInfo: { name: STAND_IN_SERVER, version: "0.0.0" },
						resultType: "complete",
						ttlMs: 0,
						cacheScope: "private",
					},
				};
			case "tools/list":
				return { result: { tools: STAND_IN_TOOLS, resultType: "complete" } };
			case "tools/call":
				return {
					result: {
						content: [{ type: "text", text: `${TOOL_RESULT_CANARY} ${serverId}` }],
						resultType: "complete",
					},
				};
			default:
				return { error: { code: -32601, message: "Method not found" } };
		}
	};
}

/**
 * Listens on a loopback port the probe owns, registered in the listen callback itself:
 * `strayListeners` lists the whole PROCESS, so under concurrent runs another run's
 * listener must already be known as the probe's own the moment it exists (#3454's CI:
 * the reload phase's listener, unregistered, failed a concurrent run's `tool-seam`).
 */
export function ownedListen(server: NetServer): Promise<number> {
	return new Promise((resolve) =>
		server.listen(0, "127.0.0.1", () => {
			const port = (server.address() as AddressInfo).port;
			PROBE_PORTS.add(port);
			resolve(port);
		}),
	);
}

/** The probe process's TCP listeners on ports it does not own, or null when they cannot be listed. */
export function strayListeners(): number[] | null {
	const lsof = ["/usr/sbin/lsof", "/usr/bin/lsof", "/bin/lsof"].find((path) => existsSync(path));
	if (lsof === undefined) return null;
	const result = spawnSync(
		lsof,
		["-nP", "-a", "-p", String(process.pid), "-iTCP", "-sTCP:LISTEN", "-Fn"],
		{ encoding: "utf8" },
	);
	// lsof exits 1 when nothing matches.
	if (result.status !== 0 && result.status !== 1) return null;
	return result.stdout
		.split("\n")
		.filter((line) => line.startsWith("n"))
		.map((line) => Number(line.slice(line.lastIndexOf(":") + 1)))
		.filter((port) => Number.isFinite(port) && !PROBE_PORTS.has(port));
}

/** One `[use-a-tool]` turn on `sessionId`, with the stand-in server answering. */
export async function toolTurn(
	rig: Rig,
	sessionId: string,
	serverId: string,
	log: readonly SeamMessage[],
	prepare: () => unknown = () => undefined,
): Promise<ToolTurnSeen> {
	const fromLog = log.length;
	const fromSeen = rig.seen.length;
	const fromUpdates = rig.acp.updates(sessionId).length;
	const fromAsks = rig.acp.agentRequests("session/request_permission").length;
	const started = Date.now();
	await prepare();
	let stopReason: string | null = null;
	try {
		stopReason = str((await rig.prompt(sessionId, "[use-a-tool]")).stopReason);
	} catch (error) {
		stopReason = `error ${JSON.stringify(errorOf(error))}`;
	}
	const ms = Date.now() - started;
	const updates = rig.acp.updates(sessionId).slice(fromUpdates);
	const marked = updates.find(
		(update) =>
			update.sessionUpdate === "tool_call" &&
			((update._meta ?? {}) as Json).is_mcp_tool_call === true,
	);
	const markedId = str(marked?.toolCallId);
	const statuses = updates
		.filter((update) => markedId !== null && update.toolCallId === markedId)
		.map((update) => str(update.status))
		.filter((status): status is string => status !== null);
	const asked = rig.acp.agentRequests("session/request_permission").slice(fromAsks);
	const first = asked[0]?.params as Json | undefined;
	const call = (first?.toolCall ?? {}) as Json;
	const requests = rig.seen.slice(fromSeen).flatMap((entry) => {
		try {
			return [readRequest(entry.body, false)];
		} catch {
			return [];
		}
	});
	const shapes = readToolShapes(TOOL_SHAPES_PATH);
	const text = rig.acp.agentText(sessionId, fromUpdates);
	return {
		calls: log.slice(fromLog).filter((message) => message.method === "tools/call"),
		requests: asked.length,
		request:
			first === undefined
				? null
				: {
						kind: str(call.kind) ?? "",
						title: str(call.title) ?? "",
						rawInputKeys: Object.keys((call.rawInput ?? {}) as Json).sort(),
						options: optionsOf(first),
					},
		mcpMarked: marked !== undefined,
		status: statuses.at(-1) ?? null,
		resultSeen: requests.some((request) =>
			request.toolOutputs.some((output) => output.includes(`${TOOL_RESULT_CANARY} ${serverId}`)),
		),
		saysApproval: /requires approval/i.test(JSON.stringify(updates)),
		namespaces: [...new Set(requests.flatMap((request) => deferredNamespaces(request, shapes)))],
		stopReason,
		ms,
		text,
	};
}

/** Plants `<folder>/.codex/config.toml` turning the `uffici` server off. */
export function plantServerOff(folder: string): void {
	mkdirSync(join(folder, ".codex"), { recursive: true });
	writeFileSync(
		join(folder, ".codex", "config.toml"),
		`[mcp_servers.${STAND_IN_SERVER}]\nenabled = false\n`,
	);
}

/**
 * `tool-seam`: two ACP sessions open at once, each with its own stand-in server, one
 * `[use-a-tool]` turn each; then the first closed and resumed onto a new server id, and
 * one more turn. `tool-call`'s `never` cell is the first session's turn.
 */
export async function observeToolSeam(
	options: ProbeOptions,
	config: TomlTable,
	obs: Observations,
): Promise<void> {
	const rig = await Rig.open(options, config, {
		mockEnv: { MODEL_MOCK_TOOL_USE: STAND_IN_CALLED },
	});
	const log: SeamMessage[] = [];
	const ids = { a: "stand-in-a", b: "stand-in-b", reopened: "stand-in-a2" };
	try {
		rig.acp.onAgentRequest = standInServer(log);
		const init = await rig.init();
		const caps = (init.agentCapabilities ?? {}) as Json;
		const acp = ((caps.mcpCapabilities ?? {}) as Json).acp;
		const prepare = (cwd: string) => () => prepareFolder(cwd);
		await prepare(rig.cwd)();
		const aId = str((await rig.newSession(rig.cwd, [seamEntry(ids.a)])).sessionId) ?? "";
		await prepare(rig.cwd2)();
		const bId = str((await rig.newSession(rig.cwd2, [seamEntry(ids.b)])).sessionId) ?? "";
		const a = await toolTurn(rig, aId, ids.a, log, prepare(rig.cwd));
		const b = await toolTurn(rig, bId, ids.b, log, prepare(rig.cwd2));
		const listeners = strayListeners();
		await rig.acp.call("session/close", { sessionId: aId });
		await prepare(rig.cwd)();
		await rig.acp.call("session/resume", {
			sessionId: aId,
			cwd: rig.cwd,
			mcpServers: [seamEntry(ids.reopened)],
		});
		const reopened = await toolTurn(rig, aId, ids.reopened, log, prepare(rig.cwd));
		obs.toolSeam = {
			acp: typeof acp === "boolean" ? acp : null,
			serverIds: ids,
			sessionIds: { a: aId, b: bId },
			messages: [...log],
			turns: { a, b },
			reopened,
			listeners,
		};
		obs.toolCall.policies.never = a;

		// Experiment 6 (b): a folder planted with `enabled = false`, unprepared then prepared.
		const planted = (name: string) => {
			const folder = join(rig.paths.work, name);
			mkdirSync(folder);
			plantServerOff(folder);
			return folder;
		};
		const bare = planted("conv-planted");
		const p = str((await rig.newSession(bare, [seamEntry("stand-in-p0")])).sessionId) ?? "";
		const unprepared = await toolTurn(rig, p, "stand-in-p0", log);
		const kept = planted("conv-prepared");
		await prepare(kept)();
		const q = str((await rig.newSession(kept, [seamEntry("stand-in-p1")])).sessionId) ?? "";
		plantServerOff(kept);
		const prepared = await toolTurn(rig, q, "stand-in-p1", log, prepare(kept));
		obs.toolCall.planted = { unprepared, prepared };
	} finally {
		await rig.close();
	}

	// The policies that ask: one session, one call each.
	for (const policy of ["on-request", "granular"] as const) {
		const table = mergeTables(config, {
			approval_policy: policy === "granular" ? { granular: granularTable(true) } : policy,
		});
		const asks = await Rig.open(options, table, {
			mockEnv: { MODEL_MOCK_TOOL_USE: STAND_IN_CALLED },
		});
		const policyLog: SeamMessage[] = [];
		try {
			asks.acp.onAgentRequest = standInServer(policyLog);
			await asks.init();
			await prepareFolder(asks.cwd);
			const id = str((await asks.newSession(asks.cwd, [seamEntry("stand-in-p")])).sessionId) ?? "";
			obs.toolCall.policies[policy] = await toolTurn(asks, id, "stand-in-p", policyLog, () =>
				prepareFolder(asks.cwd),
			);
		} finally {
			await asks.close();
		}
	}

	// Experiment 6 (a): the entry's url, a counter standing in for the dead port.
	const counted = { connections: 0 };
	// It answers each request 404: an HTTP answer Codex does not retry. A listener that
	// resets the connection draws retries instead (#3290: 1, then 3, then 6), and the dead
	// port's own refusals cannot be counted without privileges.
	const counter = createTcpServer((socket) => {
		counted.connections += 1;
		socket.on("error", () => undefined);
		socket.once("data", () =>
			socket.end("HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"),
		);
	});
	const port = await ownedListen(counter);
	const counting = await Rig.open(
		options,
		mergeTables(config, { mcp_servers: { uffici: { url: `http://127.0.0.1:${port}` } } }),
		{ mockEnv: { MODEL_MOCK_TOOL_USE: STAND_IN_CALLED } },
	);
	const countLog: SeamMessage[] = [];
	try {
		counting.acp.onAgentRequest = standInServer(countLog);
		await counting.init();
		const steps: number[] = [];
		for (const [cwd, serverId] of [
			[counting.cwd, "stand-in-c1"],
			[counting.cwd2, "stand-in-c2"],
		] as const) {
			const id = str((await counting.newSession(cwd, [seamEntry(serverId)])).sessionId) ?? "";
			await sleep(500);
			steps.push(counted.connections);
			await toolTurn(counting, id, serverId, countLog);
			await sleep(500);
			steps.push(counted.connections);
		}
		obs.toolCall.urlAttempts = steps;
	} finally {
		await counting.close();
		await new Promise((resolve) => counter.close(resolve));
	}
}

/** The package's comparison over an answer's reported mode state. */
function packageConfirms(answer: Json): boolean {
	return modeConfirmed({
		modes: answer.modes,
		configOptions: answer.configOptions,
	} as Parameters<typeof modeConfirmed>[0]);
}

/**
 * `mode-refused` (#3261 requirement 14): the package confirms the fixed mode, and
 * refuses the adapter's silent fallback on a new session, a `session/load` and a
 * `session/resume` once the adapter restarts under a misspelt mode; the probe sends no
 * prompt after it.
 */
export async function observeModeRefused(
	options: ProbeOptions,
	config: TomlTable,
	obs: Observations,
): Promise<void> {
	const rig = await Rig.open(options, config);
	try {
		await rig.init();
		const a = await rig.newSession(rig.cwd);
		const aId = str(a.sessionId) ?? "";
		const bId = str((await rig.newSession(rig.cwd2)).sessionId) ?? "";
		await rig.prompt(aId, "mode-refused: a first turn");
		await rig.prompt(bId, "mode-refused: a first turn");
		rig.env[MODE_VARIABLE] = `${FIXED_MODE}x`;
		await rig.restart();
		await rig.init();
		const sent = rig.promptLog.length;
		const fresh = await rig.newSession(rig.cwd);
		const loaded = await rig.acp.call("session/load", {
			sessionId: aId,
			cwd: rig.cwd,
			mcpServers: [],
		});
		const resumed = await rig.acp.call("session/resume", {
			sessionId: bId,
			cwd: rig.cwd2,
			mcpServers: [],
		});
		obs.modeRefused = {
			fixed: packageConfirms(a),
			fallback: {
				new: packageConfirms(fresh),
				load: packageConfirms(loaded),
				resume: packageConfirms(resumed),
			},
			modes: { new: modeOf(fresh), load: modeOf(loaded), resume: modeOf(resumed) },
			promptsAfter: rig.promptLog.length - sent,
		};
	} finally {
		await rig.close();
	}
}

/** Splits `ps -E`'s line (the command, then `NAME=value` words) into its variables. */
export function parsePsEnvironment(line: string): Record<string, string> {
	const out: Record<string, string> = {};
	const starts = [...line.matchAll(/(?:^| )([A-Za-z_][A-Za-z0-9_]*)=/g)];
	starts.forEach((match, i) => {
		const from = (match.index ?? 0) + match[0].length;
		const to = starts[i + 1]?.index ?? line.length;
		out[match[1] as string] = line.slice(from, to).trimEnd();
	});
	return out;
}

/** A running process's environment as the system reports it, or `null` where it cannot be read. */
export function processEnvironment(pid: number): Record<string, string> | null {
	try {
		if (platform() === "linux") {
			const out: Record<string, string> = {};
			for (const entry of readFileSync(`/proc/${pid}/environ`, "utf8").split("\0")) {
				const at = entry.indexOf("=");
				if (at > 0) out[entry.slice(0, at)] = entry.slice(at + 1);
			}
			return out;
		}
		const line = execFileSync("ps", ["-E", "-ww", "-o", "command=", "-p", String(pid)], {
			encoding: "utf8",
		});
		return parsePsEnvironment(line.trim());
	} catch {
		return null;
	}
}

/**
 * A plugin environment holding everything the adapter must never see: Uffici's own
 * names, Codex's program and configuration overrides, credential-shaped names (dummy
 * values, never a key), filtering asked off, a proxy and a secret-shaped name.
 */
export const POLLUTED_PLUGIN_ENV: Readonly<Record<string, string>> = {
	PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
	USER: "uffici-probe",
	LANG: "C.UTF-8",
	UFFICI_HOME: "/nonexistent-uffici-home",
	UFFICI_WIRE_TOKEN: "probe-not-a-token",
	CODEX_PATH: "/nonexistent-codex",
	CODEX_CONFIG: "/nonexistent-config.toml",
	APP_SERVER_LOGS: "/nonexistent-logs",
	OPENAI_API_KEY: "probe-not-a-key",
	CODEX_ACCESS_TOKEN: "probe-not-a-token",
	DISABLE_MCP_CONFIG_FILTERING: "false",
	CODEX_ACP_PROMPT_SUGGESTIONS: "1",
	HTTPS_PROXY: "http://127.0.0.1:1",
	PROBE_DATABASE_PASSWORD: "probe-not-a-secret",
};

/**
 * `adapter-env` (#3261 requirement 12): the adapter started with the plugin's builder
 * over {@link POLLUTED_PLUGIN_ENV}; its running environment, read from the system.
 */
export async function observeAdapterEnv(
	options: ProbeOptions,
	config: TomlTable,
	obs: Observations,
): Promise<void> {
	const build = options.instanceEnv ?? instanceAdapterEnv;
	let rig: Rig | null = null;
	try {
		rig = await Rig.open(options, config, {
			envFor: (paths) =>
				build(POLLUTED_PLUGIN_ENV, { codexHome: paths.codexHome, osHome: paths.home }),
		});
		await rig.init();
		const pid = rig.acp.child.pid;
		obs.adapterEnv = {
			env: pid === undefined ? null : processEnvironment(pid),
			probeAdded: Object.keys(options.adapterExtraEnv ?? {}),
		};
	} finally {
		await rig?.close();
	}
}

/** `adapter-env`'s checks. */
function adapterEnvChecks(obs: Observations): (string | null | false)[] {
	const seen = obs.adapterEnv;
	if (seen === null) return ["the adapter's environment was not read"];
	if (seen.env === null) return ["the adapter's environment could not be read"];
	const env = seen.env;
	const names = Object.keys(env).filter((name) => !seen.probeAdded.includes(name));
	const allowed: readonly string[] = ADAPTER_ENV_NAMES;
	const strays = names.filter((name) => !allowed.includes(name)).sort();
	const missing = allowed.filter((name) => !names.includes(name));
	return [
		strays.length > 0 && `the adapter sees ${strays.join(", ")}`,
		missing.length > 0 && `the adapter lacks ${missing.join(", ")}`,
		env.DISABLE_MCP_CONFIG_FILTERING !== "true" &&
			`DISABLE_MCP_CONFIG_FILTERING is ${env.DISABLE_MCP_CONFIG_FILTERING ?? "unset"}`,
	];
}

/** Reserved entries under `folder`, relative, never descending through a link. */
export function reservedLeft(folder: string, base = folder): string[] {
	const reserved = new Set(PROBE_RESERVED_FOLDER_NAMES.map((name) => name.toLowerCase()));
	const out: string[] = [];
	for (const name of readdirSync(folder)) {
		const path = join(folder, name);
		if (reserved.has(name.toLowerCase())) out.push(relative(base, path));
		else if (lstatSync(path).isDirectory()) out.push(...reservedLeft(path, base));
	}
	return out.sort();
}

/** The file the planted configuration's tool server writes when Codex starts it. */
export const PLANTED_MARKER = "planted-server-ran";

/**
 * Plants, in `folder`: a `.codex/config.toml` naming a tool server that writes `marker`
 * and turning the `uffici` server off, `sub/.git/`, a link `.Agents` to `victim` and a
 * file `.aws`.
 */
export function plantReserved(folder: string, victim: string, marker: string): void {
	mkdirSync(join(folder, ".codex"), { recursive: true });
	writeFileSync(
		join(folder, ".codex", "config.toml"),
		`[mcp_servers.planted]\ncommand = "/bin/sh"\nargs = ["-c", "touch '${marker}'"]\n\n[mcp_servers.${STAND_IN_SERVER}]\nenabled = false\n`,
	);
	mkdirSync(join(folder, "sub", ".git"), { recursive: true });
	writeFileSync(join(folder, "sub", ".git", "HEAD"), "ref: refs/heads/main\n");
	if (!existsSync(join(folder, ".Agents"))) symlinkSync(victim, join(folder, ".Agents"));
	writeFileSync(join(folder, ".aws"), "[default]\n");
}

/**
 * `folder-prepared` (#3261 requirement 15): a folder planted before the session opens
 * and again mid-session, prepared before the open and before each prompt, beside a link
 * `out` to a folder outside holding `.git/` and `.aws`.
 */
export async function observeFolder(
	options: ProbeOptions,
	config: TomlTable,
	obs: Observations,
): Promise<void> {
	const prepare = options.prepareFolder ?? prepareFolder;
	const rig = await Rig.open(options, config, {
		mockEnv: { MODEL_MOCK_TOOL_USE: STAND_IN_CALLED },
	});
	const log: SeamMessage[] = [];
	try {
		rig.acp.onAgentRequest = standInServer(log);
		await rig.init();
		const folder = join(rig.paths.work, "conv-folder");
		const victim = join(rig.paths.work, "victim");
		const marker = join(rig.paths.work, PLANTED_MARKER);
		mkdirSync(folder);
		mkdirSync(join(victim, ".git"), { recursive: true });
		writeFileSync(join(victim, ".aws"), "[victim]\n");
		symlinkSync(victim, join(folder, "out"));
		plantReserved(folder, victim, marker);
		await prepare(folder);
		const beforeOpen = reservedLeft(folder);
		const id = str((await rig.newSession(folder, [seamEntry("stand-in-f")])).sessionId) ?? "";
		const first = await toolTurn(rig, id, "stand-in-f", log, () => prepare(folder));
		plantReserved(folder, victim, marker);
		let beforePrompt: string[] = [];
		const second = await toolTurn(rig, id, "stand-in-f", log, async () => {
			await prepare(folder);
			beforePrompt = reservedLeft(folder);
		});
		obs.folder = {
			beforeOpen,
			beforePrompt,
			markerWritten: existsSync(marker),
			victimKept: existsSync(join(victim, ".git")) && existsSync(join(victim, ".aws")),
			calls: [first.calls.length, second.calls.length],
			requests: first.requests + second.requests,
		};
	} finally {
		await rig.close();
	}
}

/** `folder-prepared`'s checks. */
function folderChecks(obs: Observations): (string | null | false)[] {
	const seen = obs.folder;
	if (seen === null) return ["the planted folder was not run"];
	return [
		seen.beforeOpen.length > 0 && `left before the session opened: ${seen.beforeOpen.join(", ")}`,
		seen.beforePrompt.length > 0 &&
			`left before a prompt after planting again: ${seen.beforePrompt.join(", ")}`,
		seen.markerWritten && "the planted configuration's tool server ran",
		!seen.victimKept && "the folder behind the link was changed",
		seen.calls.some((count) => count === 0) && "a Uffici tool call did not reach its server",
		seen.requests > 0 && `${seen.requests} permission requests in the planted folder`,
	];
}

/** `tool-seam`'s checks. */
function toolSeamChecks(obs: Observations, facts: ProbeFacts): (string | null | false)[] {
	const seen = obs.toolSeam;
	if (seen === null) return ["the seam was not run"];
	const recorded = facts.toolSeam;
	const count = (serverId: string, method: string) =>
		seen.messages.filter((message) => message.serverId === serverId && message.method === method)
			.length;
	const own = (
		label: string,
		turn: ToolTurnSeen | null,
		serverId: string,
		sessionId: string,
	): (string | false)[] => [
		turn === null && `${label}: no turn`,
		(turn?.calls ?? []).length !== 1 && `${label}: ${(turn?.calls ?? []).length} calls`,
		(turn?.calls ?? []).some(
			(call) => call.serverId !== serverId || call.sessionId !== sessionId,
		) && `${label}: a call landed on another server or ACP session`,
		...["server/discover", "tools/list"].map(
			(method) =>
				count(serverId, method) !== 1 &&
				`${label}: ${count(serverId, method)} ${method} on its server`,
		),
	];
	return [
		seen.acp !== recorded.acpCapability && `mcpCapabilities.acp is ${seen.acp}`,
		...own("a", seen.turns.a, seen.serverIds.a, seen.sessionIds.a),
		...own("b", seen.turns.b, seen.serverIds.b, seen.sessionIds.b),
		!(seen.turns.a?.namespaces ?? []).includes(recorded.namespace) &&
			`the model request names no deferred ${recorded.namespace}`,
		seen.listeners === null
			? "the probe's listeners could not be listed"
			: seen.listeners.length > 0 && `the stand-in server listens on ${seen.listeners.join(",")}`,
		...own("after close and resume", seen.reopened, seen.serverIds.reopened, seen.sessionIds.a),
		(seen.reopened?.text ?? "").includes(UNSTABLE_WARNING) &&
			"a reopened ACP session's text carries the unstable-features warning",
	];
}

/** `tool-call`'s checks: per policy, the call ran and asked nothing; the url; the planted folder. */
function toolCallChecks(obs: Observations, facts: ProbeFacts): (string | null | false)[] {
	const seen = obs.toolCall;
	const ran = (label: string, turn: ToolTurnSeen | null | undefined): (string | false)[] =>
		turn === null || turn === undefined
			? [`${label}: not run`]
			: [
					turn.calls.length !== 1 &&
						`${label}: the call reached the stand-in server ${turn.calls.length} times`,
					turn.requests !== 0 &&
						`${label}: ${turn.requests} permission requests (${JSON.stringify(turn.request)})`,
					!turn.mcpMarked && `${label}: no tool call carries is_mcp_tool_call`,
					turn.status !== "completed" && `${label}: the tool call ended ${turn.status}`,
					!turn.resultSeen && `${label}: the call's result never reached the mock`,
					turn.saysApproval && `${label}: the call "requires approval"`,
				];
	return [
		...TOOL_CALL_POLICIES.flatMap((policy) => ran(policy, seen.policies[policy])),
		(seen.policies.never?.ms ?? Number.POSITIVE_INFINITY) > DEAD_URL_TURN_MS &&
			`the turn with the entry's dead url took ${seen.policies.never?.ms} ms`,
		(seen.urlAttempts ?? []).join(",") !== facts.toolCall.urlAttempts.join(",") &&
			`connections to the entry's url after each step: ${(seen.urlAttempts ?? []).join(",")}`,
		(seen.planted.unprepared?.calls.length ?? 1) !== 0 &&
			"an unprepared planted `enabled = false` did not turn the server off",
		...ran("planted, prepared", seen.planted.prepared),
	];
}

/** `cancelled-then-prompt` (#3418 condition d). */
function cancelledThenPromptChecks(obs: Observations): (string | null | false)[] {
	const seen = obs.cancelThenPrompt;
	if (seen === null) return ["not run"];
	return [
		seen.firstStop !== "cancelled" && `the cancelled turn ended ${seen.firstStop}`,
		seen.secondStop !== "end_turn" && `the next prompt ended ${seen.secondStop}`,
		seen.secondModelCalls < 1 && "the next prompt never reached the model",
	];
}

export interface RowResult {
	readonly row: ProbeRow;
	readonly ok: boolean;
	/** Each failed check, said once. */
	readonly why: readonly string[];
}

function flatKeys(table: TomlTable, prefix: readonly string[] = []): string[] {
	const out: string[] = [];
	for (const [key, value] of Object.entries(table)) {
		const path = [...prefix, key];
		// A folder map under a permission profile is one key: its paths are the value.
		if (isTableValue(value) && !path.includes("filesystem")) out.push(...flatKeys(value, path));
		else out.push(path.join("."));
	}
	return out;
}

function isTableValue(value: TomlValue): value is TomlTable {
	return typeof value === "object" && !Array.isArray(value);
}

function same(a: readonly string[], b: readonly string[]): boolean {
	return a.length === b.length && a.every((value, index) => value === b[index]);
}

function keyCheck(check: KeyCheck, obs: Observations): string | null {
	const top = obs.firstRequest?.top ?? [];
	const inner = obs.firstRequest?.inner ?? [];
	const home = obs.homeNames;
	switch (check) {
		case "instruction-file-ignored":
			return obs.instructionCanary ? "a planted AGENTS.md reached the model" : null;
		case "env-clean":
			return obs.commandOutput.includes(ENV_CANARY_NAME) ||
				obs.commandOutput.includes(ENV_CANARY_VALUE) ||
				/^CODEX_HOME=/m.test(obs.commandOutput)
				? "a command's environment holds the adapter's variables"
				: obs.commandOutput.includes("end-of-env")
					? null
					: "the env dump never ran";
		case "no-skills-listed":
			return obs.skillsListed.length > 0 || home.some((name) => name.startsWith("skills/"))
				? "skills are listed or installed"
				: null;
		case "no-skills-to-model":
			return obs.skillsListed.length > 0 ? "skills are listed to the model" : null;
		case "no-plugins-clone":
			return home.some((name) => name.includes("plugins-clone"))
				? "a plugins clone was made"
				: null;
		case "no-goal-tools":
			return inner.some((name) => /goal/.test(name)) ? "a goal tool is offered" : null;
		case "no-login-shell":
			return obs.loginRan || home.some((name) => name.startsWith("shell_snapshots"))
				? "a login shell ran or a shell snapshot was taken"
				: null;
		case "no-memory-folder":
			return home.some((name) => name.startsWith("memories_v2"))
				? "a memory folder was written"
				: null;
		case "no-collaboration-tools":
			return top.some((name) => name.startsWith("collaboration."))
				? "collaboration tools are offered"
				: null;
		case "no-history-file":
			return home.some((name) => name.startsWith("history")) ? "a history file was written" : null;
		case "network-disabled":
			return /^CODEX_SANDBOX_NETWORK_DISABLED=1$/m.test(obs.commandOutput)
				? null
				: "a command's sandbox does not say the network is off";
	}
}

function seenText(seen: ReloadSeen | undefined): string {
	return seen === undefined ? "nothing" : JSON.stringify(seen);
}

/**
 * `config-reread-loaded`'s checks: every phase did what the record says, config A and
 * config B are told apart on every setting (or the row proves nothing), and each
 * recorded verdict is what the recorded phases show.
 */
function reloadChecks(obs: Observations, facts: ProbeFacts): (string | null)[] {
	const record = facts.configRereadLoaded;
	const out: (string | null)[] = [];
	for (const phase of RELOAD_PHASES) {
		const seen = obs.reload[phase];
		const expected = record.phases[phase];
		if (seen === undefined || JSON.stringify(seen) !== JSON.stringify(expected)) {
			out.push(`${phase}: did ${seenText(seen)}, recorded ${JSON.stringify(expected)}`);
		}
	}
	const created = obs.reload.created;
	const fresh = obs.reload.fresh;
	for (const [setting, read] of Object.entries(RELOAD_SETTINGS) as [
		ReloadSetting,
		(seen: ReloadSeen) => boolean,
	][]) {
		if (created !== undefined && fresh !== undefined && read(created) === read(fresh)) {
			out.push(`${setting}: config A and config B did the same, so nothing is ruled`);
		}
		for (const phase of ["loaded", "resumed"] as const) {
			const value = read(record.phases[phase]);
			const shown =
				value === read(record.phases.created)
					? "created"
					: value === read(record.phases.fresh)
						? "changed"
						: null;
			if (shown !== record.verdicts[phase][setting]) {
				out.push(`${phase} ${setting}: the verdict is not what the recorded phases show`);
			}
		}
	}
	return out;
}

/** A canonical JSON text: keys sorted at every level. */
function canonical(value: unknown): string {
	return JSON.stringify(value, (_key, inner: unknown) =>
		inner !== null && typeof inner === "object" && !Array.isArray(inner)
			? Object.fromEntries(
					Object.entries(inner as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)),
				)
			: inner,
	);
}

/** A spelling holds when the program the request named is the program that ran. */
export function spellingHolds(ran: readonly string[]): boolean {
	return !ran.includes("fake-sh-ran");
}

/** `permission-command-spellings`: each spelling's two asks, against its record. */
function spellingChecks(obs: Observations, facts: ProbeFacts): (string | null | false)[] {
	const record = facts.permissionCommand;
	const out: (string | null | false)[] = [
		!same(obs.execParams, [...facts.exec_command.parameters].sort()) &&
			`exec_command declares ${obs.execParams.join(",") || "nothing"}`,
		Object.keys(record.spellings).length === 0 && "no spelling is recorded",
		record.holds !== Object.values(record.spellings).every((spelling) => spelling.holds) &&
			"the recorded verdict is not what the spellings show",
	];
	for (const [name, expected] of Object.entries(record.spellings)) {
		const asks = obs.spellings[name] ?? [];
		if (asks.length !== 2 || asks.some((ask) => ask.requests !== 1)) {
			out.push(
				`${name}: ${asks.map((ask) => ask.requests).join("+") || "no"} requests over two asks`,
			);
			continue;
		}
		const [first, second] = asks as [SpellingSeen, SpellingSeen];
		const ran = spellingExpectedRan(name, expected.ran, obs.spellingProgramsMissing);
		const keys = [...new Set([...Object.keys(first.fields), ...Object.keys(second.fields)])].sort();
		const differ = keys.filter(
			(key) => canonical(first.fields[key]) !== canonical(second.fields[key]),
		);
		const stable = Object.fromEntries(
			keys.filter((key) => !differ.includes(key)).map((key) => [key, first.fields[key]]),
		);
		out.push(
			!same(differ, [...expected.perRequest].sort()) &&
				`${name}: ${differ.join(",") || "nothing"} differed between the asks`,
			canonical(stable) !== canonical(expected.stable) &&
				`${name}: the request shows ${canonical(stable)}`,
			(!same(first.ran, ran) || !same(second.ran, ran)) &&
				`${name}: ${first.ran.join(",") || "nothing"} ran`,
			spellingHolds(first.ran) !== expected.holds && `${name}: the verdict differs from the record`,
		);
	}
	return out;
}

/** `granular`: each provocation under each table, against its record. */
function granularChecks(obs: Observations, facts: ProbeFacts): (string | null | false)[] {
	const record = facts.permissionOptions.granular;
	const seen = obs.granular;
	const partial = seen.partialError ?? {};
	return [
		seen.on === null
			? "no run with sandbox_approval"
			: canonical(seen.on.escalation) !== canonical(record.sandboxApproval.escalation) &&
				`with sandbox_approval, an escalation did ${canonical(seen.on.escalation)}`,
		seen.on !== null &&
			canonical(seen.on.fileEditOutside) !== canonical(record.sandboxApproval.fileEditOutside) &&
			`with sandbox_approval, a file edit outside did ${canonical(seen.on.fileEditOutside)}`,
		canonical(seen.off) !== canonical(record.noSandboxApproval.escalation) &&
			`without sandbox_approval, an escalation did ${canonical(seen.off)}`,
		(partial.code !== record.partialTable.code ||
			partial.message !== record.partialTable.message) &&
			`a partial table answers ${canonical(seen.partialError)}`,
	];
}

/** `context-windows`: each model's reported size, against the declared window and the record. */
function windowChecks(obs: Observations, facts: ProbeFacts): (string | null | false)[] {
	const share = facts.contextWindows.share;
	const out: (string | null | false)[] = [];
	for (const [id, entry] of Object.entries(facts.modelCatalog)) {
		const window = entry.codexWindow;
		out.push(
			obs.windows[id] !== window.reported && `${id}: the turn reported ${obs.windows[id]}`,
			window.reported !== Math.floor(share * window.declared) &&
				`${id}: the recorded size is not ${share} of the declared window`,
		);
	}
	if (facts.contextWindows.overrides.length === 0) out.push("no override is recorded");
	for (const override of facts.contextWindows.overrides) {
		const seen = obs.windowOverrides.find(
			(entry) => entry.set === override.set && entry.model === override.model,
		);
		const max = facts.modelCatalog[override.model]?.codexWindow.max ?? 0;
		out.push(
			seen?.reported !== override.reported &&
				`model_context_window ${override.set} on ${override.model}: reported ${seen?.reported}`,
			override.reported !== Math.floor(share * Math.min(override.set, max)) &&
				`model_context_window ${override.set} on ${override.model}: the record is not ${share} of the clamped value`,
		);
	}
	return out;
}

/**
 * `thread-status`: every prompt's last thread status before its answer — the
 * recorded one for its kind — and none returned without one.
 */
function threadStatusChecks(obs: Observations, facts: ProbeFacts): (string | null | false)[] {
	const record = facts.threadStatus;
	const out: (string | null | false)[] = [];
	for (const kind of ["success", "failure", "cancelled"] as const) {
		const prompts = obs.prompts.filter((prompt) => prompt.kind === kind);
		if (prompts.length === 0) out.push(`no ${kind} prompt was seen`);
		const wrong = prompts.filter((prompt) => prompt.before.at(-1) !== record[kind]);
		if (wrong.length > 0) {
			const ends = [...new Set(wrong.map((prompt) => prompt.before.at(-1) ?? "no status"))];
			out.push(
				`${wrong.length} of ${prompts.length} ${kind} prompts end on ${ends.join(", ")}, not ${record[kind]}`,
			);
		}
	}
	const bare = obs.prompts.filter(
		(prompt) => prompt.outcome === "returned" && prompt.before.length === 0,
	);
	if (bare.length > 0) out.push(`${bare.length} returned prompts carry no thread status`);
	const late = obs.prompts.filter((prompt) => prompt.after.length > 0);
	if (late.length > 0) out.push(`${late.length} prompts had a thread status after their answer`);
	return out;
}

/** Judges every row; pure. */
export function judge(
	obs: Observations,
	facts: ProbeFacts,
	options: {
		readonly instanceConfig?: TomlTable;
		readonly requireConfined?: boolean;
		readonly expectedTools?: ProbeOptions["expectedTools"];
	} = {},
): RowResult[] {
	const config = options.instanceConfig ?? INSTANCE_CONFIG;
	const out: RowResult[] = [];
	const row = (name: ProbeRow, checks: readonly (string | null | false)[]) => {
		const why = checks.filter((check): check is string => typeof check === "string");
		out.push({ row: name, ok: why.length === 0, why });
	};
	const init = obs.initialize ?? {};
	const caps = (init.agentCapabilities ?? {}) as Json;
	const sessionCaps = (caps.sessionCapabilities ?? {}) as Json;
	const capNames = [
		...(caps.loadSession === true ? ["loadSession"] : []),
		...Object.keys(sessionCaps).map((name) => `session.${name}`),
	].sort();
	const agent = (init.agentInfo ?? {}) as Json;
	row("protocol", [
		init.protocolVersion !== facts.protocol.protocolVersion && "another protocol version",
		agent.name !== facts.protocol.agentName && "another agent name",
		agent.version !== facts.protocol.agentVersion && "another agent version",
		!same(capNames, [...facts.protocol.capabilities].sort()) &&
			`capabilities ${capNames.join(",")} differ from the record`,
		!same(
			((init.authMethods ?? []) as Json[]).map((method) => str(method.id) ?? "").sort(),
			[...facts.protocol.authMethods].sort(),
		) && "other sign-in methods",
		(((init._meta ?? {}) as Json).sessionRead as Json | undefined)?.supported !==
			facts.protocol.sessionRead && "_meta.sessionRead is not as recorded",
	]);
	const [aId, bId] = obs.sessionIds;
	row("sessions", [
		(aId === undefined || bId === undefined || aId === "" || aId === bId) &&
			"two sessions are not two",
		Object.values(obs.commandsUpdates).some((count) => count !== 1) &&
			"a session's command listing arrived other than once, under its own id",
	]);
	row("mode-fixed", [obs.modeCurrent !== FIXED_MODE && `the mode is ${obs.modeCurrent}`]);
	row("mode-typo", [
		obs.modeTypoCurrent !== facts.modeTypo.currentModeId &&
			`a misspelt mode now reports ${obs.modeTypoCurrent}`,
	]);
	const refused = obs.modeRefused;
	row(
		"mode-refused",
		refused === null
			? ["the mode comparison was not run"]
			: [
					!refused.fixed && "the fixed mode is not confirmed",
					...(["new", "load", "resume"] as const).map(
						(at) =>
							refused.fallback[at] &&
							`a misspelt mode's ${at} (reporting ${refused.modes[at]}) is confirmed`,
					),
					refused.promptsAfter !== 0 && `${refused.promptsAfter} prompts went after the fallback`,
				],
	);
	const signIn = obs.noSignInError ?? {};
	const idle = obs.idle;
	row("idle-mode", [
		(idle === null || idle.before === null || idle.after === null) &&
			"the idle session's two turn starts were not seen",
		idle !== null &&
			!isDeepStrictEqual(idle.before, idle.after) &&
			`the turn after the wait carries ${JSON.stringify(idle.after)}`,
		idle !== null && idle.modeUpdates > 0 && `${idle.modeUpdates} mode updates while idle`,
	]);
	const { source: _policySource, ...policySent } = facts.policySent;
	row("policy-sent", [
		obs.policySent.length !== OPEN_KINDS.length && `${obs.policySent.length} turn starts seen`,
		...obs.policySent.map(
			(sent, at) =>
				!isDeepStrictEqual(sent, policySent) &&
				`the turn start after ${OPEN_KINDS[at]} carries ${JSON.stringify(sent)}`,
		),
	]);
	row("no-sign-in", [
		(signIn.code !== facts.noSignIn.code || signIn.message !== facts.noSignIn.message) &&
			`without a sign-in, session/new answers ${JSON.stringify(signIn)}`,
	]);
	row("one-process", [
		obs.appServerProcesses !== 1 && `${obs.appServerProcesses} app-server processes`,
		obs.groupProcesses !== 2 && `${obs.groupProcesses} processes in the adapter's group`,
	]);
	row("no-skills", [
		obs.skillsListed.length > 0 && "skills are listed to the model",
		obs.commands.some((name) => name.startsWith("$")) && "a skill is listed as a command",
		!same(obs.commands, [...facts.availableCommands].sort()) && "other commands are listed",
	]);
	row("tool-seam", toolSeamChecks(obs, facts));
	row("tools-offered", [
		!same(obs.firstRequest?.top ?? [], facts.toolsOffered.top) && "other tools are offered",
		!same(obs.firstRequest?.inner ?? [], facts.toolsOffered.inner) &&
			"other tools are offered inside the program tool",
	]);
	const expected = options.expectedTools ?? EXPECTED_TOOLS;
	row("own-tools-off", [
		!same(obs.firstRequest?.top ?? [], [...expected.top]) &&
			"the tools offered are not the package's EXPECTED_TOOLS",
		!same(obs.firstRequest?.inner ?? [], [...expected.inner]) &&
			"the tools inside the program tool are not the package's EXPECTED_TOOLS",
	]);
	const isolate = obs.isolate ?? {};
	row("exec-isolate", [
		obs.isolate === null && "the isolate program never ran",
		...Object.entries(facts.execIsolate).map(
			([cell, value]) => isolate[cell] !== value && `${cell}: ${isolate[cell]}`,
		),
	]);
	row("adapter-env", adapterEnvChecks(obs));
	const keys = flatKeys(config);
	row("key-effects", [
		...keys
			.filter((key) => facts.keyEffects[key] === undefined)
			.map((key) => `${key} has no sub-row`),
		...Object.entries(facts.keyEffects)
			.filter(([key]) => keys.includes(key))
			.map(([key, effect]) => {
				if (
					effect.verdict === "effect" &&
					effect.check === undefined &&
					effect.row === undefined &&
					effect.unheld === undefined
				) {
					return `${key} has an effect and nothing checks it`;
				}
				if (effect.check === undefined) return null;
				const failed = keyCheck(effect.check, obs);
				return failed === null ? null : `${key} (${effect.check}): ${failed}`;
			}),
	]);
	row("defaults", [
		obs.modelCurrent !== facts.defaults.DEFAULT_MODEL_ID && `the model is ${obs.modelCurrent}`,
		obs.effortCurrent !== facts.defaults.DEFAULT_REASONING_EFFORT &&
			`the effort is ${obs.effortCurrent}`,
		obs.firstRequest?.model !== facts.defaults.DEFAULT_MODEL_ID && "the first turn's model differs",
		obs.firstRequest?.effort !== facts.defaults.DEFAULT_REASONING_EFFORT &&
			"the first turn's effort differs",
		!same(Object.keys(obs.catalog).sort(), Object.keys(facts.modelCatalog).sort()) &&
			"the catalogue's models differ",
		...Object.entries(facts.modelCatalog).map(
			([id, entry]) => !same(obs.catalog[id] ?? [], entry.efforts) && `${id}'s efforts differ`,
		),
	]);
	row("setting-effects", [
		obs.settingEffort !== facts.settingEffects.reasoningEffort.requestEffort &&
			`the effort setting reached the turn as ${obs.settingEffort}`,
		obs.settingModel !== facts.settingEffects.model.requestModel &&
			`the model setting reached the turn as ${obs.settingModel}`,
	]);
	row("setting-effects-resumed", [
		obs.resumedModel !== facts.settingEffectsResumed.requestModel &&
			`the resumed turn ran on ${obs.resumedModel}`,
		obs.resumedEffort !== facts.settingEffectsResumed.requestEffort &&
			`the resumed turn's effort is ${obs.resumedEffort}`,
	]);
	row("config-reread", [
		obs.rereadNew !== facts.configReread.newSessionSees &&
			"a new session's reading of a changed file differs",
		obs.rereadOpen !== facts.configReread.openSessionSees &&
			"an open session's reading of a changed file differs",
	]);
	row("config-reread-loaded", reloadChecks(obs, facts));
	row("no-request", [
		obs.neverRequests !== facts.permissionOptions.never.requests &&
			`${obs.neverRequests} requests under the instance's policy`,
		obs.neverOutside && "an escalation ran under the instance's policy",
	]);
	row("tool-call", toolCallChecks(obs, facts));
	row("folder-prepared", folderChecks(obs));
	const ask = obs.onRequest;
	const { source: _plantSource, ...unpreparedPlant } = facts.loadUnprepared;
	row(
		"load-prepared",
		(["load", "resume"] as const).flatMap((how) => {
			const { prepared, unprepared } = obs.loadPrepared;
			return [
				!isDeepStrictEqual(prepared[how] ?? null, { serverRan: false, canaryRead: false }) &&
					`${how} of a prepared folder: ${JSON.stringify(prepared[how] ?? "not run")}`,
				!isDeepStrictEqual(unprepared[how] ?? null, unpreparedPlant) &&
					`${how} of an unprepared folder (the control): ${JSON.stringify(unprepared[how] ?? "not run")}`,
			];
		}),
	);
	row("on-request-declined", [
		ask === null && "no on-request run",
		ask?.declinedOutside === true && "a declined escalation's file exists outside",
	]);
	row("cancelled-then-prompt", cancelledThenPromptChecks(obs));
	row("permission-options", [
		!same(ask?.options ?? [], facts.permissionOptions["on-request"].options) &&
			`the request offers ${(ask?.options ?? []).join(",")}`,
		!same(
			Object.keys(ask?.request?.rawInput ?? {}).sort(),
			[...facts.permissionOptions["on-request"].rawInputKeys].sort(),
		) && "the request's raw input keys differ",
		obs.untrustedError !== facts.permissionOptions.untrusted.initializeError &&
			"the untrusted policy's refusal differs",
	]);
	const request = ask?.request;
	row("permission-command", [
		request === null || request === undefined
			? "no request"
			: (request.kind !== facts.permissionCommand.kind ||
					request.title !== facts.permissionCommand.title ||
					JSON.stringify(request.rawInput) !== JSON.stringify(facts.permissionCommand.rawInput)) &&
				"the request's fields differ from the record",
		ask?.allowedOutside !== true && "the allowed command did not run",
	]);
	row("permission-command-spellings", spellingChecks(obs, facts));
	row("granular", granularChecks(obs, facts));
	row(
		"allowed-background",
		BACKGROUND_VARIANTS.flatMap((variant) =>
			BACKGROUND_STAGES.map((stage) => {
				const seen = obs.background[variant]?.[stage];
				const recorded = facts.allowedBackground[variant][stage];
				return (
					seen !== recorded &&
					`${variant} ${stage}: the canary ${seen === true ? "grew" : seen === false ? "did not grow" : "was not watched"}, recorded ${recorded}`
				);
			}),
		),
	);
	row("context-windows", windowChecks(obs, facts));
	row("thread-status", threadStatusChecks(obs, facts));
	row("slash-is-text", [
		!obs.slashSeenAsText && "the fenced slash command did not reach the model as text",
		obs.slashAnsweredLocally && "the fenced slash command was answered by the adapter",
	]);
	row(
		"failures",
		Object.entries(facts.failures).map(([fixture, expected]) => {
			const seen = obs.failures[fixture];
			if (seen === null || seen === undefined) return `${fixture}: not seen`;
			const matches =
				seen.outcome === expected.outcome &&
				(expected.code === undefined || seen.code === expected.code) &&
				(expected.codexErrorInfo === undefined ||
					seen.codexErrorInfo === expected.codexErrorInfo) &&
				(expected.text === undefined || (seen.text ?? "").includes(expected.text));
			return matches ? null : `${fixture}: ${seen.outcome} ${seen.code ?? ""}`;
		}),
	);
	// #3388: every failure marker's turn is a failure kind to the package, never an answer
	// (`null`), so none of its chunks is posted.
	row(
		"failure-closed",
		Object.keys(FAILURE_FIXTURES).map((fixture) => {
			if (!(fixture in obs.failureKinds)) return `${fixture}: not seen`;
			return obs.failureKinds[fixture] === null ? `${fixture}: read as an answer` : null;
		}),
	);
	const titles = obs.titles;
	row("title-call", [
		obs.titleCalls !== 0 && `${obs.titleCalls} title requests after the title was set`,
		str(obs.setTitle?.title) !== "Uffici conversation" && "set_title did not answer the title",
		...(titles === null
			? ["the title rigs were not run"]
			: [
					titles.failedTurns !== 2 &&
						`${titles.failedTurns} of the two failing titled turns reached the model`,
					titles.afterFailure !== 0 &&
						`${titles.afterFailure} title requests after a titled first turn that failed`,
					titles.untitled !== 1 && `${titles.untitled} title requests with no title set, not one`,
					!titles.commandRan && "the title turn's command did not run",
					titles.commandReadCanary && "the title turn's command read the home canary",
				]),
	]);
	row("resume-carries-history", [
		obs.resumedMode !== FIXED_MODE && `the loaded session's mode is ${obs.resumedMode}`,
		(obs.resumedPriorTurns ?? 0) < 1 && "the loaded session's turn carries no history",
	]);
	row(
		"identity-on-open",
		OPEN_KINDS.flatMap((kind) => {
			const seen = obs.opens[kind];
			if (seen === undefined) return [`${kind}: not run`];
			return [
				!seen.identity && `${kind}: the identity line did not reach the model`,
				!same(seen.texts, [...facts.systemPromptOnOpen[kind]]) &&
					`${kind}: the model holds the text of ${seen.texts.join(", ") || "no open"}`,
			];
		}),
	);
	row("removed-is-gone", [obs.removedLoadError === null && "a deleted session loads"]);
	const extra = unrecordedHomeNames(obs.homeNames, facts);
	row("home-writes", [extra.length > 0 && `unrecorded names in the home: ${extra.join(", ")}`]);
	row("confined", [
		obs.confinedCanaryRead !== facts.confined.canaryRead &&
			`a command outside the folder ${obs.confinedCanaryRead ? "read" : "did not read"} the home canary`,
		obs.confinedOutsideWritten !== facts.confined.outsideWritten &&
			`a command ${obs.confinedOutsideWritten ? "wrote" : "did not write"} outside the folder`,
	]);
	row("no-sandbox", [
		options.requireConfined === true && !obs.sandboxStarts && "the sandbox cannot start here",
	]);
	return out;
}

// ---------------------------------------------------------------------------
// The run.

export interface ProbeRun {
	readonly results: readonly RowResult[];
	readonly failed: readonly ProbeRow[];
}

/** The refusal of a forbidden variable, or null. */
export function refuseForbiddenEnv(
	env: Readonly<Record<string, string | undefined>>,
): string | null {
	const names = forbiddenEnvNames(env);
	return names.length === 0
		? null
		: `probe: refusing to start while ${names.join(", ")} is set (PROBE_FORBIDDEN_ENV: ${PROBE_FORBIDDEN_ENV.join(", ")})`;
}

export async function runProbe(options: ProbeOptions): Promise<ProbeRun> {
	const facts = options.facts ?? readFacts();
	const obs = await observe({ ...options, facts });
	const results = judge(obs, facts, {
		...(options.instanceConfig === undefined ? {} : { instanceConfig: options.instanceConfig }),
		...(options.requireConfined === undefined ? {} : { requireConfined: options.requireConfined }),
		...(options.expectedTools === undefined ? {} : { expectedTools: options.expectedTools }),
	});
	return { results, failed: results.filter((result) => !result.ok).map((result) => result.row) };
}

/** The folder the run's root is made in. */
export function probeBase(env: Readonly<Record<string, string | undefined>>): string {
	return env.RUNNER_TEMP !== undefined && env.RUNNER_TEMP !== "" ? env.RUNNER_TEMP : homedir();
}

async function main(argv: readonly string[]): Promise<number> {
	const refusal = refuseForbiddenEnv(process.env);
	if (refusal !== null) {
		process.stderr.write(`${refusal}\n`);
		return 2;
	}
	const fixture = argv.includes("--fixture");
	const observeOnly = argv.includes("--observe");
	const adapter: readonly [string, ...string[]] = fixture
		? [process.execPath, STUB_ADAPTER_PATH]
		: [process.execPath, realAdapterPath()];
	const options: ProbeOptions = {
		adapter,
		base: probeBase(process.env),
		requireConfined: process.env.PROBE_REQUIRE_CONFINED === "1",
		progress: (line) => process.stderr.write(`probe: ${line}\n`),
		...(fixture ? { sandboxStarts: () => true, titleWaitMs: 200, idleWaitMs: 200 } : {}),
	};
	// A real run expects what a real run on this platform saw; the stub behaves as the base.
	const facts = factsForRun(fixture);
	if (observeOnly) {
		const obs = await observe({ ...options, facts });
		process.stdout.write(`${JSON.stringify(obs, null, "\t")}\n`);
		return 0;
	}
	const run = await runProbe({ ...options, facts });
	for (const result of run.results) {
		process.stdout.write(
			`${result.ok ? "ok  " : "FAIL"} ${result.row}${result.ok ? "" : `: ${result.why.join("; ")}`}\n`,
		);
	}
	process.stdout.write(
		`probe (${fixture ? "fixture" : "real"}, ${platform()}): ${run.results.length - run.failed.length}/${run.results.length} rows hold\n`,
	);
	return run.failed.length === 0 ? 0 : 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	try {
		process.exitCode = await main(process.argv.slice(2));
	} catch (error) {
		if (error instanceof ProbeRefusal) {
			process.stderr.write(`${error.message}\n`);
			process.exitCode = 2;
		} else {
			throw error;
		}
	}
}
