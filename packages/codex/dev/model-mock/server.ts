/**
 * The model mock's entry: a loopback HTTP server, Node's built-in modules only.
 *
 * `MODEL_MOCK_PORT` names the port (0, the default, picks a free one and prints
 * it). Every request gets one log line on standard output. The paths it answers
 * are listed in `known-paths.json`; every other path is a 404 logged
 * `unknown_path`. Run with `pnpm run mock`.
 */

import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
	configFromEnv,
	type Decision,
	type Dialect,
	decide,
	ERROR_CANARY,
	type MockConfig,
	MockStartError,
	MockState,
	type NeutralRequest,
	UnreadableRequest,
	unknownPathLine,
	type WireAnswer,
} from "./core.ts";
import { responsesDialect } from "./responses.ts";

/** This directory. */
export const MOCK_DIR = dirname(fileURLToPath(import.meta.url));
export const TOOL_SHAPES_PATH = join(MOCK_DIR, "tool-shapes.json");
export const KNOWN_PATHS_PATH = join(MOCK_DIR, "known-paths.json");

/** This mock's dialects by name: a known path names the one that answers it. */
const DIALECTS: Readonly<Record<string, Dialect>> = { responses: responsesDialect };

export interface KnownPath {
	readonly path: string;
	/** A dialect's name, or a fixed answer. */
	readonly answer: string | { readonly status: number; readonly body: unknown };
}

/** The known paths, read from `known-paths.json`. */
export function readKnownPaths(path = KNOWN_PATHS_PATH): KnownPath[] {
	const parsed = JSON.parse(readFileSync(path, "utf8")) as { paths: KnownPath[] };
	return parsed.paths;
}

export interface MockOptions {
	readonly config: MockConfig;
	readonly port?: number;
	/** Where each log line goes: standard output by default. */
	readonly log?: (line: string) => void;
	/** Sees every request: for the smoke run, which reads what the program sent. */
	readonly onRequest?: (method: string, path: string, body: string) => void;
	readonly knownPaths?: readonly KnownPath[];
	/**
	 * The dialects a known path may name, by name; the first answers an unknown path.
	 * This mock's own by default: another harness's entry passes its own.
	 */
	readonly dialects?: Readonly<Record<string, Dialect>>;
	/**
	 * Decides a request before the markers do, or returns null to leave it to them: the
	 * contract probe's (#3290) way to send a free-form program the markers do not hold.
	 */
	readonly override?: (request: NeutralRequest, state: MockState) => Decision | null;
}

export interface RunningMock {
	readonly port: number;
	readonly state: MockState;
	close(): Promise<void>;
}

function readBody(request: IncomingMessage): Promise<string> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		request.on("data", (chunk: Buffer) => chunks.push(chunk));
		request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		request.on("error", reject);
	});
}

function send(response: ServerResponse, answer: WireAnswer): void {
	if (response.destroyed) return;
	response.writeHead(answer.status, answer.headers);
	if (answer.body !== null) {
		response.end(answer.body);
		return;
	}
	if (answer.cut) {
		// The events written so far reach the client; then the connection closes with no
		// completing event (destroying it at once would drop the unflushed bytes).
		response.flushHeaders();
		response.write(answer.events.join(""), () => response.socket?.destroy());
		return;
	}
	for (const event of answer.events) response.write(event);
	response.end();
}

/** Starts the mock on loopback. */
export function startMock(options: MockOptions): Promise<RunningMock> {
	const { config } = options;
	const log = options.log ?? ((line: string) => process.stdout.write(`${line}\n`));
	const knownPaths = options.knownPaths ?? readKnownPaths();
	const dialects = options.dialects ?? DIALECTS;
	const fallback = Object.values(dialects)[0];
	if (fallback === undefined) throw new MockStartError("model-mock: no dialect to answer with");
	for (const entry of knownPaths) {
		if (typeof entry.answer === "string" && dialects[entry.answer] === undefined) {
			throw new MockStartError("model-mock: a known path names no dialect this mock has");
		}
	}
	const state = new MockState();

	const handle = async (request: IncomingMessage, response: ServerResponse) => {
		const method = request.method ?? "";
		const path = (request.url ?? "").split("?")[0] ?? "";
		const body = await readBody(request);
		options.onRequest?.(method, path, body);
		const known = knownPaths.find((entry) => entry.path === `${method} ${path}`);
		if (known === undefined) {
			log(unknownPathLine(method, path));
			send(
				response,
				fallback.notFound(`The model mock does not implement this path. ${ERROR_CANARY}`),
			);
			return;
		}
		if (typeof known.answer !== "string") {
			response.writeHead(known.answer.status, { "content-type": "application/json" });
			response.end(JSON.stringify(known.answer.body));
			return;
		}
		const dialect = dialects[known.answer] as Dialect;
		let neutral: NeutralRequest;
		try {
			neutral = dialect.readRequest(body, authHeaderPresent(request));
		} catch (error) {
			if (!(error instanceof UnreadableRequest)) throw error;
			log("unreadable_request=true");
			send(
				response,
				dialect.badRequest(`The model mock could not read the request. ${ERROR_CANARY}`),
			);
			return;
		}
		const decision = options.override?.(neutral, state) ?? decide(neutral, config, state);
		log(decision.logLine);
		const answer = dialect.render(decision, neutral.model, dialect.wantsStream(body));
		if (decision.delayMs > 0) {
			setTimeout(() => send(response, answer), decision.delayMs);
		} else {
			send(response, answer);
		}
	};

	const server = createServer((request, response) => {
		handle(request, response).catch(() => {
			if (!response.headersSent) response.writeHead(500);
			response.end();
		});
	});
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(options.port ?? 0, "127.0.0.1", () => {
			resolve({
				port: (server.address() as AddressInfo).port,
				state,
				close: () =>
					new Promise<void>((done) => {
						server.closeAllConnections();
						server.close(() => done());
					}),
			});
		});
	});
}

/** Whether the request carried a credential header: an `Authorization`, or an API key header. */
function authHeaderPresent(request: IncomingMessage): boolean {
	return request.headers.authorization !== undefined || request.headers["x-api-key"] !== undefined;
}

/** The entry: reads the configuration, starts the mock, prints its port. */
export async function runMock(
	shapesPath: string,
	extra: Pick<MockOptions, "knownPaths" | "dialects"> = {},
): Promise<void> {
	let config: MockConfig;
	try {
		config = configFromEnv(process.env, shapesPath);
	} catch (error) {
		if (error instanceof MockStartError) {
			process.stderr.write(`${error.message}\n`);
			process.exit(2);
		}
		throw error;
	}
	const port = Number(process.env.MODEL_MOCK_PORT ?? "0");
	const mock = await startMock({ config, port: Number.isInteger(port) ? port : 0, ...extra });
	process.stdout.write(`model-mock listening port=${mock.port}\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	await runMock(TOOL_SHAPES_PATH);
}
