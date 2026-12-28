/**
 * The smoke run: the pinned adapter carried through one turn, one file edit and
 * its own title request by the model mock, with no model key and no sign-in.
 *
 * A development step run by hand (`pnpm run mock:smoke`), never by a test or CI.
 * It makes a temporary Codex home, an empty `HOME` and a working folder under one
 * folder in the invoking user's home (never under `/tmp`, which the profile
 * denies, #3386 a-M2, and never under the user's real `~/.codex`), points Codex at
 * the mock through the home's `config.toml` (#3386 e-1), sends no
 * `session/set_title`, and removes every temporary path on exit. It never reads a
 * credential store, never signs in and never sets a model-provider key variable:
 * the adapter's environment is built here, from nothing.
 *
 * On a pass it writes what it confirmed: `../probe-facts.json` (`mockSeam`),
 * `known-paths.json` (the paths the program asked for) and the observed part of
 * `tool-shapes.json`.
 */

import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join, sep } from "node:path";

import {
	configFromEnv,
	innerTools,
	PLAIN_ANSWER,
	type ProgramShapes,
	programShapes,
} from "./core.ts";
import { readRequest } from "./responses.ts";
import { KNOWN_PATHS_PATH, MOCK_DIR, startMock, TOOL_SHAPES_PATH } from "./server.ts";

/** The mock provider's id: the one #3261 writes under its development seam. */
export const PROVIDER_ID = "uffici-mock";
const PROBE_FACTS_PATH = join(dirname(MOCK_DIR), "probe-facts.json");
const TURN_TIMEOUT_MS = 120_000;
const EDITED_FILE = "note.txt";

/** The seam, as #3386 e-1 ran it: the custom provider in the home's `config.toml`. */
export function seamToml(port: number): string {
	return [
		`model_provider = "${PROVIDER_ID}"`,
		`[model_providers.${PROVIDER_ID}]`,
		`name = "${PROVIDER_ID}"`,
		`base_url = "http://127.0.0.1:${port}/v1"`,
		`wire_api = "responses"`,
		"",
	].join("\n");
}

function fail(message: string): never {
	throw new Error(`mock:smoke: ${message}`);
}

/** Refuses a root under `/tmp`, `/var/tmp` or the invoking user's real `~/.codex`. */
function checkRoot(root: string): void {
	const real = realpathSync(root);
	const codex = join(homedir(), ".codex");
	const realCodex = existsSync(codex) ? realpathSync(codex) : codex;
	for (const forbidden of ["/tmp", "/private/tmp", "/var/tmp", "/private/var/tmp", realCodex]) {
		if (real === forbidden || real.startsWith(`${forbidden}${sep}`)) {
			fail(`refusing a temporary path under ${forbidden}`);
		}
	}
}

interface Acp {
	call(method: string, params: unknown): Promise<Record<string, unknown>>;
	readonly agentText: string[];
	readonly child: ChildProcess;
}

function startAdapter(entry: string, env: Record<string, string>): Acp {
	const child = spawn(process.execPath, [entry], { env, stdio: ["pipe", "pipe", "pipe"] });
	const pending = new Map<number, (message: Record<string, unknown>) => void>();
	const agentText: string[] = [];
	let buffer = "";
	let next = 0;
	child.stderr?.resume();
	child.stdout?.on("data", (chunk: Buffer) => {
		buffer += chunk.toString("utf8");
		for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
			const line = buffer.slice(0, end);
			buffer = buffer.slice(end + 1);
			let message: Record<string, unknown>;
			try {
				message = JSON.parse(line) as Record<string, unknown>;
			} catch {
				continue;
			}
			const id = message.id as number | undefined;
			if (typeof message.method === "string") {
				if (message.method === "session/update") {
					const update = (message.params as { update?: Record<string, unknown> }).update;
					const content = update?.content as { type?: string; text?: string } | undefined;
					if (update?.sessionUpdate === "agent_message_chunk" && content?.type === "text") {
						agentText.push(content.text ?? "");
					}
				}
				if (id !== undefined) {
					// A request from the agent (a permission request): never allowed.
					child.stdin?.write(
						`${JSON.stringify({ jsonrpc: "2.0", id, result: { outcome: { outcome: "cancelled" } } })}\n`,
					);
				}
				continue;
			}
			if (id !== undefined) {
				pending.get(id)?.(message);
				pending.delete(id);
			}
		}
	});
	return {
		child,
		agentText,
		call: (method, params) =>
			new Promise((resolve, reject) => {
				next += 1;
				const id = next;
				const timer = setTimeout(() => reject(new Error(`${method} timed out`)), TURN_TIMEOUT_MS);
				pending.set(id, (message) => {
					clearTimeout(timer);
					if (message.error !== undefined) {
						reject(new Error(`${method} failed: ${JSON.stringify(message.error)}`));
					} else {
						resolve(message.result as Record<string, unknown>);
					}
				});
				child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
			}),
	};
}

async function waitFor(check: () => boolean, ms: number): Promise<boolean> {
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		if (check()) return true;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	return check();
}

/** The observed part of the tool shapes: what the program's first request offered. */
function observedShapes(body: string, shapes: ProgramShapes): Record<string, unknown> {
	const request = readRequest(body, false);
	const program = request.offered.find(
		(tool) => tool.namespace === shapes.program.namespace && tool.name === shapes.program.name,
	);
	if (program === undefined || program.kind !== "freeform") {
		fail("the program did not offer its free-form exec tool");
	}
	const inner = innerTools(request, shapes);
	for (const name of [shapes.command.name, shapes.patch.name]) {
		if (!inner.includes(name)) fail(`the exec tool does not offer ${name} inside it`);
	}
	const question = request.offered.find(
		(tool) => tool.namespace === shapes.question.namespace && tool.name === shapes.question.name,
	);
	if (question === undefined) fail("the program did not offer its question tool");
	return { innerTools: [...inner].sort() };
}

