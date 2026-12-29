/**
 * The Claude harness package: the program Anthropic ships for agents, behind the ACP
 * adapter, confined by its own sandbox and settings file, signed in with an API key the
 * program reads from a file no Uffici process opens.
 */

import {
	type ConversationRef,
	type DoctorLine,
	type Elicitation,
	type HarnessPackage,
	type HarnessSession,
	type Instance,
	InstanceNotReady,
	type LogEntry,
	type MachineFacts,
	type PermissionContext,
	type PermissionRequest,
	type Settings,
	type TurnOutcome,
} from "@uffici-for-acp/core";
import { credentialStoreLogRules, SignInTracker, setSessionTitle } from "@uffici-for-acp/core/kit";
import { createActivityReader } from "./activity.ts";
import {
	type ClaudeSettings,
	claudeSettings,
	DEFAULT_SETTINGS,
	withheldFor,
	withMachineOptions,
} from "./config.ts";
import { claudeDoctorLines } from "./doctor.ts";
import { classifyFailure } from "./failures.ts";
import { prepareFolder, RESERVED_FOLDER_NAMES } from "./folder.ts";
import { buildLimitsHint } from "./hint.ts";
import {
	clearProgramState,
	detectDrift,
	type HomeOptions,
	hasKeyFile,
	hasPlanLogin,
	homePaths,
	instanceSystem,
	layoutHome,
	recordRunningDrift,
	signOutAndClear,
	start,
} from "./home.ts";
import { modeConfirmed } from "./mode.ts";
import {
	installedVersion,
	lockedVersions,
	PROGRAM_CHANGED_SENTENCE,
	PROGRAM_PACKAGE,
	pluginDirectory,
	programPath,
} from "./program.ts";
import { mapQuestion } from "./questions.ts";
import { answerUnexpectedRequest, classifyPermissionRequest } from "./requests.ts";
import { sandboxCheck } from "./sandbox-check.ts";
import { sessionOptions } from "./session-options.ts";
import {
	type Alignment,
	alignSessionOptions,
	CONTEXT_WINDOW_TOKENS,
	claudeSettingsInForce,
	SETTINGS_DECLARATION,
} from "./settings.ts";

export const CLAUDE_KIND = "claude-code";

export const DOCTOR_SANDBOX_TIMEOUT_MS = 20_000;

export const TURN_LIMIT_MS = 300_000;

/** The adapter's two account notifications, dropped unread. */
export const IGNORED_NOTIFICATIONS = ["_auth/status_update", "auth/status_update"] as const;

/** The program's own commands start with `/`: a prompt never may. */
export const RESERVED_PROMPT_PREFIXES = ["/"] as const;

/** One program process per open session: the record caps it at 8. */
export const MAX_OPEN_SESSIONS = 8;

export const CLAUDE_DOCTOR_LINES: readonly DoctorLine[] = claudeDoctorLines({
	pluginDir: "",
	sandbox: async () => "ok",
});

