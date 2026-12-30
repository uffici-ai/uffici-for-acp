/**
 * The Grok Build harness package: the program xAI ships, speaking ACP itself behind a
 * small multiplexer (one program process and one program home per conversation),
 * confined by its own sandbox profile, signed in with an API key the launch shell reads
 * from a file no Uffici process opens and the sandbox denies to every command.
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
import { credentialStoreLogRules, SignInTracker } from "@uffici-for-acp/core/kit";

import { createActivityReader } from "./activity.ts";
import {
	CONTEXT_WINDOW_TOKENS,
	DEFAULT_SETTINGS,
	type GrokSettings,
	grokSettings,
	withheldFor,
} from "./config.ts";
import { grokDoctorLines } from "./doctor.ts";
import { classifyFailure } from "./failures.ts";
import { prepareFolder, RESERVED_FOLDER_NAMES } from "./folder.ts";
import { buildLimitsHint } from "./hint.ts";
import {
	clearInstance,
	detectDrift,
	type HomeOptions,
	hasSignIn,
	layoutHome,
	recordRunningDrift,
	removeConversationHome,
	settleSignIn,
	start,
} from "./home.ts";
import { modeConfirmed } from "./mode.ts";
import { PLAN_REOPEN_AFTER_MS, planRefused } from "./plan-session.ts";
import {
	PROGRAM_CHANGED_SENTENCE,
	pinnedVersion,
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
	grokSettingsInForce,
	SETTINGS_DECLARATION,
} from "./settings.ts";

export const GROK_KIND = "grok-build";

export const DOCTOR_SANDBOX_TIMEOUT_MS = 30_000;

export const TURN_LIMIT_MS = 300_000;

/** The program's own commands start with `/`: a prompt never may. */
export const RESERVED_PROMPT_PREFIXES = ["/"] as const;

/**
 * One program process per open session, about 110 to 140 MB each: four keeps a 4 GB
 * machine well inside its memory.
 */
export const MAX_OPEN_SESSIONS = 4;

/** The program's own name in `initialize`: what `adapterStarted` checks the version of. */
export const PROGRAM_AGENT_NAME = "grok";

export const GROK_DOCTOR_LINES: readonly DoctorLine[] = grokDoctorLines({
	pluginDir: "",
	sandbox: async () => "ok",
});

