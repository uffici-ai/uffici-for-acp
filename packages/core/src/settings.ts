/**
 * The agent's harness settings on the machine (#3431): received from the companion,
 * checked against the package's OWN manifest declaration, kept, applied between
 * answers through the core's one restart, and reported per key.
 *
 * Generic over the declaration's types (#3254): the core names no setting. A key the
 * declaration does not name is reported `unknown_key` and applied nowhere; a declared
 * key absent from a block takes its declared default and is `in_force`; a declared key
 * `null` or invalid takes its default and is `refused`, reason `invalid`.
 *
 * Revisions (X19, Y12, Y13, Z6): the held revision is the highest revision of a block
 * from the companion THIS process applied, in memory only. `settings.json` in the data
 * directory is the saved block as received, read only at boot, and written only by
 * {@link HarnessSettingsState.persistKept}.
 *
 * Nothing here logs a value or a path: keys, revisions, counts and closed codes only.
 */

import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { StartResult } from "./acp/lifecycle.ts";
import type {
	HarnessPackage,
	Instance,
	SettingDeclaration,
	SettingInForce,
	SettingReason,
	Settings,
	SettingsInForce,
} from "./harness-package.ts";
import { type LocalPolicy, policyAllows, readLocalPolicy } from "./local-policy.ts";
import type { LogShipper } from "./log/shipper.ts";
import type { Clock } from "./wire/client.ts";

export type { SettingDeclaration };

// ─── The declaration ────────────────────────────────────────────────────────

/** #3254 requirement 45: a path list holds at most 8 entries. */
export const PATH_LIST_MAX_ITEMS = 8;
/** #3254 requirement 45: an entry is at most 512 bytes. */
export const PATH_ENTRY_MAX_BYTES = 512;

/** The file in the data directory holding the saved block. */
export const SETTINGS_FILE = "settings.json";

/** The command that removes the kept settings: named by the stale-revision line. */
export const RESET_SETTINGS_COMMAND = "uffici doctor --reset-settings";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validValue(declaration: SettingDeclaration, value: unknown): boolean {
	if (declaration.type === "enum") {
		if (typeof value !== "string") return false;
		return declaration.valuePattern !== undefined
			? declaration.valuePattern.test(value)
			: (declaration.values ?? []).includes(value);
	}
	if (declaration.type === "pathList") {
		const max = Math.min(declaration.maxItems ?? PATH_LIST_MAX_ITEMS, PATH_LIST_MAX_ITEMS);
		return (
			Array.isArray(value) &&
			value.length <= max &&
			value.every(
				(entry) =>
					typeof entry === "string" &&
					entry.startsWith("/") &&
					Buffer.byteLength(entry) <= PATH_ENTRY_MAX_BYTES,
			)
		);
	}
	return JSON.stringify(value) === JSON.stringify(declaration.default);
}

/** A block checked against a declaration. */
export interface ValidatedSettings {
	/** Every declared key, each a concrete value: the block's, or the default. */
	readonly settings: Settings;
	/** Declared keys the block named with a value the declaration refuses (`null` included). */
	readonly invalid: readonly string[];
	/** Declared keys whose valid value this machine's local policy refuses (#3687). */
	readonly capped: readonly string[];
	/** Keys of the block the declaration does not name. */
	readonly unknown: readonly string[];
}

/**
 * Requirement 2: a block against the package's own declaration, generically, and then
 * against the machine's local policy (#3687): a value above it runs as the default.
 */
export function validateSettings(
	declaration: readonly SettingDeclaration[],
	block: Readonly<Record<string, unknown>>,
	policy: LocalPolicy = { state: "none" },
): ValidatedSettings {
	const settings: Record<string, unknown> = {};
	const invalid: string[] = [];
	const capped: string[] = [];
	for (const entry of declaration) {
		if (!Object.hasOwn(block, entry.key)) {
			settings[entry.key] = entry.default;
			continue;
		}
		const value = block[entry.key];
		if (!validValue(entry, value)) {
			settings[entry.key] = entry.default;
			invalid.push(entry.key);
		} else if (!policyAllows(policy, entry, value)) {
			settings[entry.key] = entry.default;
			capped.push(entry.key);
		} else {
			settings[entry.key] = value;
		}
	}
	const declared = new Set(declaration.map((entry) => entry.key));
	const unknown = Object.keys(block)
		.filter((key) => !declared.has(key))
		.sort();
	return { settings, invalid: invalid.sort(), capped: capped.sort(), unknown };
}

/** The declaration's defaults: every key at its default. */
export function defaultSettings(declaration: readonly SettingDeclaration[]): Settings {
	return validateSettings(declaration, {}).settings;
}