export function createClaudePackage(options: HomeOptions & { readonly now?: () => number }) {
	const signIn = new SignInTracker(options.now);
	// The machine's plugin options apply from the first answer: the core asks the sign-in
	// state BEFORE it starts the program, so a plan machine must read as one from the start.
	let inForce: ClaudeSettings = withMachineOptions(DEFAULT_SETTINGS, options.env);
	let served: Instance | undefined;
	let alignment: Alignment | undefined;
	let runningAdapter: string | undefined;
	let logRules: { home: string; rule: (entry: LogEntry) => LogEntry | null } | undefined;
	const runSandboxCheck = (instance: Instance, timeoutMs?: number) =>
		sandboxCheck({
			program: programPath(options.pluginDir, options.system, options.arch),
			instanceHome: instance.home,
			system: instanceSystem(options.system),
			path: options.env?.PATH,
			...(timeoutMs === undefined ? {} : { timeoutMs }),
		});

	return {
		kind: CLAUDE_KIND,
		start: async (
			instance: Instance,
			env: Readonly<Record<string, string>>,
			settings: Settings,
		) => {
			const command = await start(instance, env, settings, options);
			inForce = withMachineOptions(claudeSettings(settings), options.env);
			alignment = undefined;
			served = instance;
			return command;
		},
		// Called only while the adapter is stopped: the program's state and the key, by name.
		clearInstance: async (instance: Instance) => signOutAndClear(instance, options),
		layoutHome: async (instance: Instance) => layoutHome(instance, options),
		// The settings file switches the program's memory off, and every start removes its files.
		disableOwnMemory: async (_instance: Instance) => {},
		versions: async (_instance: Instance) => {
			const locked = lockedVersions(options.pluginDir);
			return {
				harness: installedVersion(options.pluginDir, PROGRAM_PACKAGE) ?? locked.program,
				adapter: runningAdapter ?? locked.adapter,
				lockedHarness: locked.program,
				model: typeof alignment?.model.value === "string" ? alignment.model.value : inForce.model,
			};
		},
		adapterStarted: (agent: { readonly name?: string; readonly version?: string }) => {
			runningAdapter = agent.version;
			let locked: string;
			try {
				locked = lockedVersions(options.pluginDir).adapter;
			} catch {
				throw new InstanceNotReady("drift", PROGRAM_CHANGED_SENTENCE, "program_changed");
			}
			if (agent.version !== locked) {
				throw new InstanceNotReady("drift", PROGRAM_CHANGED_SENTENCE, "adapter_version");
			}
		},
		detectDrift: async (instance: Instance) => detectDrift(instance, options),
		doctorChecks: () =>
			claudeDoctorLines({
				pluginDir: options.pluginDir,
				sandbox: (instance) => runSandboxCheck(instance, DOCTOR_SANDBOX_TIMEOUT_MS),
				...(options.policyRoot === undefined ? {} : { policyRoot: options.policyRoot }),
				...(options.system === undefined ? {} : { system: options.system }),
			}),
		sandboxCheck: async (instance: Instance) => runSandboxCheck(instance),
		maxOpenSessions: MAX_OPEN_SESSIONS,
		sessionOptions: (conversation: ConversationRef, machine: MachineFacts) =>
			sessionOptions(conversation, machine),
		confirmMode: async (session: HarnessSession) => {
			const confirmed = modeConfirmed(session.modeState);
			if (!confirmed && served !== undefined) recordRunningDrift(served.dataDir, "mode");
			return { confirmed };
		},
		reservedFolderNames: RESERVED_FOLDER_NAMES,
		prepareFolder: (folder: string) => prepareFolder(folder),
		ignoredNotifications: IGNORED_NOTIFICATIONS,
		settingsDeclaration: SETTINGS_DECLARATION,
		// The block's check; it writes no file and touches no adapter.
		applySettings: async (_instance: Instance, settings: Settings) => {
			claudeSettings(settings);
		},
		settingsInForce: (_instance: Instance) => claudeSettingsInForce(inForce, alignment),
		checkBeforePrompt: async (_instance: Instance) => ({ restart: false, changed: [] }),
		alignSession: async (session: HarnessSession) => {
			alignment = await alignSessionOptions(session, inForce);
		},
		withheldPlatformTools: (_instance: Instance) => withheldFor(inForce),
		turnLimitMs: () => TURN_LIMIT_MS,
		// No key file is not signed in; else what the last turn answered.
		signInState: async (instance: Instance) =>
			(inForce.signIn === "claudePlan" ? hasPlanLogin(instance) : hasKeyFile(instance))
				? signIn.state(instance.dataDir)
				: ("not_signed_in" as const),
		contextWindowTokens: async (_instance: Instance) => Math.floor(0.95 * CONTEXT_WINDOW_TOKENS),
		beforeFirstPrompt: async (session: HarnessSession) => setSessionTitle(session),
		// 🔴 One conversation's session cannot be told apart from the others on disk, so the
		// program's whole session store goes (#3427): every conversation then reopens from
		// Uffici's transcript. The settings file, the key and a plan's login stay.
		removeSession: async (_sessionId: string, instance: Instance) => {
			clearProgramState(instance, inForce.signIn === "claudePlan");
			return "store" as const;
		},
		stopTurn: async (_session: HarnessSession) => "close" as const,
		classifyPermissionRequest: (request: PermissionRequest, context?: PermissionContext) =>
			classifyPermissionRequest(request, context),
		answerUnexpectedRequest: (request: PermissionRequest) => {
			if (served !== undefined) recordRunningDrift(served.dataDir, "permission_request");
			return answerUnexpectedRequest(request);
		},
		classifyFailure: (turn: TurnOutcome) => {
			const kind = classifyFailure(turn);
			if (kind === "not_signed_in" || kind === "sign_in_expired") signIn.refused(served?.dataDir);
			else if (kind === null) signIn.opened(served?.dataDir);
			return kind;
		},
		activityKind: createActivityReader(),
		get limitsHint(): string {
			return buildLimitsHint(inForce);
		},
		reservedPromptPrefixes: RESERVED_PROMPT_PREFIXES,
		mapQuestion: (elicitation: Elicitation) => mapQuestion(elicitation),
		// #3421 requirement 2: the program's home (its key file and the plan's login) by path,
		// and email shapes, for the instance the last start served; built once per home.
		logLineFilter: (entry: LogEntry) => {
			const home = served === undefined ? "" : homePaths(served).claudeHome;
			if (logRules === undefined || logRules.home !== home) {
				logRules = { home, rule: credentialStoreLogRules(home, SHIP_KIND_STDERR) };
			}
			return logRules.rule(entry);
		},
	} satisfies HarnessPackage;
}

/**
 * Whether the adapter's stderr ships at all (#3421 requirement 5): `true` while the
 * first conversation's run finds no prompt or command output in it; `false` stops every
 * `harness` line.
 */
export const SHIP_KIND_STDERR: boolean = true;

/** The bundle's package: the plugin directory it runs from, the environment it was given. */
export const claudePackage = createClaudePackage({
	pluginDir: pluginDirectory(),
	env: process.env,
});
