/**
 * The reconcile pass (#3427), over the scripted adapter and a stand-in companion: a
 * purged or left conversation's session is closed and removed (only once `removeSession`
 * resolved), then its folder by the companion, then its record; trashed closes and keeps;
 * unknown keeps everything; the core never sends `session/delete`.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { reconcileDoctorLines } from "../src/doctor/reconcile-lines.ts";
import {
	LEFT_LINE,
	LEFT_REMOVED_FILE,
	RECONCILE_FEATURE,
	RECONCILE_FILE,
	Reconciler,
	readReconcileFile,
	STATUS_PAGE,
	UNKNOWN_REPORT_MS,
} from "../src/sessions/reconcile.ts";
import { AcpRig, type AcpRigOptions, until } from "./support/acp-rig.ts";
import { ALL_FEATURES } from "./support/client-rig.ts";

const A = "0b6c2f4e-8a1d-4c3b-9e7f-2a5d6c8e1f30";
const B = "7d2e9a41-3c5b-4f86-a1d0-9e8c7b6a5f43";

let rig: AcpRig | undefined;
afterEach(async () => {
	vi.restoreAllMocks();
	await rig?.stop();
	rig = undefined;
});

interface Companion {
	statuses: Record<string, string>;
	refuseStatuses: boolean;
	folderAnswer: Record<string, unknown>;
	asked: string[][];
	removed: string[];
	/** The companion's workspace: a removed folder leaves it, as the companion's would. */
	workspace: string;
	/** Milliseconds added to the pass's clock. */
	skew: number;
}

/** A working folder for the conversation, as the companion makes one. */
function folder(companion: Companion, id: string): string {
	const path = join(companion.workspace, "conversations", id);
	mkdirSync(path, { recursive: true });
	return path;
}

async function start(
	options: AcpRigOptions & { features?: readonly string[] } = {},
): Promise<{ rig: AcpRig; companion: Companion; reconciler: Reconciler; dataDir: string }> {
	const companion: Companion = {
		statuses: {},
		refuseStatuses: false,
		folderAnswer: { removed: true },
		asked: [],
		removed: [],
		workspace: mkdtempSync(join(tmpdir(), "reconcile-workspace-")),
		skew: 0,
	};
	const holder: { reconciler?: Reconciler } = {};
	const current = await AcpRig.start({
		features: [...ALL_FEATURES, RECONCILE_FEATURE],
		runner: { takeLeftLine: (id: string) => holder.reconciler?.takeLeftLine(id) },
		...options,
		payloadFor: (op, payload) => {
			if (op === "conversations.status") {
				const ids = (payload as { conversationIds: string[] }).conversationIds;
				companion.asked.push(ids);
				return {
					statuses: Object.fromEntries(ids.map((id) => [id, companion.statuses[id] ?? "unknown"])),
				};
			}
			if (op === "files.remove_folder") {
				const id = (payload as { conversationId: string }).conversationId;
				if (companion.folderAnswer.removed === true) {
					companion.removed.push(id);
					rmSync(join(companion.workspace, "conversations", id), { recursive: true, force: true });
				}
				return companion.folderAnswer;
			}
			return options.payloadFor?.(op, payload);
		},
		errorFor: (op, payload) =>
			op === "conversations.status" && companion.refuseStatuses
				? { class: "upstream_failed", instruction: "no answer" }
				: options.errorFor?.(op, payload),
	});
	rig = current;
	const dataDir = current.wire.standIn.env().UFFICI_PLUGIN_DATA as string;
	const reconciler = new Reconciler({
		wire: current.wire.client,
		store: current.store,
		sessions: current.client,
		dataDir,
		hasOpenRequest: (id) => current.runner.hasOpenRequest(id),
		workspace: () => companion.workspace,
		now: () => Date.now() + companion.skew,
	});
	holder.reconciler = reconciler;
	return { rig: current, companion, reconciler, dataDir };
}

async function converse(
	current: AcpRig,
	requestId: string,
	conversationId: string,
): Promise<string> {
	await current.brief(requestId, { conversationId });
	await current.closed(requestId);
	return current.store.get(conversationId)?.sessionId as string;
}

