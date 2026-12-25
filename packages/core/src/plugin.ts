/**
 * The plugin's program: the wire client, the ACP client, the turn runner and the
 * tool server, assembled once and run until the companion closes the connection.
 *
 * The wire client says hello and keeps connecting; on the companion's FIRST hello the
 * ACP client boots (the owed removals, the harness's start checks, the adapter, and
 * `ready` only when they pass). Every brief then becomes one prompt on the
 * conversation's session and one post through the turn runner; Uffici's tools reach
 * each session through the transport the package's seam names.
 *
 * The companion's hello is read for the machine facts a package needs: the
 * workspace its conversation folders sit in. The agent's environment is the plugin's
 * own, which the companion built from nothing (the path, the manifest's pass-through
 * names, the plugin's home), less the companion's `UFFICI_*` variables — the wire's
 * socket and token file among them, which no agent ever sees.
 *
 * This module names no harness and no vendor.
 */

import { writeSync } from "node:fs";
import { AcpClient } from "./acp/client.ts";
import { TurnRunner } from "./acp/turns.ts";
import { PermissionGate } from "./approvals/gate.ts";
import { CatalogRefresh } from "./catalog-refresh.ts";
import { instanceFrom } from "./entry.ts";
import { registerFileTools } from "./files/tools.ts";
import type {
	AgentEnvironment,
	CatalogModel,
	HarnessPackage,
	Instance,
	LogEntry,
	MachineFacts,
	SettingsInForce,
	SignInState,
} from "./harness-package.ts";
import { openLocalLog } from "./log/local-file.ts";
import { registerMemoryTools } from "./memory/tools.ts";
import { registerQuestionTool } from "./question-tool.ts";
import { questionHandlerFor } from "./questions.ts";
import { organizationChange, writeInstanceOrganization } from "./sessions/organization.ts";
import { RECONCILE_INTERVAL_MS, Reconciler } from "./sessions/reconcile.ts";
import { SessionStore } from "./sessions/store.ts";
import {
	approvalsOf,
	bootChoice,
	HarnessSettingsState,
	readKeptSettings,
	removeKeptSettings,
	SETTINGS_BLOCK_FEATURE,
	SettingsApplier,
} from "./settings.ts";
import { AcpTransport } from "./tools/acp-transport.ts";
import type { ToolTransport } from "./tools/transport.ts";
import { PLUGIN_VERSION } from "./version.ts";
import { type Clock, type Frame, systemClock, WireClient } from "./wire/client.ts";

/** The prefix of the companion's own variables: never passed to the agent. */
export const COMPANION_VARIABLE_PREFIX = "UFFICI_";

export interface PluginOptions {
	readonly env?: NodeJS.ProcessEnv;
	readonly clock?: Clock;
	readonly pluginVersion?: string;
	readonly stderr?: (line: string) => void;
	readonly signals?: Pick<NodeJS.Process, "on" | "off">;
	/** The tool transport; the `acp` seam's by default. */
	readonly transport?: ToolTransport;
	/**
	 * A development build's local log file: every line the plugin queues for the
	 * companion, and its own standard-error lines, appended there as JSON lines
	 * (`openLocalLog`). A release names none.
	 */
	readonly logFile?: string;
}

/** The sinks a local log file adds: a mirror for the shipper and a standard-error tee. */
export function localLogSinks(
	path: string,
	stderr: ((line: string) => void) | undefined,
): { mirror: (entry: LogEntry) => void; stderr: (line: string) => void } {
	const fd = openLocalLog(path);
	const append = (entry: Readonly<Record<string, unknown>>) => {
		try {
			writeSync(fd, `${JSON.stringify(entry)}\n`);
		} catch {
			// A full or vanished disk never stops the plugin.
		}
	};
	return {
		mirror: append,
		stderr: (line) => {
			append({ ts: new Date().toISOString(), source: "plugin", level: "warn", message: line });
			(stderr ?? ((out: string) => process.stderr.write(`${out}\n`)))(line);
		},
	};
}

/** The agent's environment: the plugin's own, less every `UFFICI_*` variable. */
export function agentEnvironment(env: NodeJS.ProcessEnv): AgentEnvironment {
	const out: Record<string, string> = {};
	for (const [name, value] of Object.entries(env)) {
		if (value === undefined || name.startsWith(COMPANION_VARIABLE_PREFIX)) continue;
		out[name] = value;
	}
	return out;
}

