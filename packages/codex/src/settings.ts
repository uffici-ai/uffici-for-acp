/**
 * The agent's harness settings on a Codex instance (#3431 requirements 10 to 14, 19):
 * the extra folders' checks and their re-resolution, the deny list, the session's
 * model and effort, and what the instance holds per key.
 *
 * An extra folder is reported by its SAVED index, never its path: nothing here returns
 * a path or a digest to the core.
 */

import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, normalize, resolve, sep } from "node:path";

import type {
	ChangedEntry,
	EntryReason,
	HarnessSession,
	SettingDeclaration,
	SettingEntryInForce,
	SettingInForce,
	SettingsInForce,
} from "@uffici-for-acp/core";

import manifest from "../uffici-plugin.json" with { type: "json" };
import {
	type CodexSettings,
	DEFAULT_MODEL_ID,
	DEFAULT_REASONING_EFFORT,
	INSTANCE_CONFIG,
	type InstancePlace,
	PROFILE_NAME,
	systemFilesystem,
	TMP_ROOTS,
	within,
} from "./config.ts";
import { type CatalogModel, modelEfforts, modelKnown } from "./model.ts";

/** The package manifest's own `denyRoots` (#3254): folders under the person's home. */
export const MANIFEST_DENY_ROOTS: readonly string[] =
	(manifest as { denyRoots?: string[] }).denyRoots ?? [];

/**
 * The fixed roots under the person's home every instance denies, for reading and writing
 * (Y21, #3673): the keys (`~/.ssh`, `~/.gnupg`), the cloud and cluster credentials
 * (`~/.aws`, `~/.kube`, `~/.docker`, `~/.config` with gcloud's), and every folder a program
 * that runs as the person outside the sandbox is read from — the companion's default install
 * (`~/.local/bin`), the user service units (`~/.config/systemd`, `~/.local/share/systemd`),
 * desktop autostart (`~/.config/autostart`) and macOS LaunchAgents. A folder holding one
 * (`~/.local`, `~/Library`) is refused too: the overlap check runs both ways.
 */
export const FIXED_HOME_DENY_ROOTS: readonly string[] = [
	"~/.ssh",
	"~/.gnupg",
	"~/.aws",
	"~/.kube",
	"~/.docker",
	"~/.config",
	"~/.local/bin",
	"~/.local/share/systemd",
	"~/Library/LaunchAgents",
];

/** The two path-list keys, and the access each gives. */
export const FOLDER_KEYS = {
	read: "sandbox.extraReadFolders",
	write: "sandbox.extraWriteFolders",
} as const;
export type FolderList = keyof typeof FOLDER_KEYS;

/** Requirement 19: whether `path` is, contains or lies inside one of `roots`. */
export function overlapsDenyRoot(path: string, roots: readonly string[]): boolean {
	const target = normalize(path);
	return roots.some((root) => {
		const normal = normalize(root);
		return within(target, normal) || within(normal, target);
	});
}

/** A `~/…` entry against the person's home; an absolute one as it is; anything else dropped. */
export function expandHome(entry: string, userHome: string): string | undefined {
	if (entry === "~") return userHome;
	if (entry.startsWith("~/")) return join(userHome, entry.slice(2));
	return isAbsolute(entry) ? resolve(entry) : undefined;
}

/**
 * Where a path really is, spelled as it is on disk. 🔴 Always `realpathSync.native`: the plain
 * form keeps the letter case as typed, and macOS ignores case, so `~/.SSH` would pass every
 * comparison with `~/.ssh` and still open it.
 */
function realOrSame(path: string): string {
	try {
		return realpathSync.native(path);
	} catch {
		return path;
	}
}

/**
 * Requirement 19's list on one home: the Uffici home, the instance home, the data
 * directory, the workspace, the temporary roots, `~/.ssh`, the manifest's `denyRoots`
 * and the machine's, each also by its real path.
 */
export function denyRootsFor(
	place: InstancePlace,
	userHome: string,
	machineDenyRoots: readonly string[] = [],
): string[] {
	const listed = [
		place.ufficiHome,
		place.instanceHome,
		place.dataDir,
		...(place.workspace === undefined ? [] : [place.workspace]),
		...TMP_ROOTS[place.system],
		...[...FIXED_HOME_DENY_ROOTS, ...MANIFEST_DENY_ROOTS, ...machineDenyRoots]
			.map((entry) => expandHome(entry, userHome))
			.filter((entry): entry is string => entry !== undefined),
	];
	return [...new Set(listed.flatMap((root) => [normalize(root), realOrSame(root)]))];
}

