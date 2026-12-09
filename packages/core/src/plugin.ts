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
import { instanceFrom } from "./entry.ts";
import { registerFileTools } from "./files/tools.ts";
import type {
	AgentEnvironment,
	HarnessPackage,
	LogEntry,
	MachineFacts,
} from "./harness-package.ts";
import { openLocalLog } from "./log/local-file.ts";
import { registerMemoryTools } from "./memory/tools.ts";
import { questionHandlerFor } from "./questions.ts";
import { SessionStore } from "./sessions/store.ts";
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

/** The machine facts a companion's hello carries; the workspace when it names one. */
export function machineFactsOf(hello: Frame | undefined): MachineFacts {
	const workspace = hello?.workspace;
	return typeof workspace === "string" && workspace !== "" ? { workspace } : {};
}

/** The assembled program, for its owner to run and a test to drive. */
export interface Plugin {
	readonly wire: WireClient;
	readonly client: AcpClient;
	readonly runner: TurnRunner;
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
	const wire = new WireClient({
		pkg,
		instance,
		env,
		clock,
		pluginVersion,
		...(stderr === undefined ? {} : { stderr }),
		...(local === undefined ? {} : { logMirror: local.mirror }),
		...(options.signals === undefined ? {} : { signals: options.signals }),
	});
	let facts: MachineFacts = {};
	// The one transport built (#3260): a package naming another seam gets no session.
	const transport = options.transport ?? new AcpTransport(pluginVersion);
	const client = new AcpClient({
		pkg,
		instance,
		env: agentEnvironment(env),
		clock,
		log: wire.log,
		store: new SessionStore(instance.dataDir),
		wire,
		machine: () => facts,
		tools: { transport, wire, ledger: wire.ledger },
		// Registered, so the client advertises the form elicitation (#3262 requirement 10).
		questionHandler: questionHandlerFor(pkg),
	});
	// The memory and file tools' handlers replace the "not available" ones (#3262).
	registerMemoryTools();
	registerFileTools(pkg);
	const runner = new TurnRunner({ wire, client, pkg, clock });
	runner.attach();

	let booted = false;
	wire.onGreeted((hello) => {
		facts = machineFactsOf(hello);
		if (booted) return;
		booted = true;
		// A boot that fails reports the instance not ready through readiness; the
		// wire stays up so the companion hears why.
		void client.boot().catch((thrown: unknown) => {
			wire.log.error("plugin.boot_failed", {
				event: "plugin.boot_failed",
				errorName: thrown instanceof Error ? thrown.name : "unknown",
			});
		});
	});

	return { wire, client, runner, run: () => wire.connect() };
}

/** Runs the plugin for `pkg` and resolves to the process's exit code. */
export function runPlugin(pkg: HarnessPackage, options: PluginOptions = {}): Promise<number> {
	return createPlugin(pkg, options).run();
}