export function createGrokPackage(options: HomeOptions & { readonly now?: () => number }) {
	const signIn = new SignInTracker(options.now);
	const now = options.now ?? Date.now;
	/** When each open session's process opened, by session id. */
	const opened = new Map<string, number>();
	/** When a turn under the plan last failed its sign-in: sessions opened before it reopen. */
	let reopenFrom: number | undefined;
	let inForce: GrokSettings = DEFAULT_SETTINGS;
	let served: Instance | undefined;
	let alignment: Alignment | undefined;
	let runningProgram: string | undefined;
	let logRules: { home: string; rule: (entry: LogEntry) => LogEntry | null } | undefined;
	const runSandboxCheck = (instance: Instance, timeoutMs?: number) =>
		sandboxCheck({
			program: programPath(options.pluginDir),
			instanceHome: instance.home,
			path: options.env?.PATH,
			...(timeoutMs === undefined ? {} : { timeoutMs }),
		});

	return {
		kind: GROK_KIND,
		start: async (
			instance: Instance,
			env: Readonly<Record<string, string>>,
			settings: Settings,
		) => {
			const command = await start(instance, env, settings, options);
			inForce = grokSettings(settings);
			alignment = undefined;
			opened.clear();
			reopenFrom = undefined;
			served = instance;
			return command;
		},
		// Called only while the program is stopped: every program home and the key, by name.
		// A plan's session is revoked at the issuer first, a failure recorded for the doctor.
		clearInstance: async (instance: Instance) => clearInstance(instance, options),
		layoutHome: async (instance: Instance) => layoutHome(instance, options),
		// The program's memory and its instruction files are off in the agent profile and the config.
		disableOwnMemory: async (_instance: Instance) => {},
		versions: async (_instance: Instance) => {
			const pinned = pinnedVersion(options.pluginDir);
			return {
				harness: runningProgram ?? pinned,
				adapter: runningProgram ?? pinned,
				lockedHarness: pinned,
				model: typeof alignment?.model.value === "string" ? alignment.model.value : inForce.model,
			};
		},
		adapterStarted: (agent: { readonly name?: string; readonly version?: string }) => {
			runningProgram = agent.version;
			let pinned: string;
			try {
				pinned = pinnedVersion(options.pluginDir);
			} catch {
				throw new InstanceNotReady("drift", PROGRAM_CHANGED_SENTENCE, "program_changed");
			}
			if (agent.version !== pinned) {
				throw new InstanceNotReady("drift", PROGRAM_CHANGED_SENTENCE, "adapter_version");
			}
		},
		detectDrift: async (instance: Instance) => detectDrift(instance, options),
		doctorChecks: () =>
			grokDoctorLines({
				pluginDir: options.pluginDir,
				sandbox: (instance) => runSandboxCheck(instance, DOCTOR_SANDBOX_TIMEOUT_MS),
				...(options.policyRoot === undefined ? {} : { policyRoot: options.policyRoot }),
				system: options.system,
				arch: options.arch,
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
		// The multiplexer drops the program's own `_x.ai/*` notifications before the core sees them.
		ignoredNotifications: [],
		settingsDeclaration: SETTINGS_DECLARATION,
		// The block's check; it writes no file and touches no program.
		applySettings: async (_instance: Instance, settings: Settings) => {
			grokSettings(settings);
		},
		settingsInForce: (_instance: Instance) => grokSettingsInForce(inForce, alignment),
		checkBeforePrompt: async (_instance: Instance) => ({ restart: false, changed: [] }),
		alignSession: async (session: HarnessSession) => {
			// Every open is a new program process holding a token planted just before it.
			opened.set(session.sessionId, now());
			alignment = await alignSessionOptions(session, inForce);
		},
		// 🔴 A plan's access token lives in the process's memory alone: a session open past
		// `PLAN_REOPEN_AFTER_MS` is closed and opened again, in a new process with a fresh token.
		reopenBeforePrompt: (session: HarnessSession) => {
			if (inForce.signIn !== "grokPlan") return false;
			const at = opened.get(session.sessionId);
			if (at === undefined) return false;
			// A turn the plan's token failed reopens every session opened before it (#3972
			// review): a renewal that could not reach the issuer planted a short-lived token.
			if (reopenFrom !== undefined && at <= reopenFrom) return true;
			return now() - at >= PLAN_REOPEN_AFTER_MS;
		},
		withheldPlatformTools: (_instance: Instance) => withheldFor(inForce),
		turnLimitMs: () => TURN_LIMIT_MS,
		// No key file or plan session, or one the issuer refused, is not signed in; else what
		// the last turn answered.
		// 🔴 With the settings about to start, the method is settled first (written, and a plan
		// left behind ended at the issuer), so a fresh plan instance and a refused plan moved
		// back to a key are each judged by the method they start with.
		signInState: async (instance: Instance, settings?: Settings) => {
			if (settings !== undefined) await settleSignIn(instance, settings, options);
			return hasSignIn(instance) && !planRefused(instance.home)
				? signIn.state(instance.dataDir)
				: ("not_signed_in" as const);
		},
		contextWindowTokens: async (_instance: Instance) =>
			Math.floor(0.95 * CONTEXT_WINDOW_TOKENS[inForce.model]),
		// The program offers no title method: it titles a session with one request to the same
		// model the turn uses, which the mock answers and a real run pays for as a short call.
		beforeFirstPrompt: async (_session: HarnessSession) => {},
		// Each conversation has its own program home: that one goes, or only the session's
		// own directory while the conversation keeps a newer session there (#3980).
		removeSession: async (sessionId: string, instance: Instance, kept: ReadonlySet<string>) => {
			removeConversationHome(instance, sessionId, kept);
			return undefined;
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
			if (kind === "not_signed_in" || kind === "sign_in_expired") {
				signIn.refused(served?.dataDir);
				if (inForce.signIn === "grokPlan") reopenFrom = now();
			} else if (kind === null) signIn.opened(served?.dataDir);
			return kind;
		},
		activityKind: createActivityReader(),
		get limitsHint(): string {
			return buildLimitsHint(inForce);
		},
		reservedPromptPrefixes: RESERVED_PROMPT_PREFIXES,
		mapQuestion: (elicitation: Elicitation) => mapQuestion(elicitation),
		// The instance home (the key file and every program home) by path, and email shapes.
		logLineFilter: (entry: LogEntry) => {
			const home = served === undefined ? "" : served.home;
			if (logRules === undefined || logRules.home !== home) {
				logRules = { home, rule: credentialStoreLogRules(home, SHIP_KIND_STDERR) };
			}
			return logRules.rule(entry);
		},
	} satisfies HarnessPackage;
}

/**
 * Whether the program's stderr ships at all: `true` while the first conversation's run
 * finds no prompt or command output in it; `false` stops every `harness` line.
 */
export const SHIP_KIND_STDERR: boolean = true;

/** The bundle's package: the plugin directory it runs from, the environment it was given. */
export const grokPackage = createGrokPackage({
	pluginDir: pluginDirectory(),
	env: process.env,
});