/** Whether two settings objects hold the same values (key order ignored). */
export function sameSettings(a: Settings, b: Settings): boolean {
	const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
	for (const key of keys) {
		if (JSON.stringify(a[key]) !== JSON.stringify(b[key])) return false;
	}
	return true;
}

/** The declared keys whose values differ between `a` and `b`, sorted. */
export function changedKeys(
	declaration: readonly SettingDeclaration[],
	a: Settings,
	b: Settings,
): string[] {
	return declaration
		.map((entry) => entry.key)
		.filter((key) => JSON.stringify(a[key]) !== JSON.stringify(b[key]))
		.sort();
}

// ─── The block ──────────────────────────────────────────────────────────────

/** A settings block as the companion carries it (#3433). */
export interface SettingsBlock {
	readonly agentId: string;
	readonly organizationId: string;
	readonly revision: number;
	readonly settings: Readonly<Record<string, unknown>>;
}

/** Requirement 1: a block's shape, or why it is ignored. */
export function readBlock(
	value: unknown,
): { readonly block: SettingsBlock } | { readonly refused: "not_an_object" | "bad_revision" } {
	if (!isRecord(value) || !isRecord(value.settings)) return { refused: "not_an_object" };
	const { agentId, organizationId, revision } = value;
	if (typeof agentId !== "string" || agentId === "") return { refused: "not_an_object" };
	if (typeof organizationId !== "string" || organizationId === "") {
		return { refused: "not_an_object" };
	}
	if (typeof revision !== "number" || !Number.isInteger(revision) || revision < 0) {
		return { refused: "bad_revision" };
	}
	return { block: { agentId, organizationId, revision, settings: value.settings } };
}

// ─── `settings.json` ───────────────────────────────────────────────────────

/** `settings.json`, when readable: the saved block, keyed by the agent and organization ids. */
export function readKeptSettings(dataDir: string): SettingsBlock | undefined {
	if (dataDir === "") return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(join(dataDir, SETTINGS_FILE), "utf8"));
	} catch {
		return undefined;
	}
	if (!isRecord(parsed)) return undefined;
	const read = readBlock({
		agentId: parsed.agentId,
		organizationId: parsed.orgId,
		revision: parsed.revision,
		settings: parsed.settings,
	});
	return "block" in read ? read.block : undefined;
}

/** Removes `settings.json`; answers whether one was there. */
export function removeKeptSettings(dataDir: string): boolean {
	const path = join(dataDir, SETTINGS_FILE);
	try {
		readFileSync(path);
	} catch {
		return false;
	}
	rmSync(path, { force: true });
	return true;
}

function writeKept(dataDir: string, block: SettingsBlock): void {
	mkdirSync(dataDir, { recursive: true });
	const path = join(dataDir, SETTINGS_FILE);
	const temporary = `${path}.${process.pid}.tmp`;
	const body = {
		agentId: block.agentId,
		orgId: block.organizationId,
		revision: block.revision,
		settings: block.settings,
	};
	writeFileSync(temporary, `${JSON.stringify(body)}\n`, { mode: 0o600 });
	chmodSync(temporary, 0o600);
	renameSync(temporary, path);
}

// ─── The state ──────────────────────────────────────────────────────────────

/** Where the settings in force came from. */
export type SettingsSource = "defaults" | "file" | "companion";

interface Held {
	readonly block: SettingsBlock | undefined;
	readonly source: SettingsSource;
	validated: ValidatedSettings;
}

/**
 * The settings the instance runs, and the block being applied. The ONE implementer of
 * the core's `SettingsHolder` (#3258 requirement 33): {@link forStart} is what every
 * start builds from, {@link persistKept} the only writer of `settings.json`.
 */
export class HarnessSettingsState {
	private inForce: Held;
	private applying: Held | undefined;
	/** The highest revision of a block from the companion this process applied. */
	heldRevision: number | undefined;
	lastRefused: { readonly revision: number; readonly reason: "stale_revision" } | undefined;
	/** The companion's hello did not announce `harnessSettings`: the defaults run. */
	companionOutdated = false;
	/** A block whose start failed: its revision and the keys it changed (`no_effect`). */
	failed: { readonly revision: number; readonly keys: readonly string[] } | undefined;

	constructor(
		readonly declaration: readonly SettingDeclaration[],
		private readonly dataDir: string,
	) {
		this.inForce = { block: undefined, source: "defaults", validated: this.validate({}) };
	}

	validate(settings: Readonly<Record<string, unknown>>): ValidatedSettings {
		return validateSettings(this.declaration, settings, readLocalPolicy(this.dataDir));
	}

