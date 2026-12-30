/**
 * What every harness package implements: the ONE list of members the core relies
 * on, and the closed vocabularies those members answer in.
 *
 * Every member is written in terms of the Agent Client Protocol's stable v1 schema
 * and of what an adapter reports. None assumes how many processes a harness runs,
 * which tools it has, or how it is confined: those are the package's to know. The
 * core never names a harness, and a test fails if its source does.
 */

import type { DoctorLine } from "./doctor/lines.ts";
import type { ToolSeam } from "./tools/transport.ts";

// ─── Closed vocabularies ────────────────────────────────────────────────────

/** The kinds a permission request is classified into: a closed list of seven. */
export const PERMISSION_KINDS = [
	"command",
	"web",
	"edit_outside",
	"read_outside",
	"uffici_tool",
	"network_host",
	"other",
] as const;
export type PermissionKind = (typeof PERMISSION_KINDS)[number];

/** Why a turn failed, as far as the package can tell. */
export const FAILURE_KINDS = [
	"not_signed_in",
	"sign_in_expired",
	"quota",
	"model_error",
	"other",
] as const;
export type FailureKind = (typeof FAILURE_KINDS)[number];

/** What a harness's own tool call did, by kind. */
export const ACTIVITY_KINDS = ["command", "web", "read", "edit", "search", "other"] as const;
export type ActivityKind = (typeof ACTIVITY_KINDS)[number];

/** How a harness's own tool call ended; `refused` is its own confinement stopping it. */
export const ACTIVITY_OUTCOMES = ["ok", "failed", "refused"] as const;
export type ActivityOutcome = (typeof ACTIVITY_OUTCOMES)[number];

/** Why an instance cannot serve: the only reasons the core acts on. */
export const NOT_READY_REASONS = [
	"sign_in_required",
	"machine_policy",
	"mode_refused",
	"confinement_unavailable",
	"drift",
] as const;
export type NotReadyReason = (typeof NOT_READY_REASONS)[number];

/** A sign-in state: `unknown` is not a fault, `not_signed_in` is. */
export type SignInState = "unknown" | "signed_in" | "not_signed_in";

/** Whether the harness's confinement works on this machine. */
export type SandboxVerdict = "ok" | "cannot_start" | "does_not_confine";

/**
 * An instance fault, typed: the core reads `reason`, never the message. `start`,
 * `detectDrift`, `prepareFolder`, `confirmMode` and `beforeFirstPrompt` may throw it.
 */
export class InstanceNotReady extends Error {
	readonly reason: NotReadyReason;
	/**
	 * Which part of the instance is at fault, as one word of the package's own closed
	 * vocabulary (#3515): reported to the companion for `uffici doctor` and logged.
	 * Never a file name, a path or a person's text.
	 */
	readonly detail: string | undefined;

	constructor(
		reason: NotReadyReason,
		message = `the instance is not ready: ${reason}`,
		detail?: string,
	) {
		super(message);
		this.name = "InstanceNotReady";
		this.reason = reason;
		this.detail = detail !== undefined && DETAIL_PATTERN.test(detail) ? detail : undefined;
	}
}

/** The shape of a fault's detail, the wire's: one lower-case word. */
export const DETAIL_PATTERN = /^[a-z][a-z_]{0,31}$/;

// ─── What the members receive ───────────────────────────────────────────────

/** What the core read from the companion's hello that a package may need. */
export interface MachineFacts {
	/** Folders no agent may reach: the companion's own home and every other agent's. Absent until a companion sends it. */
	readonly denyRoots?: readonly string[];
	/**
	 * The companion's workspace, from its hello (`workspace`): every conversation's folder
	 * sits under it, so no setting may name it, hold it or sit inside it. Absent until a
	 * companion sends it.
	 */
	readonly workspace?: string;
}

/** One instance of the harness: the home it keeps, the plugin's data, the machine. */
export interface Instance {
	/** The instance home the companion gave this plugin (absolute). */
	readonly home: string;
	/** The plugin's own data directory (absolute). */
	readonly dataDir: string;
	/** Set by the core from the companion's hello, before `start`. */
	readonly machine: MachineFacts;
}

