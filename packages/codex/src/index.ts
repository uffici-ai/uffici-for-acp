/**
 * The Codex harness package: what the core needs to know about Codex, and nothing
 * the core does itself.
 *
 * A member not written yet throws until the change that implements it lands; a type
 * test holds this object to the interface's exact member list, so a member cannot be
 * dropped or invented here.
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
import { SignInTracker, setSessionTitle } from "@uffici-for-acp/core/kit";
import { createActivityReader } from "./activity.ts";
import {
	type CodexSettings,
	codexSettings,
	DEFAULT_SETTINGS,
	InvalidSettings,
	withheldFor,
} from "./config.ts";
import { codexDoctorLines } from "./doctor.ts";
import { classifyFailure, restartsMessage } from "./failures.ts";
import { prepareFolder, RESERVED_FOLDER_NAMES } from "./folder.ts";
import { buildLimitsHint } from "./hint.ts";
import {
	detectDrift,
	disableOwnMemory,
	type HomeOptions,
	homePaths,
	instancePlace,
	layoutHome,
	recordRunningDrift,
	start,
} from "./home.ts";
import { codexLogRules } from "./log-rules.ts";
import { modeConfirmed } from "./mode.ts";
import { type CatalogModel, contextWindowFor, foldModelCatalog, modelChoice } from "./model.ts";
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
import { recordSessionMode } from "./session-mode.ts";
import { sessionOptions } from "./session-options.ts";
import { removeSessionStore } from "./session-store.ts";
import {
	type Alignment,
	alignSessionOptions,
	checkExtraFolders,
	codexSettingsInForce,
	FOLDER_KEYS,
	type FolderVerdicts,
	recheckFolders,
	SETTINGS_DECLARATION,
	userHomeOf,
	withAcceptedFolders,
} from "./settings.ts";
import { clearInstance, type SignOutRunner, signInState } from "./sign-out.ts";

/** The harness kind: the manifest's `harness` and the hello's. */
export const CODEX_KIND = "codex";

/** The doctor's sandbox check's bound: inside the companion's 30 s for the whole step. */
export const DOCTOR_SANDBOX_TIMEOUT_MS = 20_000;

/** The package's own doctor lines' ids and order (#3421), against a stand-in sandbox. */
export const CODEX_DOCTOR_LINES: readonly DoctorLine[] = codexDoctorLines({
	pluginDir: "",
	sandbox: async () => "ok",
});

/** #3388 requirement 16: one turn's fixed limit, never a setting. */
export const TURN_LIMIT_MS = 300_000;

/** #3387 requirement 12: the adapter's account notifications, dropped unread. */
export const IGNORED_NOTIFICATIONS = ["_auth/status_update", "auth/status_update"] as const;

/** #3388 requirement 11: a first block starting with it is run by the adapter. */
export const RESERVED_PROMPT_PREFIXES = ["/"] as const;

/** Requirement 17: one adapter and one Codex process serve every conversation. */
export const MAX_OPEN_SESSIONS = 32;