async function main(): Promise<void> {
	const require = createRequire(join(dirname(MOCK_DIR), "package.json"));
	const adapterDir = dirname(require.resolve("@agentclientprotocol/codex-acp/package.json"));
	const adapterEntry = join(adapterDir, "dist", "index.js");

	const root = mkdtempSync(join(homedir(), ".uffici-mock-smoke-"));
	checkRoot(root);
	const codexHome = join(root, "codex-home");
	const home = join(root, "home");
	const work = join(root, "work");
	for (const dir of [codexHome, home, work]) mkdirSync(dir);

	const lines: string[] = [];
	const paths = new Set<string>();
	let firstTurnBody: string | null = null;
	const config = configFromEnv({}, TOOL_SHAPES_PATH);
	const mock = await startMock({
		config,
		log: (line) => lines.push(line),
		onRequest: (method, path, body) => {
			paths.add(`${method} ${path}`);
			if (firstTurnBody === null && !body.includes('"json_schema"')) firstTurnBody = body;
		},
	});
	writeFileSync(join(codexHome, "config.toml"), seamToml(mock.port));

	const acp = startAdapter(adapterEntry, {
		CODEX_HOME: codexHome,
		HOME: home,
		PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
		NO_BROWSER: "1",
	});
	const exited = new Promise((resolve) => acp.child.once("exit", resolve));
	try {
		await acp.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
		const session = await acp.call("session/new", { cwd: work, mcpServers: [] });
		const sessionId = session.sessionId as string;

		const first = await acp.call("session/prompt", {
			sessionId,
			prompt: [{ type: "text", text: "Hello from the smoke run." }],
		});
		const firstText = acp.agentText.join("");
		if (first.stopReason !== "end_turn") fail(`the first turn ended ${String(first.stopReason)}`);
		if (!firstText.includes(PLAIN_ANSWER)) fail("the mock's text did not come back as the agent's");
		const titled = await waitFor(
			() => lines.some((line) => line.includes("title_call=true")),
			30_000,
		);
		if (!titled) fail("no title call arrived");

		const second = await acp.call("session/prompt", {
			sessionId,
			prompt: [{ type: "text", text: `[make-a-file ${EDITED_FILE}]` }],
		});
		if (second.stopReason !== "end_turn") fail(`the edit turn ended ${String(second.stopReason)}`);
		if (!existsSync(join(work, EDITED_FILE))) fail(`${EDITED_FILE} was not written`);

		const titleCalls = lines.filter((line) => line.includes("title_call=true")).length;
		if (titleCalls !== 1) fail(`the mock logged ${titleCalls} title calls, not one`);
		if (lines.some((line) => line.startsWith("unknown_path="))) fail("an unknown path was asked");
		if (lines.some((line) => line.includes("tool_missing=true"))) fail("a tool was missing");
		const knownPaths = [...paths].sort();
		if (knownPaths.join() !== "POST /v1/responses") {
			fail(`the program asked other paths: ${knownPaths.join(", ")}`);
		}
		if (firstTurnBody === null) fail("no turn request was seen");

		// What the run confirmed, written for the probe and the plugin's seam.
		const facts = existsSync(PROBE_FACTS_PATH)
			? (JSON.parse(readFileSync(PROBE_FACTS_PATH, "utf8")) as Record<string, unknown>)
			: {};
		facts.mockSeam = {
			way: "config",
			file: "config.toml",
			keys: {
				model_provider: PROVIDER_ID,
				[`model_providers.${PROVIDER_ID}.name`]: PROVIDER_ID,
				[`model_providers.${PROVIDER_ID}.base_url`]: "http://127.0.0.1:<port>/v1",
				[`model_providers.${PROVIDER_ID}.wire_api`]: "responses",
			},
		};
		writeFileSync(PROBE_FACTS_PATH, `${JSON.stringify(facts, null, "\t")}\n`);
		const known = JSON.parse(readFileSync(KNOWN_PATHS_PATH, "utf8")) as Record<string, unknown>;
		known.paths = knownPaths.map((path) => ({ path, answer: "responses" }));
		writeFileSync(KNOWN_PATHS_PATH, `${JSON.stringify(known, null, "\t")}\n`);
		const shapes = JSON.parse(readFileSync(TOOL_SHAPES_PATH, "utf8")) as Record<string, unknown>;
		Object.assign(shapes, observedShapes(firstTurnBody, programShapes(config.shapes)));
		writeFileSync(TOOL_SHAPES_PATH, `${JSON.stringify(shapes, null, "\t")}\n`);
		// The three files in this project's own format, by its own pinned formatter.
		const biome = createRequire(join(dirname(dirname(dirname(MOCK_DIR))), "..", "package.json"));
		const formatted = spawnSync(
			process.execPath,
			[
				biome.resolve("@biomejs/biome/bin/biome"),
				"format",
				"--write",
				PROBE_FACTS_PATH,
				KNOWN_PATHS_PATH,
				TOOL_SHAPES_PATH,
			],
			{ stdio: "ignore" },
		);
		if (formatted.status !== 0) fail("the written files could not be formatted");

		process.stdout.write(
			[
				"mock:smoke passed",
				`  first turn: ${firstText}`,
				`  ${EDITED_FILE}: ${readFileSync(join(work, EDITED_FILE), "utf8").trim()}`,
				"  the mock's log:",
				...lines.map((line) => `    ${line}`),
				"",
			].join("\n"),
		);
	} finally {
		acp.child.kill();
		await exited;
		await mock.close();
		rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
	}
}

await main();