/** What the core read from the plugin's own environment for the agent: PATH, HOME and the manifest's pass-through names. */
export type AgentEnvironment = Readonly<Record<string, string>>;

/**
 * The adapter process a `start` hands the core: the core spawns it, as the leader of
 * its own process group, and speaks ACP over its stdio. `env` is the agent's complete
 * environment.
 */
export interface AgentCommand {
	readonly command: string;
	readonly args: readonly string[];
	readonly env: Readonly<Record<string, string>>;
	readonly cwd?: string;
	/**
	 * A file the adapter's stderr is appended to, kept at `0600`; absent, it is
	 * discarded. What an adapter writes there may carry anything, so a package names
	 * one only on a development build, never a release, and never forwards it.
	 */
	readonly stderrFile?: string;
}

/** A settings block: the core's current one, never `null`; `{}` for a package with no settings. */
export type Settings = Readonly<Record<string, unknown>>;

/** A JSON value an ACP message carries, unread by the core. */
export type AcpValue = unknown;

/**
 * An open session's state as the core keeps it: the `modes` and `configOptions`
 * of the answer to the session's last new, load or resume, updated from every
 * later `current_mode_update` and `config_option_update` of that session.
 */
export interface SessionModeState {
	readonly modes: AcpValue;
	readonly configOptions: AcpValue;
}

/** One model the adapter offers (#3605): its id and its reasoning efforts, in its order. */
export interface CatalogModel {
	readonly id: string;
	readonly efforts: readonly string[];
}

/** A session, as a package's member sees it. */
export interface HarnessSession {
	readonly sessionId: string;
	readonly modeState: SessionModeState;
	/** A request to the adapter for THIS session only. */
	send(method: string, params: Readonly<Record<string, AcpValue>>): Promise<AcpValue>;
}

/** What the core knows of the session a permission request arrived on. */
export interface PermissionContext {
	/** The session's working folder (absolute). */
	readonly folder: string;
}

/** The conversation a session is opened for. */
export interface ConversationRef {
	readonly conversationId: string;
	/** The conversation's working folder (absolute). */
	readonly folder: string;
}

/** One option of a permission request (ACP v1 `PermissionOption`). */
export interface PermissionOption {
	readonly optionId: string;
	readonly name: string;
	readonly kind: string;
}

/** A permission request (ACP v1 `session/request_permission` params), unread by the core. */
export interface PermissionRequest {
	readonly sessionId: string;
	readonly toolCall: AcpValue;
	readonly options: readonly PermissionOption[];
}

/** A package's reading of a permission request. */
export interface ClassifiedPermission {
	readonly kind: PermissionKind;
	/** For `command` and `web`, the action's raw text. */
	readonly action?: string;
	/** The option that allows this one request and persists nothing. */
	readonly onceOptionId?: string;
}

/** What the core does with a permission request it will not allow. */
export type UnexpectedRequestAnswer =
	| { readonly endTurn: true }
	| { readonly endTurn: false; readonly declineOptionId: string };

/** A turn, as `classifyFailure` reads it: an error, or a prompt that returned. */
export type TurnOutcome =
	| { readonly error: AcpValue }
	| {
			readonly stopReason: string;
			/** The root message text the prompt produced. */
			readonly text: string;
			/** The root session's `agent_message_chunk` updates of that prompt, in order. */
			readonly parts: readonly AcpValue[];
			/**
			 * The root session's `session_info_update`s of that prompt, in order, exactly as
			 * the adapter sent them and unread by the core: the signal a package reads to
			 * tell a failed turn from an answer, never the text (#3256 requirement 6).
			 */
			readonly infoUpdates: readonly AcpValue[];
	  };

/** A `tool_call` or `tool_call_update` of the root session, unread by the core. */
export type ToolCallUpdate = AcpValue;

/** A form an adapter asks the person to fill (an elicitation), unread by the core. */
export type Elicitation = AcpValue;