	/** The block being applied during an apply, else the block in force (Y12). */
	current(): Record<string, unknown> {
		return { ...(this.applying ?? this.inForce).validated.settings };
	}

	/**
	 * What a start builds from: {@link current}, checked against the local policy AGAIN
	 * (#3687) — since the block arrived, the owner may have changed the file, and a folder
	 * may now be a link to somewhere the policy does not allow.
	 */
	forStart(): Record<string, unknown> {
		const held = this.applying ?? this.inForce;
		held.validated = this.validate(held.block?.settings ?? {});
		return this.current();
	}

	/** The settings in force: never the block being applied. */
	inForceSettings(): Settings {
		return this.inForce.validated.settings;
	}

	get source(): SettingsSource {
		return this.inForce.source;
	}

	get inForceBlock(): SettingsBlock | undefined {
		return this.inForce.block;
	}

	get applyingBlock(): SettingsBlock | undefined {
		return this.applying?.block;
	}

	/** The revision a lower block is refused against: the held one, or the one being applied. */
	highestRevision(): number | undefined {
		const applying = this.applying?.block?.revision;
		if (applying === undefined) return this.heldRevision;
		return this.heldRevision === undefined ? applying : Math.max(this.heldRevision, applying);
	}

	/** Writes the block in force as `settings.json`; nothing when the defaults run unkeyed. */
	async persistKept(): Promise<void> {
		const block = this.inForce.block;
		if (block === undefined || this.dataDir === "") return;
		writeKept(this.dataDir, block);
	}

	/** Boot (requirement 5): the block a start runs first. */
	boot(
		choice: { readonly block: SettingsBlock; readonly source: SettingsSource } | undefined,
	): void {
		if (choice === undefined) {
			this.inForce = { block: undefined, source: "defaults", validated: this.validate({}) };
			return;
		}
		this.inForce = {
			block: choice.block,
			source: choice.source,
			validated: this.validate(choice.block.settings),
		};
		if (choice.source === "companion") this.heldRevision = choice.block.revision;
	}

	/** Swaps `current()` to a block being applied. */
	beginApply(block: SettingsBlock, validated: ValidatedSettings): void {
		this.applying = { block, source: "companion", validated };
	}

	/** The block being applied started: it is in force. */
	commitApply(): void {
		if (this.applying === undefined) return;
		this.inForce = this.applying;
		this.applying = undefined;
		this.failed = undefined;
		this.raiseHeld(this.inForce.block?.revision);
	}

	/** The block being applied did not start: `current()` answers the old block again. */
	abandonApply(): void {
		const applying = this.applying;
		this.applying = undefined;
		if (applying?.block === undefined) return;
		this.failed = {
			revision: applying.block.revision,
			keys: changedKeys(
				this.declaration,
				applying.validated.settings,
				this.inForce.validated.settings,
			),
		};
		this.raiseHeld(applying.block.revision);
	}

	/** An equal block: only the reported revision moves. */
	acceptEqual(block: SettingsBlock, validated: ValidatedSettings): void {
		this.inForce = { block, source: "companion", validated };
		this.failed = undefined;
		this.raiseHeld(block.revision);
	}

	/** Another agent or organization: the block in force and `settings.json` are discarded. */
	discard(): void {
		removeKeptSettings(this.dataDir);
		this.heldRevision = undefined;
		this.lastRefused = undefined;
		this.failed = undefined;
	}

	private raiseHeld(revision: number | undefined): void {
		if (revision === undefined) return;
		this.heldRevision =
			this.heldRevision === undefined ? revision : Math.max(this.heldRevision, revision);
	}

	/** The keys changed between the block in force and the block being applied. */
	waitingKeys(): string[] {
		if (this.applying === undefined) return [];
		return changedKeys(
			this.declaration,
			this.applying.validated.settings,
			this.inForce.validated.settings,
		);
	}