describe("the reconcile pass", () => {
	it.each(["purged", "left"])(
		"%s: closes the session, removes it, then the folder by the companion, then the record — never session/delete",
		async (status) => {
			const removedSessions: string[] = [];
			const {
				rig: current,
				companion,
				reconciler,
				dataDir,
			} = await start({
				pkg: { removeSession: async (id) => void removedSessions.push(id) },
			});
			const sessionA = await converse(current, "r1", A);
			const sessionB = await converse(current, "r2", B);
			companion.statuses[A] = status;
			companion.statuses[B] = "live";
			const restart = vi.spyOn(current.client, "restartAdapter");
			await reconciler.pass();
			expect(removedSessions).toEqual([sessionA]);
			expect(restart).toHaveBeenCalled();
			expect(companion.removed).toEqual([A]);
			expect(current.store.get(A)).toBeUndefined();
			expect(current.store.owed()).toEqual([]);
			expect(current.store.get(B)?.sessionId).toBe(sessionB);
			expect(readReconcileFile(dataDir).departing).toEqual({});
			expect(current.agent.calls("session/delete")).toHaveLength(0);
			const closed = current.agent
				.calls("session/close")
				.map((call) => (call.params as { sessionId: string }).sessionId);
			expect(closed).not.toContain(sessionB);
			const line = current.logs.find((entry) => entry[1] === "reconcile.removed");
			expect(line?.[2]).toEqual({
				event: "reconcile.removed",
				conversationId: A,
				status,
				sessionStore: true,
				folder: true,
				entry: true,
			});
			expect(existsSync(join(dataDir, LEFT_REMOVED_FILE))).toBe(status === "left");
		},
	);

	it("🔴 after a whole-store removal, a folder whose entry was forgotten still leaves when its conversation is purged", async () => {
		const {
			rig: current,
			companion,
			reconciler,
		} = await start({
			pkg: { removeSession: async () => "store" as const },
		});
		await converse(current, "r1", A);
		await converse(current, "r2", B);
		folder(companion, A);
		const folderB = folder(companion, B);
		companion.statuses[A] = "purged";
		companion.statuses[B] = "live";
		await reconciler.pass();
		expect(current.store.all()).toEqual([]);
		expect(existsSync(folderB)).toBe(true);
		// B is purged later; nothing here holds an entry for it any more.
		companion.statuses[B] = "purged";
		await reconciler.pass();
		expect(companion.asked.at(-1)).toContain(B);
		expect(companion.removed).toEqual([A, B]);
		expect(existsSync(folderB)).toBe(false);
	});

	it("a folder counts as an orphan only once Uffici has answered unknown for it past the window, never a live one", async () => {
		const { companion, reconciler, dataDir } = await start();
		folder(companion, A);
		folder(companion, B);
		companion.statuses[A] = "live";
		await reconciler.pass();
		// B is unknown, but not yet for 30 days; A is live.
		expect(readReconcileFile(dataDir).lastPass?.orphanFolders).toBe(0);
		companion.skew = UNKNOWN_REPORT_MS + 1;
		await reconciler.pass();
		expect(readReconcileFile(dataDir).lastPass?.orphanFolders).toBe(1);
		expect(companion.removed).toEqual([]);
	});

	it("drops a first-unknown date the pass no longer asks about", async () => {
		const { rig: current, reconciler, dataDir } = await start();
		await converse(current, "r1", A);
		await reconciler.pass();
		expect(Object.keys(readReconcileFile(dataDir).unknownSince)).toEqual([A]);
		current.store.delete(A);
		await reconciler.pass();
		expect(readReconcileFile(dataDir).unknownSince).toEqual({});
	});

	it("removes several departing conversations' sessions in ONE restart", async () => {
		const C = "3e1f5a7c-2b4d-4c6e-8f0a-1b3d5e7f9a2c";
		const removedSessions: string[] = [];
		const {
			rig: current,
			companion,
			reconciler,
		} = await start({
			pkg: { removeSession: async (id) => void removedSessions.push(id) },
		});
		const sessions = [
			await converse(current, "r1", A),
			await converse(current, "r2", B),
			await converse(current, "r3", C),
		];
		for (const id of [A, B, C]) companion.statuses[id] = "purged";
		const restart = vi.spyOn(current.client, "restartAdapter");
		await reconciler.pass();
		expect(restart).toHaveBeenCalledTimes(1);
		expect([...removedSessions].sort()).toEqual([...sessions].sort());
		expect([...companion.removed].sort()).toEqual([A, B, C].sort());
		expect(current.store.all()).toEqual([]);
	});

	it("trashed: closes the session and keeps the entry and the folder", async () => {
		const { rig: current, companion, reconciler } = await start();
		const session = await converse(current, "r1", A);
		companion.statuses[A] = "trashed";
		await reconciler.pass();
		expect(current.store.get(A)?.sessionId).toBe(session);
		expect(companion.removed).toEqual([]);
		expect(current.agent.calls("session/delete")).toHaveLength(0);
	});

	it.each(["purged", "left", "trashed"])(
		"%s: closes an open session nobody prompted, which has no entry",
		async (status) => {
			const alignSession = vi.fn(async () => undefined);
			const { rig: current, companion, reconciler } = await start({ pkg: { alignSession } });
			folder(companion, A);
			// r1 waits for its opener, and is stopped there.
			current.openers.set("r1", undefined);
			await current.brief("r1", { conversationId: A });
			await until(() => current.ack("r1").length === 1);
			// The ack comes before the session opens.
			await until(() => alignSession.mock.calls.length === 1);
			current.wire.standIn.send({ v: 1, type: "cancel", requestId: "r1", reason: "stopped" });
			await until(() => current.closedLine("r1") !== undefined);
			expect(current.store.all()).toEqual([]);
			expect(current.agent.calls("session/close")).toHaveLength(0);
			companion.statuses[A] = status;
			await reconciler.pass();
			expect(current.agent.calls("session/close")).toHaveLength(1);
			expect(companion.removed).toEqual(status === "trashed" ? [] : [A]);
		},
	);

	it("unknown, or no answer: removes nothing and remembers when it was first unknown", async () => {
		const { rig: current, companion, reconciler, dataDir } = await start();
		const session = await converse(current, "r1", A);
		await reconciler.pass();
		companion.refuseStatuses = true;
		companion.statuses[A] = "purged";
		await reconciler.pass();
		expect(current.store.get(A)?.sessionId).toBe(session);
		expect(companion.removed).toEqual([]);
		const record = readReconcileFile(dataDir);
		expect(Object.keys(record.unknownSince)).toEqual([A]);
		expect(record.lastPass).toMatchObject({ reconcile: true, answered: false });
	});

	it("never removes while a request of that conversation is open", async () => {
		const { rig: current, companion, dataDir } = await start();
		await converse(current, "r1", A);
		companion.statuses[A] = "purged";
		const reconciler = new Reconciler({
			wire: current.wire.client,
			store: current.store,
			sessions: current.client,
			dataDir,
			hasOpenRequest: () => true,
			workspace: () => undefined,
		});
		await reconciler.pass();
		expect(current.store.get(A)).toBeDefined();
		expect(companion.removed).toEqual([]);
	});

	it("keeps the folder and the record when removeSession fails, and the next pass finishes", async () => {
		let fail = true;
		const {
			rig: current,
			companion,
			reconciler,
			dataDir,
		} = await start({
			pkg: {
				removeSession: async () => {
					if (fail) throw new Error("cannot");
				},
			},
		});
		const session = await converse(current, "r1", A);
		companion.statuses[A] = "left";
		await reconciler.pass();
		// 🔴 The close answered; the removal did not: the folder stays, the record stays.
		expect(companion.removed).toEqual([]);
		expect(current.store.owed()).toEqual([session]);
		expect(readReconcileFile(dataDir).departing[A]).toEqual({ status: "left", sessionId: session });
		// The entry serves no brief: the next one opens a new session.
		await current.brief("r2", { conversationId: A });
		await current.closed("r2");
		expect(current.ack("r2")[0]).toMatchObject({ session: "fresh" });
		fail = false;
		companion.statuses[A] = "left";
		const removedBefore = companion.removed.length;
		await reconciler.pass();
		expect(companion.removed.length).toBe(removedBefore + 1);
		expect(readReconcileFile(dataDir).departing).toEqual({});
	});

	it("keeps the record when the companion does not remove the folder, and drops it once the conversation is live again", async () => {
		const { rig: current, companion, reconciler, dataDir } = await start();
		await converse(current, "r1", A);
		companion.statuses[A] = "left";
		companion.folderAnswer = { removed: false, reason: "unavailable" };
		await reconciler.pass();
		expect(readReconcileFile(dataDir).departing[A]?.status).toBe("left");
		expect(current.logs.find((entry) => entry[1] === "reconcile.folder_kept")?.[2]).toEqual({
			event: "reconcile.folder_kept",
			conversationId: A,
			status: "left",
			reason: "unavailable",
		});
		companion.statuses[A] = "live";
		await reconciler.pass();
		expect(readReconcileFile(dataDir).departing).toEqual({});
	});

	it("a whole-store removal drops every entry, so the other conversations reopen fresh", async () => {
		const {
			rig: current,
			companion,
			reconciler,
		} = await start({
			pkg: { removeSession: async () => "store" as const },
		});
		await converse(current, "r1", A);
		await converse(current, "r2", B);
		companion.statuses[A] = "purged";
		companion.statuses[B] = "live";
		await reconciler.pass();
		expect(current.store.all()).toEqual([]);
		expect(current.store.owed()).toEqual([]);
		await current.brief("r3", { conversationId: B });
		await current.closed("r3");
		expect(current.ack("r3")[0]).toMatchObject({ session: "fresh" });
		// No resume was attempted, so nothing new is owed: the new store is not removed.
		expect(current.store.owed()).toEqual([]);
		expect(current.agent.calls("session/delete")).toHaveLength(0);
	});

	it("asks in pages of 200, and never on a companion that did not announce reconcile", async () => {
		const { rig: current, companion, reconciler, dataDir } = await start();
		for (let i = 0; i < STATUS_PAGE + 1; i++) {
			current.store.set(`${i.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`, `s${i}`);
		}
		await reconciler.pass();
		expect(companion.asked.map((page) => page.length)).toEqual([STATUS_PAGE, 1]);
		await rig?.stop();
		const quiet = await start({ features: [...ALL_FEATURES] });
		await quiet.reconciler.pass();
		expect(quiet.companion.asked).toEqual([]);
		expect(readReconcileFile(quiet.dataDir).lastPass).toMatchObject({ reconcile: false });
		expect(dataDir).not.toBe(quiet.dataDir);
	});

	it("tells the next brief after a left removal, once, on its prompt", async () => {
		const { rig: current, companion, reconciler } = await start();
		await converse(current, "r1", A);
		companion.statuses[A] = "left";
		await reconciler.pass();
		const prompts = () =>
			current.agent.calls("session/prompt").map((call) => JSON.stringify(call.params));
		await converse(current, "r2", A);
		await converse(current, "r3", A);
		const [, second, third] = prompts();
		expect(second).toContain(LEFT_LINE);
		expect(third).not.toContain(LEFT_LINE);
		expect(prompts()[0]).not.toContain(LEFT_LINE);
		expect(reconciler.takeLeftLine(A)).toBeUndefined();
	});
});

