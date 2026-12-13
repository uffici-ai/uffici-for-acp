/**
 * The instance's facts (#3432): the hello's `instance {model?, adapterVersion?}` and the
 * `instance.report` call's `{signInState, settingsInForce?}`, each held to the wire's
 * bounds BEFORE it leaves — a value outside them is DROPPED, naming the field (never
 * the value), so a fact can never be the reason a hello or a report is refused.
 *
 * The last report sent is kept as `instance-report.json` in the data directory (mode
 * 0600, temp + rename), for the doctor.
 */

import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { CatalogModel, SettingsInForce, SignInState } from "../harness-package.ts";
import { validOpPayload } from "./schema.ts";

/** The hello's `instance.model` bound. */
export const INSTANCE_MODEL_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;
/** The hello's `instance.adapterVersion` bound. */
export const ADAPTER_VERSION_PATTERN = /^[0-9A-Za-z.+-]{1,32}$/;
const KEY_PATTERN = /^[a-z][A-Za-z0-9.]{0,63}$/;
const VALUE_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;
/** The catalog's bounds (#3605): the op schema's. */
const MODELS_MAX = 32;
const EFFORTS_MAX = 8;
const EFFORT_PATTERN = /^[a-z]{1,16}$/;

/** The file in the data directory holding the last report sent. */
export const INSTANCE_REPORT_FILE = "instance-report.json";

export interface InstanceFacts {
	readonly model?: string;
	readonly adapterVersion?: string;
}

/** The hello's `instance`, each value inside its bound; `dropped` names what was not. */
export function boundInstanceFacts(raw: InstanceFacts): {
	readonly instance: InstanceFacts;
	readonly dropped: readonly string[];
} {
	const dropped: string[] = [];
	const out: { model?: string; adapterVersion?: string } = {};
	if (raw.model !== undefined) {
		if (INSTANCE_MODEL_PATTERN.test(raw.model)) out.model = raw.model;
		else dropped.push("instance.model");
	}
	if (raw.adapterVersion !== undefined) {
		if (ADAPTER_VERSION_PATTERN.test(raw.adapterVersion)) out.adapterVersion = raw.adapterVersion;
		else dropped.push("instance.adapterVersion");
	}
	return { instance: out, dropped };
}

export interface InstanceReport {
	readonly signInState: SignInState;
	readonly settingsInForce?: SettingsInForce;
	/** The adapter's model catalog (#3605), when the package read one. */
	readonly models?: readonly CatalogModel[];
	/**
	 * Present when the plugin answers `refresh` frames (#3606): `answered` is the last
	 * refresh id answered, kept on every later report; absent before the first.
	 */
	readonly catalogRefresh?: { readonly answered?: number; readonly changed?: boolean };
}

/** The catalog held to the op's bounds: a model or an effort outside them is dropped and named. */
function boundModels(
	models: readonly CatalogModel[],
	dropped: Set<string>,
): { id: string; efforts: string[] }[] {
	const out: { id: string; efforts: string[] }[] = [];
	for (const model of models) {
		if (out.length >= MODELS_MAX) {
			dropped.add("models");
			break;
		}
		if (!VALUE_PATTERN.test(model.id) || out.some((kept) => kept.id === model.id)) {
			dropped.add("models.id");
			continue;
		}
		const efforts: string[] = [];
		for (const effort of model.efforts) {
			if (
				efforts.length >= EFFORTS_MAX ||
				!EFFORT_PATTERN.test(effort) ||
				efforts.includes(effort)
			) {
				dropped.add("models.efforts");
				continue;
			}
			efforts.push(effort);
		}
		// By name: an id and its efforts, never anything else the package may have kept.
		out.push({ id: model.id, efforts });
	}
	return out;
}

function boundKeys(
	keys: SettingsInForce["keys"],
	dropped: Set<string>,
): Record<string, Record<string, unknown>> {
	const out: Record<string, Record<string, unknown>> = {};
	for (const [key, entry] of Object.entries(keys)) {
		if (!KEY_PATTERN.test(key) || Object.keys(out).length >= 16) {
			dropped.add("settingsInForce.keys");
			continue;
		}
		const kept: Record<string, unknown> = { state: entry.state };
		if (entry.reason !== undefined) kept.reason = entry.reason;
		if (entry.value !== undefined) {
			if (typeof entry.value === "string" && VALUE_PATTERN.test(entry.value)) {
				kept.value = entry.value;
			} else {
				dropped.add("settingsInForce.keys.value");
			}
		}
		if (entry.entries !== undefined) {
			const entries = entry.entries.filter((item) => Number.isInteger(item.index));
			if (entries.length > 8 || entries.length !== entry.entries.length) {
				dropped.add("settingsInForce.keys.entries");
			}
			kept.entries = entries.slice(0, 8).map((item) => ({
				index: item.index,
				state: item.state,
				...(item.reason === undefined ? {} : { reason: item.reason }),
			}));
		}
		out[key] = kept;
	}
	return out;
}

