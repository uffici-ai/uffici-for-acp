/**
 * The doctor lines of the reconcile pass (#3427): the sessions held, the working folders
 * no session holds whose conversations Uffici has not recognized for 30 days (counted at
 * the last pass), the sessions held for such conversations, and whether
 * the companion reconciles at all. Read from the data directory, never asked of Uffici.
 */

import type { Instance } from "../harness-package.ts";
import { readReconcileFile, UNKNOWN_REPORT_MS } from "../sessions/reconcile.ts";
import { SessionStore } from "../sessions/store.ts";
import type { DoctorLine } from "./lines.ts";

function sessionsHeld(instance: Instance): number {
	try {
		return new SessionStore(instance.dataDir).all().length;
	} catch {
		return 0;
	}
}

function heldIds(instance: Instance): Set<string> {
	try {
		return new Set(new SessionStore(instance.dataDir).all().map(([id]) => id));
	} catch {
		return new Set();
	}
}

/** The four lines, in the order they print. `now` is the wall clock (tests seed it). */
export function reconcileDoctorLines(now: () => number = Date.now): readonly DoctorLine[] {
	return [
		{
			id: "sessions",
			run: async (instance) => ({ ok: true, text: `sessions: ${sessionsHeld(instance)} held` }),
		},
		{
			id: "orphan_folders",
			run: async (instance) => {
				const count = readReconcileFile(instance.dataDir).lastPass?.orphanFolders ?? 0;
				return count === 0
					? { ok: true, text: "orphan_folders: none" }
					: {
							ok: false,
							text: `orphan_folders: at the last pass, ${count} working folder(s) held no session here and Uffici had not recognized their conversations for 30 days; they are never removed automatically — check them under the workspace's conversations folder and delete any you no longer need`,
						};
			},
		},
		{
			id: "unknown_entries",
			run: async (instance) => {
				// The sessions held here; a folder with none is `orphan_folders`' to count.
				const held = heldIds(instance);
				const since = Object.entries(readReconcileFile(instance.dataDir).unknownSince);
				const count = since.filter(
					([id, at]) => held.has(id) && now() - Date.parse(at) >= UNKNOWN_REPORT_MS,
				).length;
				return count === 0
					? { ok: true, text: "unknown_entries: none" }
					: {
							ok: false,
							text: `unknown_entries: Uffici has not recognized ${count} conversation(s) for 30 days; nothing of them is removed — if the agent no longer needs them, delete their folders under the workspace's conversations folder yourself`,
						};
			},
		},
		{
			id: "reconcile",
			run: async (instance) => {
				const last = readReconcileFile(instance.dataDir).lastPass;
				if (last === undefined) return { ok: true, text: "reconcile: no pass yet" };
				if (!last.reconcile) {
					return {
						ok: false,
						text: "reconcile: this companion does not remove deleted conversations' sessions and folders — run `uffici upgrade`",
					};
				}
				return last.answered
					? { ok: true, text: `reconcile: last pass ${last.at}` }
					: {
							ok: false,
							text: `reconcile: Uffici did not answer the last pass (${last.at}); nothing was removed, and it is tried again within six hours — check the connection with \`uffici doctor\``,
						};
			},
		},
	];
}