/** A question the platform can put to the person. */
export interface MappedQuestion {
	readonly prompt: string;
	readonly choices: readonly string[];
	readonly multiSelect: boolean;
	/** A form's other questions, each by its prompt: lines of the same post, never cards. */
	readonly otherPrompts?: readonly string[];
}

/** A log entry on its way out, before the package's own redaction. */
export type LogEntry = Readonly<Record<string, unknown>>;

/** The versions a package reports for its harness. */
export interface HarnessVersions {
	/** The harness version running. */
	readonly harness: string;
	readonly adapter?: string;
	/**
	 * The one harness version this release locks and runs. With it, the hello's
	 * `harnessSupport` is `{range: "=<locked>", supported: harness === locked}`;
	 * without it, the hello carries no `harnessSupport`.
	 */
	readonly lockedHarness?: string;
	/**
	 * The model id the instance runs, from the settings in force, when the package can
	 * name one: the hello's `instance.model` (#3432). Never a placeholder.
	 */
	readonly model?: string;
}

/**
 * One setting the package's manifest declares (#3254): its key, its type, its
 * default. The core reads a declaration generically (#3431): it names no setting.
 */
export interface SettingDeclaration {
	readonly key: string;
	/** `enum` and `pathList` are read; any other type takes only its default. */
	readonly type: string;
	/** An `enum`'s values. */
	readonly values?: readonly string[];
	/**
	 * An `enum` whose values come from the harness's live catalog (#3605): any string
	 * matching this pattern is a valid value here, and the package decides whether its
	 * harness offers it (`not_offered`); `values` is then only the fallback list.
	 */
	readonly valuePattern?: RegExp;
	/** A `pathList`'s bound, held to 8 whatever it says. */
	readonly maxItems?: number;
	readonly default: unknown;
	/** The manifest's group: a local policy caps every `advanced` setting (#3687). */
	readonly group?: string;
}

// ─── What the running instance holds ───────────────────────────────────────

export type SettingState = "in_force" | "waiting" | "refused" | "unknown_key";
export type SettingReason =
	| "invalid"
	| "not_offered"
	| "no_effect"
	| "entry_refused"
	| "companion_outdated";
export type EntryState = "in_force" | "refused";
export type EntryReason = "missing" | "not_a_folder" | "denied_root" | "nested" | "moved";

/** One entry of a path-list setting, by the saved list's index: never a path or a digest of one. */
export interface SettingEntryInForce {
	readonly index: number;
	readonly state: EntryState;
	readonly reason?: EntryReason;
}

/** One path-list entry `checkBeforePrompt` found changed: by key and saved index, never a path. */
export interface ChangedEntry {
	readonly key: string;
	readonly index: number;
	readonly reason: "missing" | "not_a_folder" | "moved";
}

/** `checkBeforePrompt`'s answer. */
export interface PromptCheck {
	readonly restart: boolean;
	readonly changed?: readonly ChangedEntry[];
}

/** One key of the settings in force. */
export interface SettingInForce {
	readonly state: SettingState;
	readonly reason?: SettingReason;
	/** A concrete value for a scalar key; absent while `waiting`. */
	readonly value?: string | number | boolean;
	readonly entries?: readonly SettingEntryInForce[];
}

/** What the running instance holds, per key. `keys: {}` for a package with no settings. */
export interface SettingsInForce {
	readonly revision: number;
	readonly openAnswers?: number;
	readonly lastRefused?: { readonly revision: number; readonly reason: "stale_revision" };
	readonly keys: Readonly<Record<string, SettingInForce>>;
}

// ─── The interface ──────────────────────────────────────────────────────────

/**
 * The one list every harness package implements. A member a later change needs is
 * added to every package in the same change; nothing else restates a signature.
 */
export interface HarnessPackage {
	// The instance — the home, the process, the mode and the folder.