	/**
	 * Requirement 14: the package's answer completed with what only the core knows —
	 * the revision, `openAnswers`, `lastRefused`, `waiting`, `invalid`, `unknown_key`,
	 * `no_effect` after a failed start, and `companion_outdated`.
	 */
	compose(pkgAnswer: SettingsInForce | undefined, openAnswers: number): SettingsInForce {
		const waiting = new Set(this.waitingKeys());
		const invalid = new Set(this.inForce.validated.invalid);
		const capped = new Set(this.inForce.validated.capped);
		const failedKeys = new Set(this.failed?.keys ?? []);
		const keys: Record<string, SettingInForce> = {};
		for (const entry of this.declaration) {
			const own = pkgAnswer?.keys[entry.key] ?? this.ownDefault(entry);
			if (waiting.has(entry.key)) {
				keys[entry.key] = { state: "waiting" };
				continue;
			}
			const refusal: SettingReason | undefined = this.companionOutdated
				? "companion_outdated"
				: failedKeys.has(entry.key)
					? "no_effect"
					: invalid.has(entry.key)
						? "invalid"
						: capped.has(entry.key)
							? LOCAL_POLICY_REASON
							: undefined;
			keys[entry.key] = refusal === undefined ? own : refusedAs(own, refusal);
		}
		for (const key of this.inForce.validated.unknown) {
			if (!Object.hasOwn(keys, key)) keys[key] = { state: "unknown_key" };
		}
		const revision = this.failed?.revision ?? this.inForce.block?.revision ?? 0;
		return {
			revision,
			...(waiting.size > 0 ? { openAnswers: Math.min(64, Math.max(0, openAnswers)) } : {}),
			...(this.lastRefused === undefined ? {} : { lastRefused: this.lastRefused }),
			keys,
		};
	}

	/** A key the package did not answer: in force at the value running. */
	private ownDefault(entry: SettingDeclaration): SettingInForce {
		const value = this.inForce.validated.settings[entry.key];
		if (entry.type === "pathList") {
			const list = Array.isArray(value) ? value : [];
			return {
				state: "in_force",
				entries: list.map((_entry, index) => ({ index, state: "in_force" as const })),
			};
		}
		return typeof value === "string" ? { state: "in_force", value } : { state: "in_force" };
	}
}

/**
 * How a key the local policy refused is reported (#3687): this machine does not offer the
 * value. Not a reason of its own: a companion refuses a whole report holding a reason it
 * does not know, and its hello has no room to announce another feature. `uffici doctor`
 * names the policy.
 */
const LOCAL_POLICY_REASON: SettingReason = "not_offered";

/** A key refused for `reason`, keeping the concrete value (or the entries) running. */
function refusedAs(own: SettingInForce, reason: SettingReason): SettingInForce {
	return {
		state: "refused",
		reason,
		...(own.value === undefined ? {} : { value: own.value }),
		...(own.entries === undefined ? {} : { entries: own.entries }),
	};
}

// ─── Applying ───────────────────────────────────────────────────────────────

/** What the applier needs of the ACP client: the one restart, and how many answers are open. */
export interface RestartSeam {
	restartAdapter(options: {
		readonly boundMs: number;
		readonly holdReason?: "settings";
	}): Promise<StartResult>;
	promptsInFlight(): number;
}

export interface SettingsApplierOptions {
	readonly state: HarnessSettingsState;
	readonly pkg: HarnessPackage;
	readonly instance: () => Instance;
	readonly client: RestartSeam;
	readonly clock: Clock;
	readonly log: Pick<LogShipper, "info" | "warn">;
	/** Called whenever what the instance holds may have changed. */
	readonly report: () => void;
}

/**
 * Requirements 3, 4 and 9: a block received is refused, taken as equal, or applied —
 * `applySettings`, then the swap, then the ONE restart — coalescing with any block that
 * arrives meanwhile, the newest winning.
 */
export class SettingsApplier {
	private generation = 0;
	private waitStartedAt: number | undefined;
	/** The apply in progress, for a test to wait on. */
	idle: Promise<void> = Promise.resolve();

	constructor(private readonly options: SettingsApplierOptions) {}

	/** A block from the companion's hello (after boot) or a `settings` frame. */
	receive(value: unknown): void {
		const { state, log } = this.options;
		const read = readBlock(value);
		if ("refused" in read) {
			log.warn("acp.settings_refused", { event: "acp.settings_refused", reason: read.refused });
			return;
		}
		const block = read.block;
		const held = state.inForceBlock;
		const sameIds =
			held !== undefined &&
			held.agentId === block.agentId &&
			held.organizationId === block.organizationId;
		if (held !== undefined && !sameIds) {
			// Another agent or organization: discarded, and applied without comparison.
			state.discard();
		} else if (
			sameIds &&
			(state.source === "companion" || state.applyingBlock !== undefined) &&
			(state.highestRevision() ?? -1) > block.revision
		) {
			state.lastRefused = { revision: block.revision, reason: "stale_revision" };
			log.warn("acp.settings_stale_revision", {
				event: "acp.settings_stale_revision",
				revision: block.revision,
				heldRevision: state.highestRevision(),
				reset: RESET_SETTINGS_COMMAND,
			});
			this.options.report();
			return;
		}
		const validated = state.validate(block.settings);
		const target = state.applyingBlock === undefined ? state.inForceSettings() : state.current();
		if (state.applyingBlock === undefined && sameIds && sameSettings(validated.settings, target)) {
			state.acceptEqual(block, validated);
			void state.persistKept().catch(() => undefined);
			this.logApplied(block.revision, false, 0, [], validated);
			this.options.report();
			return;
		}
		this.idle = this.apply(block, validated);
	}