/** Whether `path` is a person's home: the OS user's, `/root`, or a child of `/Users` or `/home`. */
function isHomeFolder(path: string, userHome: string): boolean {
	return (
		path === normalize(userHome) ||
		path === "/root" ||
		dirname(path) === "/Users" ||
		dirname(path) === "/home"
	);
}

/** Whether the profile already rules on `path`, or `path` reaches a folder the profile denies. */
function collidesWithProfile(path: string, place: InstancePlace): boolean {
	const profile = (INSTANCE_CONFIG.permissions as Record<string, Record<string, unknown>>)[
		PROFILE_NAME
	] as Record<string, unknown>;
	const rows = Object.entries({
		...(profile.filesystem as Record<string, unknown>),
		...systemFilesystem(place),
	}).filter(([row]) => !row.startsWith(":"));
	return rows.some(
		([row, access]) =>
			path === row || (access === "deny" && (within(path, row) || within(row, path))),
	);
}

/** One saved entry's verdict, by its saved index. */
export type FolderVerdict =
	| { readonly index: number; readonly state: "in_force"; readonly resolved: string }
	| { readonly index: number; readonly state: "refused"; readonly reason: EntryReason };

export interface FolderVerdicts {
	readonly read: readonly FolderVerdict[];
	readonly write: readonly FolderVerdict[];
}

export interface FolderCheckOptions {
	readonly place: InstancePlace;
	readonly userHome: string;
	readonly machineDenyRoots?: readonly string[];
	/** Entries refused `moved` since the last apply, `<list>:<index>`: kept refused. */
	readonly moved?: ReadonlySet<string>;
}

function verdictFor(
	entry: string,
	index: number,
	roots: readonly string[],
	options: FolderCheckOptions,
): FolderVerdict {
	const refused = (reason: EntryReason): FolderVerdict => ({ index, state: "refused", reason });
	if (!isAbsolute(entry)) return refused("denied_root");
	let resolved: string;
	try {
		resolved = realpathSync.native(entry);
	} catch {
		return refused("missing");
	}
	try {
		if (!statSync(resolved).isDirectory()) return refused("not_a_folder");
	} catch {
		return refused("missing");
	}
	const normal = normalize(entry);
	for (const path of [normal, resolved]) {
		if (
			path === sep ||
			isHomeFolder(path, options.userHome) ||
			overlapsDenyRoot(path, roots) ||
			collidesWithProfile(path, options.place)
		) {
			return refused("denied_root");
		}
	}
	return { index, state: "in_force", resolved };
}

/**
 * Requirements 10 and 11: every extra folder of `settings` resolved and checked, in
 * order — `missing`, `not_a_folder`, `denied_root`, then `nested`: an entry that is,
 * contains or lies inside another entry of either list not refused for an earlier
 * reason, BOTH entries refused. An entry refused `moved` stays refused until the next
 * apply.
 */
export function checkExtraFolders(
	settings: CodexSettings,
	options: FolderCheckOptions,
): FolderVerdicts {
	const roots = denyRootsFor(options.place, options.userHome, options.machineDenyRoots);
	const listOf = (list: FolderList): FolderVerdict[] =>
		settings[FOLDER_KEYS[list]].map((entry, index) =>
			options.moved?.has(`${list}:${index}`) === true
				? { index, state: "refused", reason: "moved" }
				: verdictFor(entry, index, roots, options),
		);
	const first = { read: listOf("read"), write: listOf("write") };
	const accepted = (["read", "write"] as const).flatMap((list) =>
		first[list].flatMap((verdict) =>
			verdict.state === "in_force" ? [{ list, index: verdict.index, path: verdict.resolved }] : [],
		),
	);
	const nestIn = (list: FolderList): FolderVerdict[] =>
		first[list].map((verdict) => {
			if (verdict.state !== "in_force") return verdict;
			const overlaps = accepted.some(
				(other) =>
					(other.list !== list || other.index !== verdict.index) &&
					(within(verdict.resolved, other.path) || within(other.path, verdict.resolved)),
			);
			return overlaps ? { index: verdict.index, state: "refused", reason: "nested" } : verdict;
		});
	return { read: nestIn("read"), write: nestIn("write") };
}

/** The settings with only the accepted folders, each by its resolved path: what a start writes. */
export function withAcceptedFolders(
	settings: CodexSettings,
	verdicts: FolderVerdicts,
): CodexSettings {
	const accepted = (list: readonly FolderVerdict[]) =>
		list.flatMap((verdict) => (verdict.state === "in_force" ? [verdict.resolved] : []));
	return {
		...settings,
		[FOLDER_KEYS.read]: accepted(verdicts.read),
		[FOLDER_KEYS.write]: accepted(verdicts.write),
	};
}

