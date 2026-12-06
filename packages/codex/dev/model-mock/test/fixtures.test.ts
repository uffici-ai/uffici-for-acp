/**
 * Every wire shape the mock writes equals a fixture written by hand from the
 * vendor's published API reference, and every fixture names the page and the day.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { MOCK_DIR } from "../server.ts";
import { type Harness, startHarness } from "./harness.ts";

const FIXTURES_DIR = join(MOCK_DIR, "fixtures");
/** The fixtures this mock is held to: an emptied or thinned directory fails. */
const FIXTURE_FLOOR = 12;

interface Fixture {
	readonly reference?: unknown;
	readonly request: { readonly path: string; readonly body: unknown };
	readonly expect: {
		readonly status: number;
		readonly headers: Readonly<Record<string, string>>;
		readonly events?: unknown[];
		readonly body?: unknown;
		readonly cut?: boolean;
	};
}

/** A reference line: a published page of the vendor's documentation and the day it was read. */
const REFERENCE_LINE = /^https:\/\/developers\.openai\.com\/api\/\S+.*; read \d{4}-\d{2}-\d{2}$/;

/** Refuses a fixture that does not name the page it was written from and the day. */
export function checkReference(name: string, fixture: Fixture): void {
	if (typeof fixture.reference !== "string" || !REFERENCE_LINE.test(fixture.reference)) {
		throw new Error(`${name} names no reference page and day`);
	}
}

/** The ids a response carries, with their request digest taken out: `resp_mock_1`. */
function withoutDigests(value: unknown): unknown {
	return JSON.parse(
		JSON.stringify(value).replace(/([a-z]+)_mock_[0-9a-f]{16}_(\d+)/g, "$1_mock_$2"),
	);
}

function readFixtures(): [string, Fixture][] {
	return readdirSync(FIXTURES_DIR)
		.filter((name) => name.endsWith(".json"))
		.sort()
		.map((name) => [name, JSON.parse(readFileSync(join(FIXTURES_DIR, name), "utf8")) as Fixture]);
}

const fixtures = readFixtures();
let harness: Harness | undefined;

afterEach(async () => {
	await harness?.close();
	harness = undefined;
});

describe("the fixtures", () => {
	it("are at least the floor in number", () => {
		expect(fixtures.length).toBeGreaterThanOrEqual(FIXTURE_FLOOR);
	});

	it("cover every shape the mock is held to", () => {
		const names = fixtures.map(([name]) => name);
		for (const required of [
			"text-stream.json",
			"text-nonstream.json",
			"function-call-stream.json",
			"custom-tool-call-stream.json",
			"structured-stream.json",
			"error-auth.json",
			"error-quota.json",
			"error-usage-limit.json",
			"error-server.json",
			"error-unknown-model.json",
			"cut-stream.json",
		]) {
			expect(names).toContain(required);
		}
	});

	it("each name the reference page it was written from and the day it was read", () => {
		for (const [name, fixture] of fixtures) checkReference(name, fixture);
	});

	it("a fixture without its reference line is refused", () => {
		const [name, fixture] = fixtures[0] as [string, Fixture];
		const { reference: _dropped, ...bare } = fixture;
		expect(() => checkReference(name, bare)).toThrow(/names no reference/);
		expect(() => checkReference(name, { ...fixture, reference: "written from memory" })).toThrow(
			/names no reference/,
		);
	});

	for (const [name, fixture] of fixtures) {
		it(`the mock's answer equals ${name}`, async () => {
			harness = await startHarness();
			if (fixture.expect.cut === true) {
				const reply = await harness.postUntilClosed(fixture.request.body);
				expect(reply.status).toBe(fixture.expect.status);
				expect(reply.ended).toBe(false);
				expect(withoutDigests(reply.events)).toEqual(fixture.expect.events);
				return;
			}
			const reply = await harness.post(fixture.request.body, {}, fixture.request.path);
			expect(reply.status).toBe(fixture.expect.status);
			for (const [header, value] of Object.entries(fixture.expect.headers)) {
				expect(reply.headers.get(header)).toBe(value);
			}
			if (fixture.expect.events !== undefined) {
				expect(withoutDigests(reply.events)).toEqual(fixture.expect.events);
			} else {
				expect(withoutDigests(JSON.parse(reply.text))).toEqual(fixture.expect.body);
			}
		});
	}
});