	/** The harness kind: the manifest's `harness`, and the hello's. */
	readonly kind: string;
	/**
	 * Starts the agent process. `env` is what the core read from the plugin's own
	 * environment; the package builds the agent's complete environment from it plus
	 * its own additions, and nothing else reaches the agent. `settings` is the one
	 * source of a start, never `null`; a missing key reads as its default. The only
	 * member that writes the instance's configuration, run only while the adapter is
	 * stopped; it never reads a settings file. It answers the adapter's command, which
	 * the core spawns and speaks ACP to.
	 */
	start(instance: Instance, env: AgentEnvironment, settings: Settings): Promise<AgentCommand>;
	/** Removes every session the harness keeps and the instance's sign-in. Run only while the adapter is stopped. */
	clearInstance(instance: Instance): Promise<void>;
	/** Lays out the instance home the harness expects. */
	layoutHome(instance: Instance): Promise<void>;
	/** Turns off any memory the harness keeps of its own. */
	disableOwnMemory(instance: Instance): Promise<void>;
	/** The harness's and its adapter's versions. */
	versions(instance: Instance): Promise<HarnessVersions>;
	/**
	 * The running adapter's own name and version, from its `initialize` answer's
	 * `agentInfo` (empty when it sent none), at every start. Throwing `InstanceNotReady`
	 * refuses the start: the adapter is stopped and the instance reported not ready.
	 * Absent: any adapter is taken.
	 */
	adapterStarted?: (agent: { readonly name?: string; readonly version?: string }) => void;
	/**
	 * The package's own check of its home and machine, at every start and every
	 * not-ready re-check: the closed kinds it found. Throws `InstanceNotReady` only for
	 * what the next `start` cannot repair; it repairs nothing itself.
	 */
	detectDrift(instance: Instance): Promise<readonly string[]>;
	/** The package's ordered doctor lines. */
	doctorChecks(instance: Instance): readonly DoctorLine[];
	/** Whether the confinement works here; any answer but `ok` means no session opens. */
	sandboxCheck(instance: Instance): Promise<SandboxVerdict>;
	/** How many sessions the core may hold open at once: an integer from 1 to 64. */
	readonly maxOpenSessions: number;
	/**
	 * The options of every session open, and the tool seam Uffici's tools reach the session
	 * on, so they never ask. `toolSeam` is the core's to read, never sent to the adapter; it
	 * is required, so a package that forgets it fails to compile rather than every open
	 * ending as drift (#3454 review).
	 */
	sessionOptions(
		conversation: ConversationRef,
		machine: MachineFacts,
	): Readonly<Record<string, AcpValue>> & { readonly toolSeam: ToolSeam };
	/** Compares the mode the adapter LAST REPORTED with the one the package fixed; never sets one. */
	confirmMode(session: HarnessSession): Promise<{ readonly confirmed: boolean }>;
	/**
	 * 1 to 16 names of one path segment (at most 64 characters) the harness gives
	 * meaning to inside a working folder; a leading `/` marks a top-level-only name.
	 */
	readonly reservedFolderNames: readonly string[];
	/** Removes every reserved name from the folder, never following a link; a throw opens nothing. */
	prepareFolder(folder: string): Promise<{ readonly removed: number }>;
	/** The adapter's own notification methods the core drops unread. */
	readonly ignoredNotifications: readonly string[];

	// Settings.

	/** The manifest's own `settings` declaration (#3254): what a block is checked against. */
	readonly settingsDeclaration: readonly SettingDeclaration[];
	/** Checks a new block against the manifest's; writes no file, never touches the adapter. */
	applySettings(instance: Instance, settings: Settings): Promise<void>;
	/** What the running instance holds, per key; never `null`. */
	settingsInForce(instance: Instance): SettingsInForce;
	/**
	 * Before every prompt: whether what the configuration names changed since `start`, and
	 * which path-list entries changed — by key and saved index, never a path. A throw is drift.
	 */
	checkBeforePrompt(instance: Instance): Promise<PromptCheck>;
	/** After every open: brings the session's own options in line with the settings in force; never a mode. */
	alignSession(session: HarnessSession): Promise<void>;
	/**
	 * Before every prompt, after the open checks: whether this open session must be closed and
	 * opened again first, for a harness whose process holds something that ages (a sign-in
	 * held only in memory). The core closes it and opens the conversation's next session the
	 * way it opens any other: by its history, every open check run again. Absent: never.
	 */
	reopenBeforePrompt?: (session: HarnessSession) => boolean;
	/** The platform's tools the core must not present to this instance's sessions. */
	withheldPlatformTools(instance: Instance): readonly string[];
	/** How long one turn may run: a fixed number of the package, never a setting. */
	turnLimitMs(): number;

