/**
 * The sign-in state (#3387 requirement 10): what the adapter answered, and a completed
 * sign-in step — never a sign-in file's content.
 */

import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HarnessSession, TurnOutcome } from "@uffici-for-acp/core";
import { describe, expect, it } from "vitest";

import { FIXED_MODE } from "../src/config.ts";
import { homePaths } from "../src/home.ts";
import { createCodexPackage } from "../src/index.ts";
import {
	REFUSAL_HOLD_MS,
	readSignInRecord,
	SIGN_IN_RECORD_FILE,
	SignInTracker,
	writeSignInRecord,
} from "../src/sign-in-state.ts";
import { SIGN_IN_FILE } from "../src/sign-out.ts";
import { makeRig, rigOptions } from "./support/plugin-dir.ts";

const AUTH_REQUIRED: TurnOutcome = { error: { code: -32000, message: "Authentication required" } };

function session(): HarnessSession {
	return {
		sessionId: "s",
		modeState: { modes: { currentModeId: FIXED_MODE }, configOptions: [] },
		send: async () => null,
	};
}

describe("SignInTracker", () => {
	it("🔴 is unknown until an open is answered, signed in once one opens, not signed in on 'auth required'", () => {
		const dataDir = mkdtempSync(join(tmpdir(), "sign-in-"));
		let now = 1_000;
		const tracker = new SignInTracker(() => now);
		expect(tracker.state(dataDir)).toBe("unknown");
		tracker.refused();
		expect(tracker.state(dataDir)).toBe("not_signed_in");
		tracker.opened(dataDir);
		expect(tracker.state(dataDir)).toBe("signed_in");
		expect(readSignInRecord(dataDir)).toEqual({
			signedInBefore: true,
			lastAnswer: "signed_in",
			lastAnswerAt: new Date(1_000).toISOString(),
		});
		now = 5_000;
		tracker.refused();
		// A step completed before the state turned settles nothing.
		writeSignInRecord(dataDir, {
			signedInBefore: true,
			signInCompletedAt: new Date(4_000).toISOString(),
		});
		expect(tracker.state(dataDir)).toBe("not_signed_in");
		// One completed after it: back to unknown, for the next open to settle.
		writeSignInRecord(dataDir, {
			signedInBefore: true,
			signInCompletedAt: new Date(6_000).toISOString(),
		});
		expect(tracker.state(dataDir)).toBe("unknown");
	});

	it("writes the record once, keeps what the step wrote, and reads a malformed record as empty", () => {
		const dataDir = mkdtempSync(join(tmpdir(), "sign-in-"));
		writeSignInRecord(dataDir, { signInCompletedAt: "2026-12-01T00:00:00Z" });
		let now = Date.parse("2026-12-02T00:00:00Z");
		const tracker = new SignInTracker(() => now);
		tracker.opened(dataDir);
		const first = {
			signedInBefore: true,
			signInCompletedAt: "2026-12-01T00:00:00Z",
			lastAnswer: "signed_in",
			lastAnswerAt: "2026-12-02T00:00:00.000Z",
		};
		expect(readSignInRecord(dataDir)).toEqual(first);
		// #3636: an open with the same answer writes nothing; a change of answer is written.
		now += 60_000;
		tracker.opened(dataDir);
		expect(readSignInRecord(dataDir)).toEqual(first);
		tracker.refused(dataDir);
		expect(readSignInRecord(dataDir)).toEqual({
			...first,
			lastAnswer: "not_signed_in",
			lastAnswerAt: "2026-12-02T00:01:00.000Z",
		});
		now += 60_000;
		tracker.refused(dataDir);
		expect(readSignInRecord(dataDir).lastAnswerAt).toBe("2026-12-02T00:01:00.000Z");
		new SignInTracker().opened(undefined);
		for (const body of [
			"[]",
			"not json",
			JSON.stringify({ signedInBefore: "yes", signInCompletedAt: 3 }),
			JSON.stringify({ lastAnswer: "maybe", lastAnswerAt: "2026-12-01T00:00:00Z" }),
			JSON.stringify({ lastAnswer: "signed_in" }),
		]) {
			writeFileSync(join(dataDir, SIGN_IN_RECORD_FILE), body);
			expect(readSignInRecord(dataDir)).toEqual({});
		}
		// A data directory that cannot hold the record costs only the record.
		const blocked = join(dataDir, "a-file");
		writeFileSync(blocked, "");
		writeSignInRecord(join(blocked, "below"), { signedInBefore: true });
		expect(existsSync(join(blocked, "below"))).toBe(false);
	});
});

describe("the package's signInState", () => {
	it("🔴 answers from the adapter's own answers: a refused open, then a session that opened", async () => {
		const rig = await makeRig();
		mkdirSync(rig.instance.dataDir, { recursive: true });
		const pkg = createCodexPackage(rigOptions(rig));
		expect(await pkg.signInState(rig.instance)).toBe("unknown");
		expect(pkg.classifyFailure(AUTH_REQUIRED)).toBe("not_signed_in");
		expect(await pkg.signInState(rig.instance)).toBe("not_signed_in");
		await pkg.confirmMode(session());
		expect(await pkg.signInState(rig.instance)).toBe("signed_in");
	});

	it("🔴 lets a start through again one pass after a refusal, so a sign-in made by hand is found with no restart", async () => {
		const rig = await makeRig();
		let now = 10_000;
		const pkg = createCodexPackage({ ...rigOptions(rig), now: () => now });
		pkg.classifyFailure(AUTH_REQUIRED);
		expect(await pkg.signInState(rig.instance)).toBe("not_signed_in");
		now += REFUSAL_HOLD_MS - 1;
		expect(await pkg.signInState(rig.instance)).toBe("not_signed_in");
		now += 1;
		// No longer `not_signed_in`: the core's next start reaches the adapter, whose open settles it.
		expect(await pkg.signInState(rig.instance)).toBe("unknown");
	});

	it("never takes a sign-in file for a sign-in: a fresh instance holding one is still unknown", async () => {
		const rig = await makeRig();
		const pkg = createCodexPackage(rigOptions(rig));
		await pkg.layoutHome(rig.instance);
		writeFileSync(join(homePaths(rig.instance).codexHome, SIGN_IN_FILE), "{}");
		expect(await pkg.signInState(rig.instance)).toBe("unknown");
	});
});