/** The package for a plugin directory and an environment: the bundle's own, or a test's. */
export function createCodexPackage(
	options: HomeOptions & { readonly signOut?: SignOutRunner; readonly now?: () => number },
) {
	/** The sign-in as the adapter answered it (#3387 requirement 10). */
	const signIn = new SignInTracker(options.now);
	/** The log rules for the codex home they were built for (#3421). */
	let logRules: { home: string; rule: (entry: LogEntry) => LogEntry | null } | undefined;
	/** The settings the last start was passed: what is in force. */
	let inForce: CodexSettings = DEFAULT_SETTINGS;
	/** The instance the last start served, for drift raised while running. */
	let served: Instance | undefined;
	/** The extra folders' verdicts at the last start, by saved index. */
	let folders: FolderVerdicts = { read: [], write: [] };
	/** Entries found moved before a prompt: refused until the next apply (requirement 12). */
	const moved = new Set<string>();
	/** What the last session open found of the model and effort (requirement 13). */
	let alignment: Alignment | undefined;
	/** The running adapter's version, from its last `initialize` (#3261 requirement 18). */
	let runningAdapter: string | undefined;
	/** The adapter's live model catalog, from its last session answer (#3605). */
	let catalog: CatalogModel[] | undefined;
	const runSandboxCheck = (instance: Instance, timeoutMs?: number) => {
		const paths = homePaths(instance);
		return sandboxCheck({
			program: programPath(options.pluginDir, options.system, options.arch),
			instanceHome: instance.home,
			codexHome: paths.codexHome,
			osHome: paths.osHome,
			dataDir: instance.dataDir,
			path: options.env?.PATH,
			...(timeoutMs === undefined ? {} : { timeoutMs }),
		});
	};
	const checkFolders = (instance: Instance, settings: CodexSettings): FolderVerdicts =>
		checkExtraFolders(settings, {
			place: instancePlace(instance, options),
			userHome: userHomeOf(options.userHome),
			machineDenyRoots: instance.machine.denyRoots ?? [],
			moved,
		});

	return {
		kind: CODEX_KIND,
		start: async (
			instance: Instance,
			env: Readonly<Record<string, string>>,
			settings: Settings,
		) => {
			let codex: CodexSettings | undefined;
			try {
				codex = codexSettings(settings);
			} catch (thrown) {
				if (!(thrown instanceof InvalidSettings)) throw thrown;
				codex = undefined;
			}
			// An invalid block is refused by the start itself, as drift.
			const verdicts = codex === undefined ? folders : checkFolders(instance, codex);
			const command = await start(
				instance,
				env,
				codex === undefined
					? settings
					: (withAcceptedFolders(codex, verdicts) as unknown as Settings),
				options,
			);
			inForce = codex ?? DEFAULT_SETTINGS;
			folders = verdicts;
			alignment = undefined;
			served = instance;
			return command;
		},
		// #3427 requirement 14: Codex's own sign-out, then the session store and the sign-in
		// files by name; the core calls it only while the adapter is stopped.
		clearInstance: async (instance: Instance) => {
			let program = "";
			try {
				program = programPath(options.pluginDir, options.system, options.arch);
			} catch {
				// No program for this machine: the files are still removed by name.
			}
			await clearInstance(instance, program, options.signOut);
		},
		layoutHome: async (instance: Instance) => layoutHome(instance, options),
		disableOwnMemory: async (instance: Instance) => {
			disableOwnMemory(instance);
		},
		versions: async (_instance: Instance) => {
			const locked = lockedVersions(options.pluginDir);
			return {
				harness: installedVersion(options.pluginDir, PROGRAM_PACKAGE) ?? locked.program,
				adapter: runningAdapter ?? locked.adapter,
				lockedHarness: locked.program,
				model:
					typeof alignment?.model.value === "string"
						? alignment.model.value
						: modelChoice(inForce, catalog).id,
			};
		},
		adapterStarted: (agent: { readonly name?: string; readonly version?: string }) => {
			runningAdapter = agent.version;
			let locked: string;
			try {
				locked = lockedVersions(options.pluginDir).adapter;
			} catch {
				// No readable install manifest: the start stops with its closed reason, never
				// an unreported failure (the start check meets the same manifest first).
				throw new InstanceNotReady("drift", PROGRAM_CHANGED_SENTENCE, "program_changed");
			}
			if (agent.version !== locked) {
				throw new InstanceNotReady("drift", PROGRAM_CHANGED_SENTENCE, "adapter_version");
			}
		},
		detectDrift: async (instance: Instance) => detectDrift(instance, options),
		// #3421 requirement 8, #3387 requirement 14: printed by `doctor.js` after the core's.
		doctorChecks: () =>
			codexDoctorLines({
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
			// Called only once a session opened: the adapter accepted the sign-in.
			signIn.opened(served?.dataDir);
			const confirmed = modeConfirmed(session.modeState);
			if (!confirmed && served !== undefined) recordRunningDrift(served.dataDir, "mode");
			// #3387 requirement 14: the doctor's `session_mode` line reads the last answer.
			if (served !== undefined) recordSessionMode(served.dataDir, confirmed);
			return { confirmed };
		},
		reservedFolderNames: RESERVED_FOLDER_NAMES,
		// What it removed is counted per turn by the core, never recorded as drift (#3636).
		prepareFolder: (folder: string) => prepareFolder(folder),
		// The adapter's two account notifications, dropped unread (#3387 requirement 12).
		ignoredNotifications: IGNORED_NOTIFICATIONS,
		// The manifest's own declaration: what the core checks a block against (#3431).
		settingsDeclaration: SETTINGS_DECLARATION,
		// Requirement 10: the block's check; it writes no file and touches no adapter.
		applySettings: async (instance: Instance, settings: Settings) => {
			const codex = codexSettings(settings);
			moved.clear();
			checkFolders(instance, codex);
		},
		// Requirement 14: what the running instance holds, per key; never a path.
		settingsInForce: (_instance: Instance) =>
			codexSettingsInForce(inForce, folders, alignment, modelChoice(inForce, catalog)),
		// Requirement 12: an accepted folder that moved, vanished or stopped being a folder
		// asks for the restart, after which it is refused.
		checkBeforePrompt: async (_instance: Instance) => {
			const found = recheckFolders(folders);
			for (const key of found.moved) moved.add(key);
			return {
				restart: found.changed.length > 0,
				changed: found.changed.map((entry) => ({
					key: FOLDER_KEYS[entry.list],
					index: entry.index,
					reason: entry.reason,
				})),
			};
		},
		// Requirement 13: the session's model, then its effort, after every open.
		alignSession: async (session: HarnessSession) => {
			alignment = await alignSessionOptions(
				session,
				inForce,
				modelChoice(inForce, catalog).id,
				catalog,
			);
		},
		// The adapter's sign-in does not age inside an open session.
		reopenBeforePrompt: (_session: HarnessSession) => false,
		withheldPlatformTools: (_instance: Instance) => withheldFor(inForce),
		turnLimitMs: () => TURN_LIMIT_MS,
		// #3387 requirement 10: what the adapter answered (the tracker), after the instance
		// the package signed out itself (#3427) — never a sign-in file's content.
		signInState: async (instance: Instance) => {
			const marked = signInState(instance);
			return marked === "not_signed_in" ? marked : signIn.state(instance.dataDir);
		},
		contextWindowTokens: async (_instance: Instance) => contextWindowFor(inForce, catalog),
		// #3605: the adapter's own catalog, from its session answer — kept for the checks above
		// and handed to the core, which reports it. Never Codex's own files, never a provider.
		modelCatalog: (answer: unknown) => {
			const folded = foldModelCatalog(answer);
			if (folded !== undefined) catalog = folded;
			return folded;
		},
		beforeFirstPrompt: async (session: HarnessSession) => setSessionTitle(session),
		// #3388 requirement 6 (W21): the WHOLE session store, every conversation's; the core
		// calls it only while the adapter is stopped, and every other conversation reopens
		// from Uffici's transcript.
		removeSession: async (_sessionId: string, instance: Instance) => {
			removeSessionStore(homePaths(instance).codexHome);
			return "store" as const;
		},
		// #3388 requirement 5: a detached command outlives a cancelled turn (#3290's
		// `allowedBackground.detached.afterCancel`), and the adapter offers `write_stdin`, so
		// the session is closed once the cancelled prompt ends; the next brief opens it again.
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
			return kind;
		},
		restartsMessage: (update: unknown) => restartsMessage(update),
		activityKind: createActivityReader(),
		get limitsHint(): string {
			return buildLimitsHint(inForce);
		},
		reservedPromptPrefixes: RESERVED_PROMPT_PREFIXES,
		mapQuestion: (elicitation: Elicitation) => mapQuestion(elicitation),
		// #3421 requirement 2: the codex home's paths and email shapes, for the instance the
		// last start served (the email rule alone before any start); built once per home.
		logLineFilter: (entry: LogEntry) => {
			const home = served === undefined ? "" : homePaths(served).codexHome;
			if (logRules === undefined || logRules.home !== home) {
				logRules = { home, rule: codexLogRules(home) };
			}
			return logRules.rule(entry);
		},
	} satisfies HarnessPackage;
}

/** The bundle's package: the plugin directory it runs from, the environment it was given. */
export const codexPackage = createCodexPackage({
	pluginDir: pluginDirectory(),
	env: process.env,
});
