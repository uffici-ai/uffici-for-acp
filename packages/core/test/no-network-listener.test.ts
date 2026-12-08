/**
 * The plugin opens no listening network socket (#3260 requirement 2): no TCP or HTTP
 * listener, on loopback or anywhere. The only listener the core may ever hold is a
 * unix socket, by path.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const SRC = fileURLToPath(new URL("../src", import.meta.url));

function filesUnder(dir: string): string[] {
	return readdirSync(dir, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
		.map((entry) => relative(dir, join(entry.parentPath, entry.name)))
		.sort();
}

/** An HTTP module's server, a datagram socket, or a `listen(` on a port or an options object. */
const OFFENCES: readonly { readonly name: string; readonly pattern: RegExp }[] = [
	{ name: "an HTTP server module", pattern: /["']node:(http|https|http2)["']/ },
	{ name: "an HTTP server", pattern: /\b(http|https|http2)\.create(Secure)?Server\s*\(/ },
	{ name: "a datagram socket", pattern: /["']node:dgram["']/ },
	{ name: "a listen on a port", pattern: /\.listen\(\s*(\d|\{|[A-Za-z_$.]*port\b)/i },
];

/** Every `file:line <offence>` in the text of `files`. */
export function listenerOffences(files: Readonly<Record<string, string>>): string[] {
	const found: string[] = [];
	for (const [file, text] of Object.entries(files)) {
		text.split("\n").forEach((line, index) => {
			for (const offence of OFFENCES) {
				if (offence.pattern.test(line)) found.push(`${file}:${index + 1} ${offence.name}`);
			}
		});
	}
	return found;
}

describe("the core opens no network listener", () => {
	it("reads every source file of the core, at least twenty, the tool server's included (non-vacuity)", () => {
		const files = filesUnder(SRC);
		expect(files.length).toBeGreaterThanOrEqual(20);
		expect(files).toContain(join("tools", "server.ts"));
		expect(files).toContain(join("tools", "transport.ts"));
	});

	it("finds no TCP, HTTP or datagram listener in any of them", () => {
		const files = Object.fromEntries(
			filesUnder(SRC).map((file) => [file, readFileSync(join(SRC, file), "utf8")]),
		);
		expect(listenerOffences(files)).toEqual([]);
	});

	it("names each kind of listener in a synthetic file, and leaves a unix socket by path alone", () => {
		expect(
			listenerOffences({
				"a.ts": [
					'import { createServer } from "node:http";',
					"const s = http.createServer(handler);",
					"server.listen(0, '127.0.0.1');",
					"server.listen({ port: 0 });",
					"server.listen(options.port);",
					'import dgram from "node:dgram";',
					"server.listen(socketPath);",
				].join("\n"),
			}),
		).toEqual([
			"a.ts:1 an HTTP server module",
			"a.ts:2 an HTTP server",
			"a.ts:3 a listen on a port",
			"a.ts:4 a listen on a port",
			"a.ts:5 a listen on a port",
			"a.ts:6 a datagram socket",
		]);
	});
});