	private async apply(block: SettingsBlock, validated: ValidatedSettings): Promise<void> {
		const { state, pkg, client, clock, log } = this.options;
		const generation = ++this.generation;
		try {
			await pkg.applySettings(this.options.instance(), validated.settings);
		} catch {
			// The package's check is not a refusal of the block: the start's own check decides.
		}
		// A newer block arrived during the check: it is the one applied (coalesced).
		if (generation !== this.generation) return;
		const previous = state.inForceSettings();
		state.beginApply(block, validated);
		this.waitStartedAt ??= clock.now();
		this.options.report();
		const result = await client.restartAdapter({
			boundMs: pkg.turnLimitMs(),
			holdReason: "settings",
		});
		if (generation !== this.generation) return;
		const waitedMs = Math.max(0, Math.round(clock.now() - (this.waitStartedAt ?? clock.now())));
		this.waitStartedAt = undefined;
		const changed = changedKeys(state.declaration, validated.settings, previous);
		if (result.started) {
			state.commitApply();
			await state.persistKept().catch(() => undefined);
			this.logApplied(block.revision, true, waitedMs, changed, validated);
			this.options.report();
			return;
		}
		// A start the new block's sign-in alone stopped keeps the new block: the old one's
		// start would settle the old sign-in back, and the person signs in for the new one
		// (#3972 review). The instance waits, not signed in, until they do.
		if (result.reason === "sign_in_required") {
			state.commitApply();
			await state.persistKept().catch(() => undefined);
			this.logApplied(block.revision, false, waitedMs, changed, validated);
			this.options.report();
			return;
		}
		log.warn("acp.settings_restart_failed", {
			event: "acp.settings_restart_failed",
			reason: result.reason ?? "not_started",
			revision: block.revision,
		});
		state.abandonApply();
		this.options.report();
		// On the old block again; a failure here is readiness's (requirement 7).
		await client.restartAdapter({ boundMs: pkg.turnLimitMs() });
		if (generation === this.generation) this.options.report();
	}

	private logApplied(
		revision: number,
		restarted: boolean,
		waitedMs: number,
		changed: readonly string[],
		validated: ValidatedSettings,
	): void {
		this.options.log.info("acp.settings_applied", {
			event: "acp.settings_applied",
			revision,
			restarted,
			waitedMs,
			changed: [...changed],
			refused: [...validated.invalid],
			capped: [...validated.capped],
			unknown: [...validated.unknown],
		});
	}
}

/**
 * Requirement 5: the block the first start runs, from the companion's hello, its
 * features and `settings.json`. Answers the boot choice; the caller hands it to
 * {@link HarnessSettingsState.boot}.
 */
export function bootChoice(
	features: ReadonlySet<string>,
	helloBlock: unknown,
	dataDir: string,
	log: Pick<LogShipper, "warn">,
):
	| { readonly companionOutdated: true }
	| {
			readonly companionOutdated: false;
			readonly choice:
				| { readonly block: SettingsBlock; readonly source: SettingsSource }
				| undefined;
	  } {
	if (!features.has(SETTINGS_BLOCK_FEATURE)) return { companionOutdated: true };
	if (helloBlock !== undefined) {
		const read = readBlock(helloBlock);
		if ("block" in read) {
			return { companionOutdated: false, choice: { block: read.block, source: "companion" } };
		}
		log.warn("acp.settings_refused", { event: "acp.settings_refused", reason: read.refused });
	}
	const kept = readKeptSettings(dataDir);
	return {
		companionOutdated: false,
		choice: kept === undefined ? undefined : { block: kept, source: "file" },
	};
}

/**
 * The key the request policy's `approvals()` reads (#3258 requirement 27): the
 * platform's own setting, the one key the core's policy contract names.
 */
export const APPROVALS_KEY = "approvals";

/** `approvals()` (#3431 requirement 16): `never` until a block is applied, then the block's. */
export function approvalsOf(state: HarnessSettingsState): "never" | "ask" {
	if (state.inForceBlock === undefined || state.companionOutdated) return "never";
	return state.inForceSettings()[APPROVALS_KEY] === "ask" ? "ask" : "never";
}

/** The companion's feature (and the plugin's capability) carrying the block (#3433). */
export const SETTINGS_BLOCK_FEATURE = "harnessSettings";
