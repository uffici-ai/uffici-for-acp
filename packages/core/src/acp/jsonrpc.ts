/**
 * JSON-RPC 2.0 over newline-delimited JSON, as ACP v1 frames it on an agent's stdio.
 *
 * Hand-written so the core takes no dependency on the protocol library: the core
 * reads nothing of a message but its `jsonrpc` envelope, and hands every parameter
 * on unread. A line that is not a JSON object is dropped and counted, never echoed.
 */

import type { Readable, Writable } from "node:stream";

/** An error answer of the agent, kept as data; the core never reads its message. */
export class RpcError extends Error {
	readonly code: number;
	readonly data: unknown;
	/** The whole error object as the agent sent it, for the package's classifier. */
	readonly payload: unknown;

	constructor(code: number, message: string, data?: unknown, payload?: unknown) {
		super(message);
		this.name = "RpcError";
		this.code = code;
		this.data = data;
		this.payload = payload ?? { code, message, ...(data === undefined ? {} : { data }) };
	}
}

/** The connection closed with the call unanswered. */
export class ConnectionClosed extends Error {
	constructor() {
		super("the agent's connection closed");
		this.name = "ConnectionClosed";
	}
}

export const METHOD_NOT_FOUND = -32601;
export const INTERNAL_ERROR = -32603;

type Id = number | string;

export interface IncomingHandlers {
	/** A request of the agent; resolve with the result, or throw an {@link RpcError}. */
	request(method: string, params: unknown, id: Id): Promise<unknown>;
	notification(method: string, params: unknown): void;
}

interface Pending {
	readonly resolve: (value: unknown) => void;
	readonly reject: (error: Error) => void;
}

export class JsonRpcConnection {
	private nextId = 1;
	private readonly pending = new Map<Id, Pending>();
	private buffer = "";
	private closedFlag = false;
	/** Lines that were not one JSON-RPC message. */
	malformedLines = 0;
	readonly closed: Promise<void>;
	private markClosed!: () => void;

	constructor(
		input: Readable,
		private readonly output: Writable,
		private readonly handlers: IncomingHandlers,
	) {
		this.closed = new Promise((resolve) => {
			this.markClosed = resolve;
		});
		input.setEncoding("utf8");
		input.on("data", (chunk: string) => this.receive(chunk));
		input.on("end", () => this.close());
		input.on("close", () => this.close());
		input.on("error", () => this.close());
		output.on("error", () => this.close());
	}

	get isClosed(): boolean {
		return this.closedFlag;
	}

	/** A request to the agent. */
	request(method: string, params: Readonly<Record<string, unknown>>): Promise<unknown> {
		if (this.closedFlag) return Promise.reject(new ConnectionClosed());
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			this.pending.set(id, { resolve, reject });
			this.write({ jsonrpc: "2.0", id, method, params });
		});
	}

	/** A notification to the agent. */
	notify(method: string, params: Readonly<Record<string, unknown>>): void {
		if (this.closedFlag) return;
		this.write({ jsonrpc: "2.0", method, params });
	}

	/** Ends the connection: every call unanswered rejects with {@link ConnectionClosed}. */
	close(): void {
		if (this.closedFlag) return;
		this.closedFlag = true;
		for (const pending of this.pending.values()) pending.reject(new ConnectionClosed());
		this.pending.clear();
		this.markClosed();
	}

	private write(message: Record<string, unknown>): void {
		try {
			this.output.write(`${JSON.stringify(message)}\n`);
		} catch {
			this.close();
		}
	}

	private receive(chunk: string): void {
		this.buffer += chunk;
		for (;;) {
			const newline = this.buffer.indexOf("\n");
			if (newline < 0) return;
			const line = this.buffer.slice(0, newline).trim();
			this.buffer = this.buffer.slice(newline + 1);
			if (line !== "") this.dispatch(line);
		}
	}

	private dispatch(line: string): void {
		let message: Record<string, unknown>;
		try {
			const parsed: unknown = JSON.parse(line);
			if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
				this.malformedLines += 1;
				return;
			}
			message = parsed as Record<string, unknown>;
		} catch {
			this.malformedLines += 1;
			return;
		}
		const id = message.id as Id | undefined;
		const method = message.method;
		if (typeof method === "string") {
			if (id === undefined || id === null) {
				this.handlers.notification(method, message.params);
				return;
			}
			void this.answer(id, method, message.params);
			return;
		}
		if (id === undefined || id === null) {
			this.malformedLines += 1;
			return;
		}
		const pending = this.pending.get(id);
		if (pending === undefined) return;
		this.pending.delete(id);
		if (typeof message.error === "object" && message.error !== null) {
			const error = message.error as { code?: unknown; message?: unknown; data?: unknown };
			pending.reject(
				new RpcError(
					typeof error.code === "number" ? error.code : INTERNAL_ERROR,
					typeof error.message === "string" ? error.message : "",
					error.data,
					message.error,
				),
			);
			return;
		}
		pending.resolve(message.result);
	}

	private async answer(id: Id, method: string, params: unknown): Promise<void> {
		try {
			const result = await this.handlers.request(method, params, id);
			this.write({ jsonrpc: "2.0", id, result: result ?? null });
		} catch (error) {
			const code = error instanceof RpcError ? error.code : INTERNAL_ERROR;
			const text = error instanceof RpcError ? error.message : "internal error";
			this.write({ jsonrpc: "2.0", id, error: { code, message: text } });
		}
	}
}