describe("the reconcile doctor lines", () => {
	it("passes on a fresh data directory and fails each line with what to do next", async () => {
		const { rig: current, companion, reconciler, dataDir } = await start();
		const at = { home: "/h", dataDir, machine: {} };
		const lines = reconcileDoctorLines(() => Date.now() + UNKNOWN_REPORT_MS + 1);
		const run = async () =>
			Object.fromEntries(
				await Promise.all(lines.map(async (line) => [line.id, await line.run(at)])),
			);
		let results = await run();
		expect(results.reconcile).toEqual({ ok: true, text: "reconcile: no pass yet" });
		expect(results.sessions.ok).toBe(true);
		await converse(current, "r1", A);
		companion.refuseStatuses = true;
		await reconciler.pass();
		results = await run();
		expect(results.sessions.text).toBe("sessions: 1 held");
		expect(results.reconcile.ok).toBe(false);
		expect(results.reconcile.text).toMatch(/tried again/);
		expect(results.unknown_entries.ok).toBe(false);
		expect(results.unknown_entries.text).toMatch(/30 days/);
		expect(results.orphan_folders).toEqual({ ok: true, text: "orphan_folders: none" });
		const raw = JSON.parse(readFileSync(join(dataDir, RECONCILE_FILE), "utf8"));
		raw.lastPass = { ...raw.lastPass, reconcile: false, orphanFolders: 2 };
		const { writeFileSync } = await import("node:fs");
		writeFileSync(join(dataDir, RECONCILE_FILE), JSON.stringify(raw));
		results = await run();
		expect(results.reconcile.text).toMatch(/uffici upgrade/);
		expect(results.orphan_folders.ok).toBe(false);
		expect(results.orphan_folders.text).toMatch(/never removed automatically/);
		companion.refuseStatuses = false;
		companion.statuses[A] = "live";
		await reconciler.pass();
		results = await run();
		expect(results.reconcile.ok).toBe(true);
		expect(results.unknown_entries.ok).toBe(true);
	});
});
