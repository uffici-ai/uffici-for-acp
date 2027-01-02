/**
 * The plugin's hello: built once per process from what the harness package
 * reports, the token added at every connect.
 *
 * It is sent BEFORE the companion's hello arrives, so nothing in it is gated on
 * the companion's features: a field an older companion does not know, it drops.
 * The same hello goes to every companion, whatever it will announce.
 */

import { randomUUID } from "node:crypto";

import type { HarnessPackage, Instance } from "../harness-package.ts";
import { contextBudgetTokens } from "./budget.ts";
import { boundInstanceFacts, type InstanceFacts } from "./instance-report.ts";

/** The most a brief's attachments may be prefetched for, per brief: 25 MiB. */
export const PREFETCH_MAX_BYTES = 26_214_400;
/** The wire's bound on a version, a harness name and a support range. */
export const HELLO_TEXT_MAX_CHARS = 64;
/** The wire's drift slots and the bound on each list. */
export const DRIFT_SLOTS = { mcpServers: 32, channels: 32, localMemory: 8, instance: 16 } as const;
/** An instance drift code (#3421): a closed word of the package's, never a path or a name. */
export const INSTANCE_DRIFT_CODE = /^[a-z][a-z0-9_]{0,31}$/;
export type DriftSlot = keyof typeof DRIFT_SLOTS;

/** Drift as the wire carries it: names only, a kind absent when it was not read. */
export type HelloDrift = { readonly [slot in DriftSlot]?: readonly string[] };

/** Everything in the hello but the token. */
export interface HelloFacts {
	readonly harness: string;
	readonly harnessVersion: string;
	readonly pluginVersion: string;
	readonly contextBudgetTokens: number;
	readonly processId: string;
	readonly harnessSupport?: { readonly range: string; readonly supported: boolean };
	readonly drift?: HelloDrift;
	/** The instance's facts (#3432), on every hello, each inside its bound. */
	readonly instance: InstanceFacts;
	/** The `instance` fields dropped as out of bounds, by name. */
	readonly droppedInstanceFields: readonly string[];
	/** The model the package named, before its bound: a change is what the client acts on. */
	readonly namedModel?: string;
}

/** A process id: minted once per plugin process, so a restarted plugin presents a new one. */
export function newProcessId(): string {
	return randomUUID().replaceAll("-", "");
}

function clip(text: string, max = HELLO_TEXT_MAX_CHARS): string {
	return [...text].slice(0, max).join("");
}

/** Drift held to the wire's slots and bounds: a name clipped, a list unique and cut. */
export function boundDrift(drift: HelloDrift | undefined): HelloDrift | undefined {
	if (drift === undefined) return undefined;
	const out: Record<string, string[]> = {};
	for (const [slot, max] of Object.entries(DRIFT_SLOTS)) {
		const names = drift[slot as DriftSlot];
		if (names === undefined) continue;
		const kept =
			slot === "instance"
				? names.filter((name) => INSTANCE_DRIFT_CODE.test(name))
				: names.filter((name) => name !== "").map((name) => clip(name));
		out[slot] = [...new Set(kept)].slice(0, max);
	}
	return Object.keys(out).length === 0 ? undefined : out;
}

/** Why a hello cannot be described: a fact the package could not give. */
export class HelloUnavailable extends Error {
	constructor(readonly missing: "the context window" | "the harness version") {
		super(`${missing} is unavailable`);
		this.name = "HelloUnavailable";
	}
}

export interface HelloOptions {
	readonly pluginVersion: string;
	readonly processId: string;
	readonly drift?: HelloDrift;
}

/**
 * The hello's facts, from the package. A window the package cannot give throws
 * {@link HelloUnavailable}: the budget is never invented.
 */
export async function helloFacts(
	pkg: HarnessPackage,
	instance: Instance,
	options: HelloOptions,
): Promise<HelloFacts> {
	let windowTokens: number;
	try {
		windowTokens = await pkg.contextWindowTokens(instance);
		contextBudgetTokens(windowTokens);
	} catch {
		throw new HelloUnavailable("the context window");
	}
	let versions: Awaited<ReturnType<HarnessPackage["versions"]>>;
	try {
		versions = await pkg.versions(instance);
	} catch {
		throw new HelloUnavailable("the harness version");
	}
	const harnessVersion = clip(versions.harness) || "unknown";
	const drift = boundDrift(options.drift);
	const facts = boundInstanceFacts({
		...(versions.model === undefined ? {} : { model: versions.model }),
		...(versions.adapter === undefined ? {} : { adapterVersion: versions.adapter }),
	});
	return {
		harness: clip(pkg.kind),
		harnessVersion,
		pluginVersion: clip(options.pluginVersion),
		contextBudgetTokens: contextBudgetTokens(windowTokens),
		processId: options.processId,
		...(versions.lockedHarness === undefined
			? {}
			: {
					harnessSupport: {
						range: clip(`=${versions.lockedHarness}`),
						supported: versions.harness === versions.lockedHarness,
					},
				}),
		...(drift === undefined ? {} : { drift }),
		instance: facts.instance,
		droppedInstanceFields: facts.dropped,
		...(versions.model === undefined ? {} : { namedModel: versions.model }),
	};
}

/** The plugin's hello frame. The token is secret: this frame is never logged. */
export function pluginHello(facts: HelloFacts, token: string): Record<string, unknown> {
	return {
		v: 1,
		type: "hello",
		harness: facts.harness,
		harnessVersion: facts.harnessVersion,
		pluginVersion: facts.pluginVersion,
		token,
		contextBudgetTokens: facts.contextBudgetTokens,
		processId: facts.processId,
		capabilities: {
			conversationFolders: true,
			prefetchAttachments: { maxBytes: PREFETCH_MAX_BYTES },
			harnessSettings: {},
			// #4165: every recall reaches the agent's own brain too, where Uffici
			// answers it; a hit from it names level `brain`.
			brainRecall: true,
		},
		instance: { ...facts.instance },
		...(facts.harnessSupport === undefined ? {} : { harnessSupport: facts.harnessSupport }),
		...(facts.drift === undefined ? {} : { drift: facts.drift }),
	};
}
