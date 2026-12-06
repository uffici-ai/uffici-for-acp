/**
 * The plugin's entry: connect to the companion, say hello, and stay until the
 * companion closes the connection.
 *
 * The companion starts the plugin with the wire's address in `UFFICI_WIRE_SOCKET`
 * and the token behind {@link readWireToken}. The plugin's hello goes out FIRST,
 * before the companion's arrives, so nothing in it depends on what the companion
 * supports: the companion drops what it does not know. The token is never logged.
 *
 * This entry carries no turn logic: a frame after the hellos is read and left. It is
 * the hello alone, kept for the wire's own checks; the program a bundle runs is
 * `runPlugin` (`plugin.ts`), which assembles the turns.
 */

import WebSocket from "ws";

import type { HarnessPackage, Instance } from "./harness-package.ts";
import { PLUGIN_VERSION } from "./version.ts";
import { EXIT, SHUTTING_DOWN, WIRE_SOCKET_VARIABLE, wireAddress } from "./wire/address.ts";
import { HelloUnavailable, helloFacts, newProcessId, pluginHello } from "./wire/hello.ts";
import { readWireToken, WireTokenUnavailable } from "./wire/token.ts";

export {
	EXIT,
	SHUTTING_DOWN,
	WIRE_PATH,
	WIRE_SOCKET_VARIABLE,
	wireAddress,
} from "./wire/address.ts";

export interface EntryOptions {
	readonly env?: NodeJS.ProcessEnv;
	/** Where the one line of a failure goes; standard error by default. */
	readonly stderr?: (line: string) => void;
	readonly pluginVersion?: string;
}

/** The instance the companion described in the plugin's environment. */
export function instanceFrom(env: NodeJS.ProcessEnv): Instance {
	return {
		home: env.UFFICI_INSTANCE_HOME ?? "",
		dataDir: env.UFFICI_PLUGIN_DATA ?? "",
		machine: {},
	};
}

/** Runs the plugin for `pkg` and resolves to the process's exit code. */
export async function runEntry(pkg: HarnessPackage, options: EntryOptions = {}): Promise<number> {
	const env = options.env ?? process.env;
	const say = options.stderr ?? ((line: string) => process.stderr.write(`${line}\n`));

	const socket = env[WIRE_SOCKET_VARIABLE];
	if (socket === undefined || socket === "") {
		say(`uffici plugin: ${WIRE_SOCKET_VARIABLE} is not set; the companion starts this program`);
		return EXIT.misconfigured;
	}
	let token: string;
	try {
		token = readWireToken(env);
	} catch (error) {
		const reason =
			error instanceof WireTokenUnavailable ? error.message : "the token is unreadable";
		say(`uffici plugin: ${reason}; the companion starts this program`);
		return EXIT.misconfigured;
	}

	const instance = instanceFrom(env);
	let hello: Record<string, unknown>;
	try {
		const facts = await helloFacts(pkg, instance, {
			pluginVersion: options.pluginVersion ?? PLUGIN_VERSION,
			processId: newProcessId(),
		});
		hello = pluginHello(facts, token);
	} catch (error) {
		const missing = error instanceof HelloUnavailable ? error.missing : "the harness";
		say(`uffici plugin: no hello was sent: ${missing} cannot be read`);
		return EXIT.failed;
	}

	return connect(socket, hello, say);
}

function errorName(error: unknown): string {
	return error instanceof Error ? error.name : "unknown error";
}

function connect(
	socket: string,
	hello: Record<string, unknown>,
	say: (line: string) => void,
): Promise<number> {
	return new Promise((resolve) => {
		const ws = new WebSocket(wireAddress(socket));
		let greeted = false;
		let failure: string | undefined;

		ws.on("open", () => {
			ws.send(JSON.stringify(hello));
		});
		ws.on("message", (data, isBinary) => {
			if (greeted) return;
			const frame = isBinary ? undefined : parse(String(data));
			if (frame?.type !== "hello") {
				failure = "the companion did not answer with its hello";
				ws.close(1000, "malformed_frame");
				return;
			}
			greeted = true;
		});
		ws.on("error", (error) => {
			failure ??= `the connection to the companion failed (${errorName(error)})`;
		});
		ws.on("close", (code, reasonBuffer) => {
			const reason = reasonBuffer.toString();
			const clean = greeted && failure === undefined && (code === 1000 || reason === SHUTTING_DOWN);
			if (clean) {
				resolve(EXIT.clean);
				return;
			}
			say(
				`uffici plugin: ${failure ?? `the companion closed the connection${reason === "" ? "" : ` (${reason})`}`}`,
			);
			resolve(EXIT.failed);
		});
	});
}

function parse(text: string): { type?: unknown } | undefined {
	try {
		const value: unknown = JSON.parse(text);
		return typeof value === "object" && value !== null ? (value as { type?: unknown }) : undefined;
	} catch {
		return undefined;
	}
}