/**
 * A report held to the op's schema; a part outside it is dropped and named. `models` is
 * sent only when `withModels` — the companion announced `instanceModels` (#3605) — and
 * `catalogRefresh` only when `withRefresh` — it announced `catalogRefresh` too (#3606); an
 * older companion refuses either field.
 */
export function boundInstanceReport(
	report: InstanceReport,
	withModels = false,
	withRefresh = false,
): {
	readonly payload: Record<string, unknown>;
	readonly dropped: readonly string[];
} {
	const dropped = new Set<string>();
	const payload: Record<string, unknown> = { signInState: report.signInState };
	const inForce = report.settingsInForce;
	if (inForce !== undefined) {
		const candidate: Record<string, unknown> = {
			revision: inForce.revision,
			...(inForce.openAnswers === undefined ? {} : { openAnswers: inForce.openAnswers }),
			...(inForce.lastRefused === undefined ? {} : { lastRefused: { ...inForce.lastRefused } }),
			keys: boundKeys(inForce.keys, dropped),
		};
		if (validOpPayload("instance.report", "request", { ...payload, settingsInForce: candidate })) {
			payload.settingsInForce = candidate;
		} else {
			dropped.add("settingsInForce");
		}
	}
	if (withModels && report.models !== undefined) {
		const models = boundModels(report.models, dropped);
		if (models.length > 0) payload.models = models;
	}
	if (withModels && withRefresh && report.catalogRefresh !== undefined) {
		const { answered, changed } = report.catalogRefresh;
		if (answered === undefined) {
			payload.catalogRefresh = {};
		} else if (Number.isSafeInteger(answered) && answered >= 1) {
			payload.catalogRefresh = typeof changed === "boolean" ? { answered, changed } : { answered };
		} else {
			payload.catalogRefresh = {};
			dropped.add("catalogRefresh.answered");
		}
	}
	return { payload, dropped: [...dropped].sort() };
}

/** Writes the last report sent; a disk that refuses never stops the plugin. */
export function writeInstanceReport(
	dataDir: string,
	payload: Readonly<Record<string, unknown>>,
): void {
	if (dataDir === "") return;
	try {
		mkdirSync(dataDir, { recursive: true });
		const path = join(dataDir, INSTANCE_REPORT_FILE);
		const temporary = `${path}.${process.pid}.tmp`;
		writeFileSync(temporary, `${JSON.stringify(payload)}\n`, { mode: 0o600 });
		chmodSync(temporary, 0o600);
		renameSync(temporary, path);
	} catch {
		// The report still went; only the doctor's copy is missing.
	}
}

/** One settings key as the doctor reads it back from the kept report. */
export interface KeptSettingKey {
	readonly state?: unknown;
	readonly reason?: unknown;
	readonly value?: unknown;
}

/** The last report sent, as the doctor reads it: only the fields a line uses, each checked. */
export interface KeptInstanceReport {
	readonly signInState?: string;
	readonly settingsInForce?: { readonly keys?: Readonly<Record<string, KeptSettingKey>> };
}

/**
 * The last `instance.report` the plugin sent, from `instance-report.json` (#3432), for the
 * doctor, which runs as its own process; `undefined` when there is none or it cannot be read.
 */
export function readInstanceReport(dataDir: string): KeptInstanceReport | undefined {
	if (dataDir === "") return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(join(dataDir, INSTANCE_REPORT_FILE), "utf8"));
	} catch {
		return undefined;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
	const raw = parsed as Record<string, unknown>;
	const report: {
		signInState?: string;
		settingsInForce?: NonNullable<KeptInstanceReport["settingsInForce"]>;
	} = {};
	if (typeof raw.signInState === "string") report.signInState = raw.signInState;
	const settings = raw.settingsInForce;
	if (typeof settings === "object" && settings !== null && !Array.isArray(settings)) {
		const keys = (settings as { keys?: unknown }).keys;
		if (typeof keys === "object" && keys !== null && !Array.isArray(keys)) {
			report.settingsInForce = { keys: keys as Record<string, KeptSettingKey> };
		}
	}
	return report;
}