	// Sign-in and the model.

	/**
	 * Whether the instance can reach its model provider as itself; never a credential. The
	 * start checks pass the settings about to start, so a package whose sign-in method is a
	 * setting answers for THAT method (and may settle it first); every other caller passes
	 * none and reads what the last start wrote.
	 */
	signInState(instance: Instance, settings?: Settings): Promise<SignInState>;
	/** The model's context window, or a thrown "unavailable"; never an invented number. */
	contextWindowTokens(instance: Instance): Promise<number>;
	/**
	 * The models the adapter offers, folded from a session answer (#3605): ids and effort
	 * tokens only, in the adapter's order; `undefined` when the answer carries none. The
	 * core calls it with every open's answer and reports what it returns. Absent: the
	 * package reports no catalog.
	 */
	modelCatalog?: (answer: AcpValue) => readonly CatalogModel[] | undefined;

	// Turns.

	/** Once for every NEW session, after `confirmMode` and before its first prompt. */
	beforeFirstPrompt(session: HarnessSession): Promise<void>;
	/**
	 * Removes everything the harness keeps for that session, or throws stating it cannot.
	 * Called only while the adapter is stopped, with the instance it runs in. A package
	 * whose harness keeps sessions in a shared store removes the whole store and answers
	 * `"store"` (#3427): every session of the instance is then gone, and the core opens
	 * each conversation's next session fresh, from Uffici's transcript. `kept` names every
	 * session a conversation still holds at the call (never `sessionId`): a package whose
	 * sessions share a place with another session decides by it, never by what it finds on
	 * disk, so a session nobody holds never keeps a removal partial (#3980).
	 */
	removeSession(
		sessionId: string,
		instance: Instance,
		kept: ReadonlySet<string>,
	): Promise<"store" | undefined | void>;
	/**
	 * Called last by the core's turn end, after the cancel and the pending answers.
	 * Answering `"close"` asks the core to close the session once the turn's prompt has
	 * ended — for a harness that lets a command outlive the cancel; the next brief opens
	 * it again (#3388).
	 */
	stopTurn(session: HarnessSession): Promise<"close" | undefined | void>;
	/**
	 * One of the seven permission kinds, the action's text, and the allow-once option.
	 * `context` names the session's working folder, when the core knows it.
	 */
	classifyPermissionRequest(
		request: PermissionRequest,
		context?: PermissionContext,
	): ClassifiedPermission;
	/** End the turn, or decline this one request once and let the turn go on. */
	answerUnexpectedRequest(
		request: PermissionRequest,
		classified: ClassifiedPermission,
	): UnexpectedRequestAnswer;
	/** A failure kind, or `null` only when the text is the model's own answer: fails closed. */
	classifyFailure(turn: TurnOutcome): FailureKind | null;
	/**
	 * Whether a `session_info_update` says the harness retries the stream and resends the
	 * message in progress under its `messageId`: the resent chunks then replace the earlier
	 * ones, so each is posted once (#3388). Absent: no update does.
	 *
	 * Precondition: the harness names every message (`messageId` on each chunk). A resent
	 * chunk with no `messageId` cannot be matched to the message it replaces, so it is
	 * appended and the text is posted twice; a package returns `true` only for a harness
	 * that names its messages.
	 */
	restartsMessage?: (update: AcpValue) => boolean;
	/** The ONE classifier of a harness's own tool call; `null` for anything else. */
	activityKind(
		update: ToolCallUpdate,
	): { readonly kind: ActivityKind; readonly outcome: ActivityOutcome | null } | null;
	/** At most 300 characters telling the model what this instance cannot do; computed at each start. */
	readonly limitsHint: string;
	/** What a prompt's first block must never start with. */
	readonly reservedPromptPrefixes: readonly string[];

