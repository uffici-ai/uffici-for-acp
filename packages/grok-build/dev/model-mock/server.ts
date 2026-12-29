/**
 * The Grok Build model mock's entry: the shared core and server, with the Chat Completions
 * dialect, this package's tool shapes and its known paths. Run with `pnpm run mock`
 * in this package; `MODEL_MOCK_PORT` names the port as for the Codex mock.
 */

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
	type MockOptions,
	type RunningMock,
	readKnownPaths,
	runMock,
	startMock,
} from "../../../codex/dev/model-mock/server.ts";
import { chatCompletionsDialect } from "./chat-completions.ts";

/** This directory. */
export const MOCK_DIR = dirname(fileURLToPath(import.meta.url));
export const TOOL_SHAPES_PATH = join(MOCK_DIR, "tool-shapes.json");
export const KNOWN_PATHS_PATH = join(MOCK_DIR, "known-paths.json");

/** The dialects this mock answers with. */
export const DIALECTS = { chatCompletions: chatCompletionsDialect } as const;

/** Starts the Grok Build mock on loopback: the shared server with this package's paths and dialect. */
export function startGrokMock(
	options: Omit<MockOptions, "knownPaths" | "dialects">,
): Promise<RunningMock> {
	return startMock({
		...options,
		knownPaths: readKnownPaths(KNOWN_PATHS_PATH),
		dialects: DIALECTS,
	});
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	await runMock(TOOL_SHAPES_PATH, {
		knownPaths: readKnownPaths(KNOWN_PATHS_PATH),
		dialects: DIALECTS,
	});
}