/** The machine facts a companion's hello carries: the workspace and the deny roots it names. */
export function machineFactsOf(hello: Frame | undefined): MachineFacts {
	const workspace = hello?.workspace;
	const machine = hello?.machine;
	const roots =
		typeof machine === "object" && machine !== null
			? (machine as Record<string, unknown>).denyRoots
			: undefined;
	const denyRoots = Array.isArray(roots)
		? roots.filter((root): root is string => typeof root === "string" && root !== "")
		: [];
	return {
		...(typeof workspace === "string" && workspace !== "" ? { workspace } : {}),
		...(denyRoots.length > 0 ? { denyRoots } : {}),
	};
}

/** The assembled program, for its owner to run and a test to drive. */
export interface Plugin {
	readonly wire: WireClient;
	readonly client: AcpClient;
	readonly runner: TurnRunner;
	/** The agent's harness settings on this machine (#3431). */
	readonly settings: HarnessSettingsState;
	/** Waits until a settings block being applied settled; for tests. */
	settled(): Promise<void>;
	/** Connects and runs until stopped; resolves to the exit code. */
	run(): Promise<number>;
}

/**
 * Assembles the plugin for `pkg`. A package whose session options name a seam the
 * transport does not serve opens no session (`tools.seam_unavailable`).
 */