	// Owned elsewhere.

	/** A question the platform can ask, or nothing. */
	mapQuestion(elicitation: Elicitation): MappedQuestion | undefined;
	/** Redacts paths and key shapes only the harness knows. */
	logLineFilter?: (entry: LogEntry) => LogEntry | null;
}

/**
 * Every member of {@link HarnessPackage}, by name. A type test holds this list and
 * the interface equal both ways, so a member added to one is added to the other.
 */
export const PACKAGE_MEMBERS = [
	"kind",
	"start",
	"clearInstance",
	"layoutHome",
	"disableOwnMemory",
	"versions",
	"adapterStarted",
	"detectDrift",
	"doctorChecks",
	"sandboxCheck",
	"maxOpenSessions",
	"sessionOptions",
	"confirmMode",
	"reservedFolderNames",
	"prepareFolder",
	"ignoredNotifications",
	"settingsDeclaration",
	"applySettings",
	"settingsInForce",
	"checkBeforePrompt",
	"alignSession",
	"reopenBeforePrompt",
	"withheldPlatformTools",
	"turnLimitMs",
	"signInState",
	"contextWindowTokens",
	"modelCatalog",
	"beforeFirstPrompt",
	"removeSession",
	"stopTurn",
	"classifyPermissionRequest",
	"answerUnexpectedRequest",
	"classifyFailure",
	"restartsMessage",
	"activityKind",
	"limitsHint",
	"reservedPromptPrefixes",
	"mapQuestion",
	"logLineFilter",
] as const satisfies readonly (keyof HarnessPackage)[];

/** The error every member not yet implemented throws. */
export class NotImplemented extends Error {
	constructor(member: string) {
		super(`not implemented: ${member}`);
		this.name = "NotImplemented";
	}
}

/** The bounds the core holds a package's declared values to. */
export const MAX_OPEN_SESSIONS_RANGE = { min: 1, max: 64 } as const;
export const RESERVED_FOLDER_NAMES_RANGE = { min: 1, max: 16, maxChars: 64 } as const;
export const LIMITS_HINT_MAX_CHARS = 300;

/** Every way `value` breaks the `maxOpenSessions` bound; empty when it holds. */
export function maxOpenSessionsProblems(value: number): string[] {
	const { min, max } = MAX_OPEN_SESSIONS_RANGE;
	return Number.isInteger(value) && value >= min && value <= max
		? []
		: [`maxOpenSessions must be an integer from ${min} to ${max}, not ${value}`];
}

/** Every way `names` breaks the `reservedFolderNames` bounds; empty when they hold. */
export function reservedFolderNamesProblems(names: readonly string[]): string[] {
	const { min, max, maxChars } = RESERVED_FOLDER_NAMES_RANGE;
	const problems: string[] = [];
	if (names.length < min || names.length > max) {
		problems.push(`reservedFolderNames holds ${names.length} names, not ${min} to ${max}`);
	}
	for (const name of names) {
		const segment = name.startsWith("/") ? name.slice(1) : name;
		if (
			segment === "" ||
			segment === "." ||
			segment === ".." ||
			segment.includes("/") ||
			segment.length > maxChars
		) {
			problems.push(
				`reservedFolderNames: ${JSON.stringify(name)} is not one path segment of at most ${maxChars} characters`,
			);
		}
	}
	return problems;
}

/** Every way `hint` breaks the `limitsHint` bound; empty when it holds. */
export function limitsHintProblems(hint: string): string[] {
	return hint.length <= LIMITS_HINT_MAX_CHARS
		? []
		: [`limitsHint is ${hint.length} characters, over ${LIMITS_HINT_MAX_CHARS}`];
}
