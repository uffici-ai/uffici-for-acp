/**
 * A scripted companion for this child's own tests.
 *
 * It listens on a unix socket in a temporary directory, serves the wire on its
 * path, judges every frame the plugin sends against the copied contract, answers
 * the plugin's hello with the companion's, plays a script of frames, and records
 * everything the plugin sent. It is never the real companion: nothing in this
 * child's check starts that.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type WebSocket, WebSocketServer } from "ws";

import { type Disposition, disposition, isPluginHello, WIRE_DIR } from "./wire-contract.ts";

/** One step of the script, played after the hellos. */
export type Step =
	| { readonly send: Record<string, unknown> }
	| { readonly close: { readonly code?: number; readonly reason: string } };

export interface StandInOptions {
	/** The companion's hello; the copied golden by default. A string or bytes go out as they are. */
	readonly hello?: Record<string, unknown> | string | Buffer;
	/** Played in order after the hellos; a clean `shutting_down` close by default. */
	readonly script?: readonly Step[];
	/** The token the plugin must present; the copied golden's by default. */
	readonly token?: string;
	/**
	 * Interactive: no script is played; every valid frame after the hellos goes to
	 * this responder, which answers through `reply` (or later, through `send`).
	 */
	readonly respond?: (frame: Record<string, unknown>, reply: (frame: unknown) => void) => void;
}

/** One frame the plugin sent, as the stand-in judged it. */
export interface Received {
	readonly raw: string;
	readonly disposition: Disposition;
	/** Which connection carried it, counted from 1. */
	readonly connection: number;
}

/** The golden the stand-in reads by name from the copied contract. */
export function golden(name: string): Record<string, unknown> {
	return JSON.parse(
		readFileSync(join(WIRE_DIR, "golden", "valid", `${name}.json`), "utf8"),
	) as Record<string, unknown>;
}

/** The copied fixture token, which the plugin's hello golden carries. */
export const FIXTURE_TOKEN = golden("hello-plugin").token as string;

export class CompanionStandIn {
	readonly socketPath: string;
	readonly tokenFile: string;
	readonly received: Received[] = [];
	/** The close the stand-in sent, if it closed. */
	closedWith: { code: number; reason: string } | undefined;

	/** Connections accepted so far. */
	connections = 0;

	private readonly dir: string;
	private readonly server: Server;
	private readonly wss: WebSocketServer;
	private current: WebSocket | undefined;
	private greetedNow = false;

	private constructor(
		dir: string,
		private readonly options: StandInOptions,
	) {
		this.dir = dir;
		this.socketPath = join(dir, "wire.sock");
		this.tokenFile = join(dir, "wire-token");
		writeFileSync(this.tokenFile, `${options.token ?? FIXTURE_TOKEN}\n`, { mode: 0o600 });
		this.server = createServer((_req, res) => {
			res.statusCode = 426;
			res.end();
		});
		this.wss = new WebSocketServer({ server: this.server, path: "/v1/ring" });
		this.wss.on("connection", (socket) => this.serve(socket));
	}

	/** A stand-in listening and ready for the plugin. */
	static async start(options: StandInOptions = {}): Promise<CompanionStandIn> {
		// Short: a unix socket's path is bounded (104 bytes on macOS).
		const dir = mkdtempSync(join(tmpdir(), "sti-"));
		const standIn = new CompanionStandIn(dir, options);
		await new Promise<void>((resolve, reject) => {
			standIn.server.once("error", reject);
			standIn.server.listen(standIn.socketPath, () => resolve());
		});
		return standIn;
	}

	/** The environment the companion gives the plugin. */
	env(): NodeJS.ProcessEnv {
		return {
			UFFICI_WIRE_SOCKET: this.socketPath,
			UFFICI_WIRE_TOKEN_FILE: this.tokenFile,
			UFFICI_SOCKET_DIR: this.dir,
			UFFICI_PLUGIN_DATA: join(this.dir, "data"),
			UFFICI_INSTANCE_HOME: join(this.dir, "instance"),
		};
	}

	/** The frames the plugin sent, parsed. */
	frames(): Record<string, unknown>[] {
		return this.received.map((frame) => JSON.parse(frame.raw) as Record<string, unknown>);
	}

	/** The frames of one type the plugin sent, parsed. */
	framesOf(type: string): Record<string, unknown>[] {
		return this.frames().filter((frame) => frame.type === type);
	}

	/** Whether the current connection has completed its hellos. */
	get greeted(): boolean {
		return this.greetedNow;
	}

	/** Sends a frame on the current connection. */
	send(frame: unknown): void {
		this.current?.send(typeof frame === "string" ? frame : JSON.stringify(frame));
	}

	/** Drops the current connection without a close frame. */
	drop(): void {
		this.current?.terminate();
		this.current = undefined;
		this.greetedNow = false;
	}

	/** Waits until `predicate` holds, polling; fails after `ms`. */
	async until(predicate: () => boolean, ms = 3_000): Promise<void> {
		const start = Date.now();
		while (!predicate()) {
			if (Date.now() - start > ms) throw new Error("the stand-in waited too long");
			await new Promise((resolve) => setTimeout(resolve, 2));
		}
	}

	async stop(): Promise<void> {
		for (const client of this.wss.clients) client.terminate();
		await new Promise<void>((resolve) => this.wss.close(() => resolve()));
		await new Promise<void>((resolve) => this.server.close(() => resolve()));
		rmSync(this.dir, { recursive: true, force: true });
	}

	private serve(socket: WebSocket): void {
		this.connections += 1;
		const connection = this.connections;
		this.current = socket;
		this.greetedNow = false;
		socket.on("close", () => {
			if (this.current === socket) {
				this.current = undefined;
				this.greetedNow = false;
			}
		});
		const close = (code: number, reason: string) => {
			this.closedWith = { code, reason };
			socket.close(code, reason);
		};
		let greeted = false;
		socket.on("message", (data, isBinary) => {
			const raw = isBinary ? "" : String(data);
			const judged = disposition(raw);
			this.received.push({ raw, disposition: judged, connection });
			if (judged !== "valid") {
				close(1000, judged === "malformed_payload" ? "malformed_frame" : judged);
				return;
			}
			if (greeted) {
				this.options.respond?.(JSON.parse(raw) as Record<string, unknown>, (frame) =>
					socket.send(typeof frame === "string" ? frame : JSON.stringify(frame)),
				);
				return;
			}
			if (!isPluginHello(raw)) {
				close(1000, "hello_required");
				return;
			}
			const token = (JSON.parse(raw) as { token: string }).token;
			if (token !== (this.options.token ?? FIXTURE_TOKEN)) {
				close(1000, "unauthorized");
				return;
			}
			greeted = true;
			if (this.current === socket) this.greetedNow = true;
			const hello = this.options.hello ?? golden("hello-companion");
			socket.send(
				typeof hello === "string" || Buffer.isBuffer(hello) ? hello : JSON.stringify(hello),
			);
			if (this.options.respond !== undefined && this.options.script === undefined) return;
			for (const step of this.options.script ?? [{ close: { reason: "shutting_down" } }]) {
				if ("send" in step) socket.send(JSON.stringify(step.send));
				else close(step.close.code ?? 1000, step.close.reason);
			}
		});
	}
}
