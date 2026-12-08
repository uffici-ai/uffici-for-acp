/**
 * What the mock's log may carry, what its core may name, and what its tests may start.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { MOCK_DIR } from "../server.ts";
import {
	codeModeTools,
	type Harness,
	request,
	scratchFile,
	startHarness,
	user,
} from "./harness.ts";

let harness: Harness | undefined;

afterEach(async () => {
	await harness?.close();
	harness = undefined;
});

describe("the log line", () => {
	it("never carries a header value, message text, a file marker's path or a commands entry", async () => {
		const planted = {
			header: "Bearer dummy-planted-header-value",
			text: "the-planted-message-words",
			path: "planted-folder/planted-name.txt",
			command: "echo planted-command-entry",
		};
		harness = await startHarness({
			MODEL_MOCK_COMMANDS: scratchFile(
				"commands.json",
				JSON.stringify({ commands: [planted.command], escalations: [planted.command] }),
			),
		});
		const headers = { authorization: planted.header, "x-planted": planted.header };
		await harness.post(
			request([codeModeTools(), user(`${planted.text} [run-a-command]`)]),
			headers,
		);
		await harness.post(request([codeModeTools(), user(`[make-a-file ${planted.path}]`)]), headers);
		await harness.post(
			request([codeModeTools(), user(`[attach-a-file ${planted.path}]`)]),
			headers,
		);
		await harness.post(request([codeModeTools(), user("[escalate-a-command:0]")]), headers);
		await harness.post(request([user(`${planted.text} [server-failure:spy-id]`)]), headers);
		const log = harness.lines.join("\n");
		expect(harness.lines.length).toBe(5);
		for (const value of [
			planted.header,
			"dummy-planted-header",
			planted.text,
			planted.path,
			"planted-command",
		]) {
			expect(log).not.toContain(value);
		}
		expect(log).toContain("auth_header_present=true");
		expect(log).toContain("marker_id=spy-id");
	});
});

/** What `core.ts` must never name: an API's path, its event names, a vendor. */
const API_WORDS = /responses|openai|anthropic|messages|\/v1\/|response\.[a-z_]+/i;

/** The offending lines of a source that names an API. */
export function apiNamedIn(source: string): string[] {
	return source.split("\n").filter((line) => API_WORDS.test(line));
}

describe("the neutral core", () => {
	it("names no API path, event name or vendor", () => {
		const core = readFileSync(join(MOCK_DIR, "core.ts"), "utf8");
		expect(core.length).toBeGreaterThan(1000);
		expect(apiNamedIn(core)).toEqual([]);
	});

	it("would be caught naming one", () => {
		for (const line of [
			'const path = "/v1/responses";',
			"// OpenAI's format",
			"type: 'response.completed'",
			"Anthropic",
			"the messages list",
		]) {
			expect(apiNamedIn(`ok\n${line}`)).toEqual([line]);
		}
	});
});

describe("the mock's tests", () => {
	it("start no process and never reach the smoke run", () => {
		const testDir = join(MOCK_DIR, "test");
		const files = readdirSync(testDir).filter((name) => name.endsWith(".ts"));
		expect(files.length).toBeGreaterThanOrEqual(4);
		for (const name of files) {
			const source = readFileSync(join(testDir, name), "utf8");
			const imports = [...source.matchAll(/from "([^"]+)"/g)].map((match) => match[1]);
			expect(imports, name).not.toContain("node:child_process");
			expect(
				imports.some((path) => path?.endsWith("smoke.ts")),
				name,
			).toBe(false);
		}
	});
});