/** One accepted folder found changed before a prompt: by its list and saved index, never a path. */
export interface ChangedFolder {
	readonly list: FolderList;
	readonly index: number;
	readonly reason: ChangedEntry["reason"];
}

/**
 * Requirement 12: before a prompt, each accepted folder resolved again. A folder now
 * missing, not a folder, or resolving elsewhere is answered with its reason; a move is
 * also kept (`<list>:<index>`) so the next start refuses it.
 */
export function recheckFolders(verdicts: FolderVerdicts): {
	readonly changed: readonly ChangedFolder[];
	readonly moved: readonly string[];
} {
	const changed: ChangedFolder[] = [];
	const moved: string[] = [];
	for (const list of ["read", "write"] as const) {
		for (const verdict of verdicts[list]) {
			if (verdict.state !== "in_force") continue;
			let now: string;
			try {
				now = realpathSync.native(verdict.resolved);
			} catch {
				changed.push({ list, index: verdict.index, reason: "missing" });
				continue;
			}
			let folder: boolean;
			try {
				folder = statSync(now).isDirectory();
			} catch {
				changed.push({ list, index: verdict.index, reason: "missing" });
				continue;
			}
			if (!folder) {
				changed.push({ list, index: verdict.index, reason: "not_a_folder" });
			} else if (now !== verdict.resolved) {
				changed.push({ list, index: verdict.index, reason: "moved" });
				moved.push(`${list}:${verdict.index}`);
			}
		}
	}
	return { changed, moved };
}

// ─── The session's model and effort (requirement 13) ───────────────────────

/** The ids #3290's `setting-effects-resumed` row recorded. */
export const MODEL_OPTION_ID = "model";
export const EFFORT_OPTION_ID = "reasoning_effort";

interface ConfigOption {
	readonly id: string;
	readonly currentValue?: unknown;
	readonly options?: unknown;
}

function configOptionsOf(value: unknown): ConfigOption[] {
	return Array.isArray(value)
		? value.filter(
				(option): option is ConfigOption =>
					typeof option === "object" && option !== null && typeof option.id === "string",
			)
		: [];
}

function offeredValues(option: ConfigOption | undefined): string[] | undefined {
	if (option === undefined || !Array.isArray(option.options)) return undefined;
	return option.options.flatMap((entry: unknown) => {
		if (typeof entry === "string") return [entry];
		if (typeof entry === "object" && entry !== null) {
			const value = (entry as { value?: unknown }).value;
			return typeof value === "string" ? [value] : [];
		}
		return [];
	});
}

function currentOf(options: readonly ConfigOption[], id: string): string | undefined {
	const value = options.find((option) => option.id === id)?.currentValue;
	return typeof value === "string" ? value : undefined;
}

/** What the last alignment found, per key: the core's report shape. */
export interface Alignment {
	readonly model: SettingInForce;
	readonly reasoningEffort: SettingInForce;
}

/**
 * The efforts a model takes: the live catalog's once one was read, else the table's
 * (#3605), narrowed by the session's offer when it names one.
 */
function effortsFor(
	model: string,
	offered: string[] | undefined,
	catalog: readonly CatalogModel[] | undefined,
): readonly string[] {
	const known = modelEfforts(model, catalog);
	return offered === undefined ? known : known.filter((effort) => offered.includes(effort));
}

/**
 * Requirement 13: sets the session's model, then its effort, to the settings in force
 * after EVERY open (a loaded or resumed session runs on the defaults), and reads both
 * back. A session offering no `model` option gets nothing sent. A model and an effort are
 * checked against the adapter's live catalog once one was read, never the manifest's fixed
 * list (#3605 requirement 10).
 */
