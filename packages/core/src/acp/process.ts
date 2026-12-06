/**
 * The adapter's process: spawned as the leader of its own process group, spoken to
 * over its stdio. Its stderr is never read: what an adapter writes there may carry
 * anything, and the core forwards none of it. A command naming a `stderrFile` (a
 * development build's) has it appended there (`openLocalLog`).
 */

import { type ChildProcess, spawn } from "node:child_process";
import { closeSync } from "node:fs";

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

	/** Spawns the command, the leader of its own process group; rejects when it cannot start. */
	static async spawn(command: AgentCommand): Promise<AgentProcess> {
		const stderr = command.stderrFile === undefined ? "ignore" : openLocalLog(command.stderrFile);
		let child: ChildProcess;
		try {
			child = spawn(command.command, [...command.args], {
				env: { ...command.env },
				...(command.cwd === undefined ? {} : { cwd: command.cwd }),
				detached: true,
				stdio: ["pipe", "pipe", stderr],
			});
		} finally {
			// The child holds its own copy of the descriptor.
			if (typeof stderr === "number") closeSync(stderr);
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