export function createPlugin(pkg: HarnessPackage, options: PluginOptions = {}): Plugin {
	const env = options.env ?? process.env;
	const clock = options.clock ?? systemClock;
	const pluginVersion = options.pluginVersion ?? PLUGIN_VERSION;
	const instance = instanceFrom(env);
	const local =
		options.logFile === undefined ? undefined : localLogSinks(options.logFile, options.stderr);
	const stderr = local?.stderr ?? options.stderr;
	// #3421 requirement 7: every hello carries the instance's drift as its last start read
	// it; the client is built below, and before its first start the kind is left out.
	let readInstanceDrift = async (): Promise<readonly string[] | undefined> => undefined;
	const wire = new WireClient({
		pkg,
		instance,
		env,
		clock,
		pluginVersion,
		drift: async () => {
			const kinds = await readInstanceDrift();
			return kinds === undefined ? undefined : { instance: kinds };
		},
		...(stderr === undefined ? {} : { stderr }),
		...(local === undefined ? {} : { logMirror: local.mirror }),
		...(options.signals === undefined ? {} : { signals: options.signals }),
	});
	let facts: MachineFacts = {};
	/** The adapter's model catalog, as the package last folded it (#3605). */
	let catalog: readonly CatalogModel[] | undefined;
	// The one transport built (#3260): a package naming another seam gets no session.
	const transport = options.transport ?? new AcpTransport(pluginVersion);
	const settings = new HarnessSettingsState(pkg.settingsDeclaration, instance.dataDir);
	// The `ask` of the request policy (#3418): reached only when `approvals()` answers `ask`.
	const gate = new PermissionGate({
		wire,
		dataDir: instance.dataDir,
		approvals: () => approvalsOf(settings),
		log: wire.log,
	});
	// Before the turn runner's handler: the brief's features are known before its prompt.
	wire.onBrief((frame) => gate.noteBrief(frame));
	// #3606: whether a refresh's probe is running — read by the client's catalog callback, so it
	// exists before the client does; the refresh below takes it over once it is built.
	let refreshProbing = (): boolean => false;
	const store = new SessionStore(instance.dataDir);
	const client: AcpClient = new AcpClient({
		pkg,
		instance,
		env: agentEnvironment(env),
		clock,
		log: wire.log,
		store,
		wire,
		machine: () => facts,
		tools: { transport, wire, ledger: wire.ledger },
		// Registered, so the client advertises the form elicitation (#3262 requirement 10).
		questionHandler: questionHandlerFor(pkg),
		// The one implementer of the start's settings (#3258 requirement 33, #3431).
		settings,
		permissionPolicy: gate,
		// #3605: the adapter's catalog, reported whenever it differs (the wire compares). A
		// refresh's probe reports through the refresh's own answer, once (#3606).
		onCatalog: (models) => {
			catalog = models;
			if (!refreshProbing()) report();
		},
	});
	readInstanceDrift = () => client.instanceDrift();
	const currentInstance = (): Instance => ({ ...instance, machine: facts });
	// What the instance holds, reported whenever it may have changed (#3432). Each
	// report is numbered when triggered and gathers its facts asynchronously; one
	// finishing after a newer report was already handed to the wire is dropped, so two
	// close triggers never send out of order and an older, slower report can never be
	// the last one the companion keeps. A package call that hangs holds back only its
	// own report.
	let reportsTriggered = 0;
	let reportHandedOn = 0;
	const report = (): void => {
		reportsTriggered += 1;
		const sequence = reportsTriggered;
		void (async () => {
			const at = currentInstance();
			let own: SettingsInForce | undefined;
			try {
				own = pkg.settingsInForce(at);
			} catch {
				own = undefined;
			}
			let signInState: SignInState;
			try {
				signInState = await pkg.signInState(at);
			} catch {
				signInState = "unknown";
			}
			const settingsInForce = settings.compose(own, client.promptsInFlight());
			try {
				wire.setInstanceModel((await pkg.versions(at)).model);
			} catch {
				// The next hello keeps the model it had.
			}
			if (sequence < reportHandedOn) return;
			reportHandedOn = sequence;
			const answered = refresh.answered;
			const changed = refresh.changed;
			await wire.reportInstance({
				signInState,
				settingsInForce,
				...(catalog === undefined ? {} : { models: catalog }),
				// #3606: present whenever the package reads a catalog; the wire sends it only to a
				// companion that relays refreshes.
				...(pkg.modelCatalog === undefined
					? {}
					: {
							catalogRefresh:
								answered === undefined
									? {}
									: { answered, ...(changed === undefined ? {} : { changed }) },
						}),
			});
		})();
	};
	const applier = new SettingsApplier({
		state: settings,
		pkg,
		instance: currentInstance,
		client,
		clock,
		log: wire.log,
		report,
	});
	// A block received before the boot finished waits for it; the newest wins.
	let booting = true;
	let beforeBoot: { value: unknown } | undefined;
	const receiveBlock = (value: unknown): void => {
		if (booting) {
			beforeBoot = { value };
			return;
		}
		applier.receive(value);
	};
	wire.onSettings((frame) => receiveBlock(frame));
	// The memory, file and question tools' handlers replace the "not available" ones (#3262, #3766).
	registerMemoryTools();
	registerFileTools(pkg);
	registerQuestionTool(client);
	// #3427: a purged or left conversation leaves no session or folder on the machine.
	let runnerRef: TurnRunner | undefined;
	const reconciler = new Reconciler({
		wire,
		store,
		sessions: client,
		dataDir: instance.dataDir,
		hasOpenRequest: (conversationId) => runnerRef?.hasOpenRequest(conversationId) ?? false,
		workspace: () => facts.workspace,
	});
	const runner = new TurnRunner({
		wire,
		client,
		pkg,
		clock,
		takeLeftLine: (conversationId) => reconciler.takeLeftLine(conversationId),
	});
	runnerRef = runner;
	runner.attach();

	let booted = false;
	let bootDone: Promise<void> = Promise.resolve();
	// #3606: a person asked for the catalog again. The boot's own probe, after the boot, and
	// ALWAYS one report carrying the refresh's id back — the catalog changed or not, read or
	// not. Never a restart, a conversation's session or a settings revision.
	const refresh = new CatalogRefresh({
		probe: async () => {
			await bootDone;
			await client.probeCatalog();
		},
		answer: () => report(),
		count: () => client.counts.add("catalogRefreshes"),
		catalogKey: () => JSON.stringify(catalog ?? null),
	});
	refreshProbing = () => refresh.probing;
	wire.onRefresh((frame) => {
		if (pkg.modelCatalog !== undefined) refresh.receive(frame.refreshId as number);
	});
	wire.onBrief(() => report());
	wire.onGreeted((hello) => {
		facts = machineFactsOf(hello);
		// #3427 requirement 13: the agent moved to another organization. The clear runs in
		// the boot's stopped window, or a restart's once booted; the new id is recorded
		// only after it succeeded, so a failure is tried again at every hello and recheck.
		const organization = organizationChange(instance.dataDir, hello);
		// A record that cannot be written is heard, never thrown out of the hello: the
		// first is tried again at the next hello; after a clear, the next hello finds the
		// old id and clears an instance already clear.
		const recordOrganization = (failed: string, organizationId: string): boolean => {
			try {
				writeInstanceOrganization(instance.dataDir, organizationId);
				return true;
			} catch (error) {
				wire.log.warn(failed, {
					event: failed,
					errorName: error instanceof Error ? error.name : "unknown",
				});
				return false;
			}
		};
		if (organization.kind === "first") {
			recordOrganization("reconcile.organization_record_failed", organization.organizationId);
		} else if (organization.kind === "changed") {
			client.oweInstanceClear((sessions) => {
				if (
					!recordOrganization("reconcile.organization_change_failed", organization.organizationId)
				)
					return;
				wire.log.info("reconcile.instance_cleared", {
					event: "reconcile.instance_cleared",
					sessions,
				});
			});
			if (booted) void client.clearInstanceNow().finally(() => report());
		}
		if (booted) {
			if (wire.features.has(SETTINGS_BLOCK_FEATURE)) {
				settings.companionOutdated = false;
				if (hello.harnessSettings !== undefined) receiveBlock(hello.harnessSettings);
			}
			report();
			return;
		}
		booted = true;
		// The block the first start runs (#3431 requirement 5).
		const chosen = bootChoice(wire.features, hello.harnessSettings, instance.dataDir, wire.log);
		if (chosen.companionOutdated) {
			settings.companionOutdated = true;
			settings.boot(undefined);
		} else {
			const kept = readKeptSettings(instance.dataDir);
			const block = chosen.choice?.block;
			if (
				chosen.choice?.source === "companion" &&
				kept !== undefined &&
				block !== undefined &&
				(kept.agentId !== block.agentId || kept.organizationId !== block.organizationId)
			) {
				removeKeptSettings(instance.dataDir);
			}
			settings.boot(chosen.choice);
		}
		// #3427: the reconcile timer stops with the wire or the plugin, registered before the
		// boot so a wire lost while booting stops it too; nothing reschedules afterwards.
		let reconcileTimer: unknown;
		let reconcileStopped = false;
		wire.onWireLost(() => {
			reconcileStopped = true;
			clock.clearTimeout(reconcileTimer);
		});
		// A boot that fails reports the instance not ready through readiness; the
		// wire stays up so the companion hears why.
		bootDone = client
			.boot()
			.then(async (result) => {
				if (result.started && settings.source === "companion") await settings.persistKept();
				// #3605: the catalog at start, with no prompt; it reports through `onCatalog`.
				if (result.started) await client.probeCatalog();
			})
			.catch((thrown: unknown) => {
				wire.log.error("plugin.boot_failed", {
					event: "plugin.boot_failed",
					errorName: thrown instanceof Error ? thrown.name : "unknown",
				});
			})
			.finally(() => {
				booting = false;
				report();
				// #3427: the first pass after the start, then every six hours.
				const reconcileNow = (): void => {
					if (reconcileStopped) return;
					void reconciler.pass().catch(() => {
						wire.log.warn("reconcile.pass_failed", { event: "reconcile.pass_failed" });
					});
					reconcileTimer = clock.setTimeout(reconcileNow, RECONCILE_INTERVAL_MS);
				};
				reconcileNow();
				const waiting = beforeBoot;
				beforeBoot = undefined;
				if (waiting !== undefined) applier.receive(waiting.value);
			});
	});

	return {
		wire,
		client,
		runner,
		settings,
		settled: async () => {
			await bootDone;
			await refresh.idle;
			let idle: Promise<void> | undefined;
			while (idle !== applier.idle) {
				idle = applier.idle;
				await idle;
			}
		},
		run: () => wire.connect(),
	};
}

/** Runs the plugin for `pkg` and resolves to the process's exit code. */
export function runPlugin(pkg: HarnessPackage, options: PluginOptions = {}): Promise<number> {
	return createPlugin(pkg, options).run();
}