export async function alignSessionOptions(
	session: HarnessSession,
	settings: CodexSettings,
	configuredModel: string,
	catalog?: readonly CatalogModel[],
): Promise<Alignment> {
	const before = configOptionsOf(session.modeState.configOptions);
	const modelOption = before.find((option) => option.id === MODEL_OPTION_ID);
	if (modelOption === undefined) {
		return {
			model: { state: "refused", reason: "not_offered", value: configuredModel },
			reasoningEffort: { state: "in_force", value: settings.reasoningEffort },
		};
	}
	const offeredModels = offeredValues(modelOption);
	const modelOffered =
		modelKnown(settings.model, catalog) &&
		(offeredModels === undefined || offeredModels.includes(settings.model));
	const model = modelOffered ? settings.model : DEFAULT_MODEL_ID;
	let after: ConfigOption[] = before;
	const set = async (configId: string, value: string): Promise<void> => {
		const answer = await session.send("session/set_config_option", { configId, value });
		const read =
			typeof answer === "object" && answer !== null
				? configOptionsOf((answer as { configOptions?: unknown }).configOptions)
				: [];
		after = read.length > 0 ? read : configOptionsOf(session.modeState.configOptions);
	};
	await set(MODEL_OPTION_ID, model);
	const effortOption = after.find((option) => option.id === EFFORT_OPTION_ID);
	const efforts = effortsFor(model, offeredValues(effortOption), catalog);
	const effortTaken = efforts.includes(settings.reasoningEffort);
	const effort = effortTaken
		? settings.reasoningEffort
		: efforts.includes(DEFAULT_REASONING_EFFORT)
			? DEFAULT_REASONING_EFFORT
			: undefined;
	if (effort !== undefined && effortOption !== undefined) await set(EFFORT_OPTION_ID, effort);
	const modelNow = currentOf(after, MODEL_OPTION_ID) ?? model;
	const effortNow = currentOf(after, EFFORT_OPTION_ID) ?? effort ?? settings.reasoningEffort;
	const modelState: SettingInForce =
		modelNow !== model
			? { state: "refused", reason: "no_effect", value: modelNow }
			: modelOffered
				? { state: "in_force", value: modelNow }
				: { state: "refused", reason: "not_offered", value: modelNow };
	const effortState: SettingInForce =
		effort !== undefined && effortNow !== effort
			? { state: "refused", reason: "no_effect", value: effortNow }
			: effortTaken
				? { state: "in_force", value: effortNow }
				: { state: "refused", reason: "not_offered", value: effortNow };
	return { model: modelState, reasoningEffort: effortState };
}

// ─── What the instance holds (requirement 14) ──────────────────────────────

function entriesOf(verdicts: readonly FolderVerdict[]): SettingEntryInForce[] {
	return verdicts.map((verdict) =>
		verdict.state === "in_force"
			? { index: verdict.index, state: "in_force" }
			: { index: verdict.index, state: "refused", reason: verdict.reason },
	);
}

function folderKey(verdicts: readonly FolderVerdict[]): SettingInForce {
	const entries = entriesOf(verdicts);
	return entries.some((entry) => entry.state === "refused")
		? { state: "refused", reason: "entry_refused", entries }
		: { state: "in_force", entries };
}

/** The package's answer per key: concrete values, entries by index, never a path. */
export function codexSettingsInForce(
	settings: CodexSettings,
	verdicts: FolderVerdicts,
	alignment: Alignment | undefined,
	configuredModel: { readonly id: string; readonly fellBack: boolean },
): SettingsInForce {
	const model: SettingInForce =
		alignment?.model ??
		(configuredModel.fellBack
			? { state: "refused", reason: "not_offered", value: configuredModel.id }
			: { state: "in_force", value: configuredModel.id });
	const reasoningEffort: SettingInForce = alignment?.reasoningEffort ?? {
		state: "in_force",
		value: settings.reasoningEffort,
	};
	return {
		revision: 0,
		keys: {
			model,
			reasoningEffort,
			"tools.webSearch": { state: "in_force", value: settings["tools.webSearch"] },
			"sandbox.network": { state: "in_force", value: settings["sandbox.network"] },
			[FOLDER_KEYS.read]: folderKey(verdicts.read),
			[FOLDER_KEYS.write]: folderKey(verdicts.write),
			approvals: { state: "in_force", value: settings.approvals },
		},
	};
}

/** The person's home, for `~/` entries: the operating system's, unless a test names one. */
export function userHomeOf(override: string | undefined): string {
	return override ?? homedir();
}

/**
 * The keys whose values come from the adapter's live catalog (#3605 requirement 10): any
 * value of this shape reaches the package, which checks it against the catalog it read
 * (`not_offered` otherwise); the manifest's list is the fallback until one was read.
 */
const CATALOG_VALUE_PATTERNS: Readonly<Record<string, RegExp>> = {
	model: /^[A-Za-z0-9._:-]{1,64}$/,
	reasoningEffort: /^[a-z]{1,16}$/,
};

/** The manifest's own `settings` declaration: what the core checks a block against. */
export const SETTINGS_DECLARATION: readonly SettingDeclaration[] = (
	manifest as { settings: SettingDeclaration[] }
).settings.map((declaration) => {
	const pattern = CATALOG_VALUE_PATTERNS[declaration.key];
	return pattern === undefined ? declaration : { ...declaration, valuePattern: pattern };
});
