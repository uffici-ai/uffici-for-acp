/** A wire client against the scripted companion, on a fake monotonic clock, for the client's tests. */

import { EventEmitter } from "node:events";

import type { HarnessPackage } from "../../src/harness-package.ts";
import { type Frame, WireClient, type WireClientOptions } from "../../src/wire/client.ts";
import { CompanionStandIn, golden } from "./companion-stand-in.ts";
import { FakeClock } from "./fake-clock.ts";
import { testPackage } from "./test-package.ts";

/** Every feature a current companion announces. */
export const ALL_FEATURES = [
	"redelivery",
	"tools",
	"files",
	"conversationFolders",
	"statusReport",
	"statusDetail",
	"rerun",
	"memory",
	"question",
] as const;

/** What the stand-in answers each op with, by default. */
export const RESULT_PAYLOADS: Readonly<Record<string, Record<string, unknown>>> = {
	"status.report": {},
	"logs.push": { accepted: 1 },
	"tools.list": { tools: [] },
	"files.folder": { path: "/home/agent/.uffici/workspace/conversations/c" },
	"memory.recall": { hits: [], degraded: false },
};

export const WALL_START = Date.parse("2026-12-05T10:00:00Z");

/** Polls until `predicate` holds; fails after `ms`. */
export async function until(predicate: () => boolean, ms = 3_000): Promise<void> {
	const start = Date.now();
	while (!predicate()) {
		if (Date.now() - start > ms) throw new Error("waited too long");
		await new Promise((resolve) => setTimeout(resolve, 2));
	}
}

export interface RigOptions {
	readonly features?: readonly string[];
	/** Ops the stand-in does not answer until `release` is called. */
	readonly hold?: readonly string[];
	readonly pkg?: HarnessPackage;
	readonly standIn?: CompanionStandIn;
	readonly client?: Partial<WireClientOptions>;
	/** A payload for a call, by op; `undefined` takes the default. */
	readonly payloadFor?: (op: string, payload: unknown) => Record<string, unknown> | undefined;
	/** An error answer for a call, by op; `undefined` answers with a payload. */
	readonly errorFor?: (
		op: string,
		payload: unknown,
	) => { readonly class: string; readonly instruction: string } | undefined;
	/** Start the client's connect; on by default. */
	readonly connect?: boolean;
	/**
	 * Answer every accepted `fresh` ack with an opener, as a companion does: the
	 * entries for that request. Off by default.
	 */
	readonly openers?: (requestId: string) => readonly unknown[] | undefined;
}

export class Rig {
	readonly clock = new FakeClock();
	readonly wall = { now: WALL_START };
	readonly briefs: Frame[] = [];
	readonly stderr: string[] = [];
	readonly signals = new EventEmitter();
	readonly held: { callId: string; op: string }[] = [];
	client!: WireClient;
	exit!: Promise<number>;

	private constructor(
		readonly standIn: CompanionStandIn,
		private readonly options: RigOptions,
	) {}

	static async start(options: RigOptions = {}): Promise<Rig> {
		let rig: Rig | undefined;
		const standIn =
			options.standIn ??
			(await CompanionStandIn.start({
				hello: { ...golden("hello-companion"), features: [...(options.features ?? ALL_FEATURES)] },
				respond: (frame, reply) => rig?.answer(frame, reply),
			}));
		const made = new Rig(standIn, options);
		rig = made;
		made.client = made.newClient();
		if (options.connect !== false) {
			made.exit = made.client.connect();
			await until(() => made.client.connected);
		}
		return made;
	}

	/** A client over the same data directory: a restarted plugin. */
	newClient(overrides: Partial<WireClientOptions> = {}): WireClient {
		const env = this.standIn.env();
		const client = new WireClient({
			pkg: this.options.pkg ?? testPackage(),
			instance: {
				home: env.UFFICI_INSTANCE_HOME as string,
				dataDir: env.UFFICI_PLUGIN_DATA as string,
				machine: {},
			},
			env,
			clock: this.clock,
			wallNow: () => this.wall.now,
			random: () => 0.5,
			stderr: (line) => this.stderr.push(line),
			signals: this.signals as unknown as Pick<NodeJS.Process, "on" | "off">,
			processId: "0123456789abcdef0123456789abcdef",
			...this.options.client,
			...overrides,
		});
		client.onBrief((frame) => this.briefs.push(frame));
		return client;
	}

	private pendingReplies: (() => void)[] = [];

	answer(frame: Record<string, unknown>, reply: (frame: unknown) => void): void {
		const openers = this.options.openers;
		if (
			openers !== undefined &&
			frame.type === "ack" &&
			frame.outcome === "accepted" &&
			frame.session === "fresh"
		) {
			const requestId = frame.requestId as string;
			const entries = openers(requestId);
			if (entries !== undefined) reply({ v: 1, type: "opener", requestId, entries });
			return;
		}
		if (frame.type !== "call") return;
		const op = frame.op as string;
		const error = this.options.errorFor?.(op, frame.payload);
		const send = () =>
			reply(
				error !== undefined
					? { v: 1, type: "result", callId: frame.callId, error }
					: {
							v: 1,
							type: "result",
							callId: frame.callId,
							payload: this.options.payloadFor?.(op, frame.payload) ?? RESULT_PAYLOADS[op] ?? {},
						},
			);
		if (this.options.hold?.includes(op)) {
			this.held.push({ callId: frame.callId as string, op });
			this.pendingReplies.push(send);
			return;
		}
		send();
	}

	/** Answers every held call. */
	release(): void {
		for (const send of this.pendingReplies.splice(0)) send();
	}

	/** A brief for `requestId`, due `ms` from the wall clock now. */
	brief(
		requestId: string,
		ms = 60_000,
		conversationId = `conv-${requestId}`,
	): Record<string, unknown> {
		return {
			...golden("brief"),
			requestId,
			conversationId,
			deadline: new Date(this.wall.now + ms).toISOString(),
		};
	}

	/** Sends a brief and waits until the client handed it to the core (or answered it). */
	async deliver(frame: Record<string, unknown>, handled: () => boolean): Promise<void> {
		this.standIn.send(frame);
		await until(handled);
	}

	/** The frames of a type the plugin sent. */
	sent(type: string): Record<string, unknown>[] {
		return this.standIn.framesOf(type);
	}

	/** Closes the client — moving the fake clock past the hook's and the last push's bounds — and the stand-in. */
	async stop(): Promise<void> {
		const closing = this.client.close().then(() => true);
		for (let round = 0; round < 40; round += 1) {
			const done = await Promise.race([
				closing,
				new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 5)),
			]);
			if (done) break;
			this.clock.advance(1_000);
		}
		await this.standIn.stop();
	}
}
