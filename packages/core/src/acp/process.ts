/**
 * The adapter's process: spawned as the leader of its own process group, spoken to
 * over its stdio. Its stderr is read line by line only for the log shipper (#3421): each
 * line goes to `onStderrLine`, which holds it to the shipper's bounds, the wire-token
 * check and the package's own rules before anything leaves; nothing else reads it. A
 * command naming a `stderrFile` (a development build's) also has it appended there
 * (`openLocalLog`).
 */

import { type ChildProcess, spawn } from "node:child_process";
import { closeSync, writeSync } from "node:fs";
import { createInterface } from "node:readline";

import type { AgentCommand } from "../harness-package.ts";
import { openLocalLog } from "../log/local-file.ts";
import type { Clock } from "../wire/client.ts";

/** The grace a stopping adapter gets between `SIGTERM` and `SIGKILL`. */
export const SHUTDOWN_GRACE_MS = 5_000;

export interface Exit {
	readonly code: number | null;
	readonly signal: NodeJS.Signals | null;
}

export class AgentProcess {
	readonly child: ChildProcess;
	readonly exited: Promise<Exit>;
	private exitedFlag = false;

	private constructor(child: ChildProcess) {
		this.child = child;
		this.exited = new Promise((resolve) => {
			child.once("exit", (code, signal) => {
				this.exitedFlag = true;
				resolve({ code, signal });
			});
			child.once("error", () => {
				this.exitedFlag = true;
				resolve({ code: null, signal: null });
			});
		});
	}

	/**
	 * Spawns the command, the leader of its own process group; rejects when it cannot start.
	 * With `onStderrLine`, the adapter's stderr is read line by line and handed to it.
	 */
	static async spawn(
		command: AgentCommand,
		onStderrLine?: (line: string) => void,
	): Promise<AgentProcess> {
		const file = command.stderrFile === undefined ? undefined : openLocalLog(command.stderrFile);
		const stderr = onStderrLine !== undefined ? "pipe" : (file ?? "ignore");
		let child: ChildProcess;
		try {
			child = spawn(command.command, [...command.args], {
				env: { ...command.env },
				...(command.cwd === undefined ? {} : { cwd: command.cwd }),
				detached: true,
				stdio: ["pipe", "pipe", stderr],
			});
		} catch (error) {
			if (file !== undefined) closeSync(file);
			throw error;
		}
		if (onStderrLine === undefined || child.stderr === null) {
			// The child holds its own copy of the descriptor.
			if (file !== undefined) closeSync(file);
		} else {
			const lines = createInterface({ input: child.stderr, crlfDelay: Number.POSITIVE_INFINITY });
			lines.on("line", (line) => {
				if (file !== undefined) {
					try {
						writeSync(file, `${line}\n`);
					} catch {
						// The local copy is a development aid; the shipped line still goes.
					}
				}
				onStderrLine(line);
			});
			lines.once("close", () => {
				if (file !== undefined) closeSync(file);
			});
		}
		const started = await new Promise<boolean>((resolve) => {
			child.once("spawn", () => resolve(true));
			child.once("error", () => resolve(false));
		});
		if (!started || child.pid === undefined) throw new Error("the agent process did not start");
		return new AgentProcess(child);
	}

	get running(): boolean {
		return !this.exitedFlag;
	}

	get pid(): number | undefined {
		return this.child.pid;
	}

	/**
	 * Stops the process: `SIGTERM`, then `SIGKILL` after {@link SHUTDOWN_GRACE_MS}. With
	 * `group`, both go to the whole process group, so whatever the adapter started in
	 * it is stopped too.
	 */
	async stop(clock: Clock, group = false): Promise<void> {
		const pid = this.child.pid;
		if (pid === undefined) return;
		const signal = (name: NodeJS.Signals) => {
			try {
				process.kill(group ? -pid : pid, name);
			} catch {
				// Gone already.
			}
		};
		if (this.running) signal("SIGTERM");
		let timer: unknown;
		const killed = new Promise<void>((resolve) => {
			timer = clock.setTimeout(() => {
				signal("SIGKILL");
				resolve();
			}, SHUTDOWN_GRACE_MS);
		});
		await Promise.race([this.exited.then(() => undefined), killed]);
		clock.clearTimeout(timer);
		if (group) signal("SIGKILL");
		await Promise.race([this.exited, new Promise((resolve) => setTimeout(resolve, 1_000))]);
	}
}
