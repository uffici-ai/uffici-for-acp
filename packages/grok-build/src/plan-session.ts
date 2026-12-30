/**
 * The Grok plan's sign-in, held by Uffici on the machine and never by the platform.
 *
 * 🔴 The program's own login (`grok login --device-auth`) writes its session to ONE file in
 * the instance home, outside every program home, which the sandbox profile denies: no
 * command and no file tool of the program reads it. The program's sandbox confines the
 * whole program process, so it cannot keep the session where it runs. Instead the
 * multiplexer, a Uffici process outside the sandbox, keeps it:
 * - before a program process starts, it renews the access token when less than
 *   `RENEW_BELOW_MS` is left, at the issuer the login named (exactly `ISSUER`, or the
 *   development seam's loopback origin), writing the renewed session back whole;
 * - it plants a COPY in that process's home holding the access token alone: no refresh
 *   token, no name, no address, no picture (`KEPT_FIELDS`);
 * - it removes the copy once the process answered its open, and on its exit: the program
 *   keeps the token in memory, so nothing on disk inside the sandbox outlives the open.
 *
 * A session the issuer refused (`invalid_grant`) is recorded (`PLAN_REFUSED_FILE`) for the
 * sign-in state and the doctor; nothing here ever logs, prints or returns a token.
 */

import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

/** The one issuer a plan's session is renewed at. */
export const ISSUER = "https://auth.x.ai";
/** The folder the program's login writes the plan's session to, in the instance home. */
export const PLAN_DIR = "grok-plan";
/** The program's own file name for its sessions, in the plan folder and in a program home. */
export const AUTH_FILE = "auth.json";
/** Written when the issuer refused the plan's session: the person signs in again. */
export const PLAN_REFUSED_FILE = "plan-refused";
/** Left when the revoke at the issuer failed as the plan's session was ended. */
export const PLAN_SIGN_OUT_FAILED_FILE = "plan-sign-out-failed";

/** What the person does when Uffici could not end a plan's sign-in: one sentence everywhere. */
export const PLAN_SIGN_OUT_REMEDY =
	"At your Grok account, remove this device's sign-in; if it lists more than one, remove them all and sign in again.";

/** An access token with less than this left is renewed before a process takes it (it lives 6 h). */
export const RENEW_BELOW_MS = 4 * 60 * 60_000;
/** How long one call to the issuer may take. */
export const ISSUER_TIMEOUT_MS = 30_000;

/** The new login `uffici sign-in` writes in the plan's folder before it replaces the session. */
export const NEXT_LOGIN_FILE = "next-auth.json";

/**
 * The fields a planted copy keeps: what the program needs to use the access token, and no
 * personal detail beyond the account's opaque ids.
 */
export const KEPT_FIELDS = [
	"key",
	"auth_mode",
	"create_time",
	"user_id",
	"expires_at",
	"oidc_issuer",
	"oidc_client_id",
	"principal_type",
	"principal_id",
	"team_id",
	"team_role",
	"organization_id",
	"organization_role",
	"user_blocked_reason",
	"team_blocked_reasons",
	"coding_data_retention_opt_out",
	"coding_data_team",
	"team_zero_data_retention",
	"can_administer_team",
] as const;

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Where the plan's session sits for an instance home. */
export function planAuthFile(instanceHome: string): string {
	return join(instanceHome, PLAN_DIR, AUTH_FILE);
}

/** The plan's one session in the program's file: its key and the session's fields. */
export interface PlanEntry {
	readonly name: string;
	readonly fields: Json;
}

/** Reads the plan's file: exactly one OIDC session with a token and a refresh token, else `null`. */
export function readPlanEntry(file: string): PlanEntry | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(file, "utf8"));
	} catch {
		return null;
	}
	if (!isObject(parsed)) return null;
	const sessions = Object.entries(parsed).filter(
		([, value]) =>
			isObject(value) &&
			value.auth_mode === "oidc" &&
			typeof value.key === "string" &&
			value.key !== "" &&
			typeof value.refresh_token === "string" &&
			value.refresh_token !== "",
	);
	if (sessions.length !== 1) return null;
	const [name, fields] = sessions[0] as [string, Json];
	return { name, fields };
}

/** Whether a plan's session is there to use: never its content. */
export function hasPlanSession(instanceHome: string): boolean {
	return readPlanEntry(planAuthFile(instanceHome)) !== null;
}

/** The access token's expiry, read from the session's own `expires_at`; `null` if unreadable. */
export function expiresAt(entry: PlanEntry): number | null {
	const value = entry.fields.expires_at;
	if (typeof value !== "string") return null;
	const time = Date.parse(value);
	return Number.isNaN(time) ? null : time;
}

/** The planted copy: the access token and the kept fields alone, under the session's own name. */
export function plantedCopy(entry: PlanEntry): Json {
	const kept: Json = {};
	for (const field of KEPT_FIELDS) {
		if (field in entry.fields) kept[field] = entry.fields[field];
	}
	return { [entry.name]: kept };
}

/** Writes `text` into `file` whole, owner-only, through a sibling and a rename. */
function writeWhole(file: string, text: string): void {
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	const next = `${file}.new`;
	rmSync(next, { force: true });
	writeFileSync(next, text, { mode: 0o600 });
	chmodSync(next, 0o600);
	renameSync(next, file);
}

/** What a renewal answered. */
export type RenewOutcome = "renewed" | "kept" | "refused" | "unavailable";

/** The issuer's token call, injected in tests. */
export type IssuerFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface PlanSessionOptions {
	readonly instanceHome: string;
	/** The development seam's loopback origin, honoured as the issuer in a development build. */
	readonly devIssuer?: string | undefined;
	readonly fetch?: IssuerFetch;
	readonly now?: () => number;
	/** How long one issuer call may take; {@link ISSUER_TIMEOUT_MS} when unset. */
	readonly timeoutMs?: number;
}

/** The issuer a session may be renewed or revoked at; `null` for any other. */
export function trustedIssuer(entry: PlanEntry, devIssuer: string | undefined): string | null {
	const issuer = entry.fields.oidc_issuer;
	if (issuer === ISSUER) return ISSUER;
	if (devIssuer !== undefined && issuer === devIssuer) return devIssuer;
	return null;
}

async function callIssuer(
	options: PlanSessionOptions,
	url: string,
	body: Record<string, string>,
): Promise<Response | null> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? ISSUER_TIMEOUT_MS);
	try {
		return await (options.fetch ?? fetch)(url, {
			method: "POST",
			headers: {
				"content-type": "application/x-www-form-urlencoded",
				accept: "application/json",
			},
			body: new URLSearchParams(body).toString(),
			redirect: "error",
			signal: controller.signal,
		});
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
	}
}

/** The plan's session as the multiplexer keeps it: renewed, planted and removed. */
export class PlanSession {
	private readonly options: PlanSessionOptions;
	private renewing: Promise<RenewOutcome> | undefined;

	constructor(options: PlanSessionOptions) {
		this.options = options;
	}

	private get file(): string {
		return planAuthFile(this.options.instanceHome);
	}

	private now(): number {
		return (this.options.now ?? Date.now)();
	}

	/** Renews the access token when it is near its end; one renewal at a time. */
	renewIfNeeded(): Promise<RenewOutcome> {
		this.renewing ??= this.renew().finally(() => {
			this.renewing = undefined;
		});
		return this.renewing;
	}

	private async renew(): Promise<RenewOutcome> {
		const entry = readPlanEntry(this.file);
		if (entry === null) return "unavailable";
		const expiry = expiresAt(entry);
		if (expiry !== null && expiry - this.now() >= RENEW_BELOW_MS) return "kept";
		const issuer = trustedIssuer(entry, this.options.devIssuer);
		const clientId = entry.fields.oidc_client_id;
		if (issuer === null || typeof clientId !== "string" || clientId === "") return "unavailable";
		const answer = await callIssuer(this.options, `${issuer}/oauth2/token`, {
			grant_type: "refresh_token",
			refresh_token: entry.fields.refresh_token as string,
			client_id: clientId,
		});
		if (answer === null) return "unavailable";
		// 🔴 A login (or another renewal) that replaced the session while this one was out
		// wins, whatever the issuer answered: the stored refresh token must still be the one
		// sent, else nothing is written, a refusal included (#3972 review).
		if (readPlanEntry(this.file)?.fields.refresh_token !== entry.fields.refresh_token) {
			return "kept";
		}
		let body: unknown;
		try {
			body = await answer.json();
		} catch {
			body = undefined;
		}
		if (!answer.ok) {
			if (isObject(body) && body.error === "invalid_grant") {
				writeFileSync(join(this.options.instanceHome, PLAN_REFUSED_FILE), "", { mode: 0o600 });
				return "refused";
			}
			return "unavailable";
		}
		if (!isObject(body) || typeof body.access_token !== "string" || body.access_token === "") {
			return "unavailable";
		}
		const seconds = typeof body.expires_in === "number" ? body.expires_in : 6 * 60 * 60;
		const now = this.now();
		const renewed: Json = {
			...entry.fields,
			key: body.access_token,
			create_time: new Date(now).toISOString(),
			expires_at: new Date(now + seconds * 1000).toISOString(),
			...(typeof body.refresh_token === "string" && body.refresh_token !== ""
				? { refresh_token: body.refresh_token }
				: {}),
		};
		if (readPlanEntry(this.file)?.fields.refresh_token !== entry.fields.refresh_token) {
			return "kept";
		}
		// The whole file again: the program's own login may keep other entries beside it.
		let whole: Json = {};
		try {
			const parsed: unknown = JSON.parse(readFileSync(this.file, "utf8"));
			if (isObject(parsed)) whole = parsed;
		} catch {
			whole = {};
		}
		writeWhole(this.file, `${JSON.stringify({ ...whole, [entry.name]: renewed }, null, 2)}\n`);
		rmSync(join(this.options.instanceHome, PLAN_REFUSED_FILE), { force: true });
		return "renewed";
	}

	/** Plants the token-only copy in a program home, renewed first; answers whether it planted one. */
	async plant(home: string): Promise<boolean> {
		await this.renewIfNeeded();
		const entry = readPlanEntry(this.file);
		if (entry === null) {
			PlanSession.remove(home);
			return false;
		}
		writeWhole(join(home, AUTH_FILE), `${JSON.stringify(plantedCopy(entry))}\n`);
		return true;
	}

	/** Removes a program home's planted copy, and what the program left beside it. */
	static remove(home: string): void {
		for (const name of [AUTH_FILE, `${AUTH_FILE}.new`, `${AUTH_FILE}.lock`]) {
			const path = join(home, name);
			if (lstatSync(path, { throwIfNoEntry: false }) !== undefined) rmSync(path, { force: true });
		}
	}
}

/** Revokes the refresh token one session file holds; answers whether the issuer accepted it. */
async function revokeSessionFile(
	options: PlanSessionOptions,
	file: string,
): Promise<"revoked" | "failed"> {
	const entry = readPlanEntry(file);
	const issuer = entry === null ? null : trustedIssuer(entry, options.devIssuer);
	const clientId = entry?.fields.oidc_client_id;
	if (entry === null || issuer === null || typeof clientId !== "string" || clientId === "") {
		return "failed";
	}
	const answer = await callIssuer(options, `${issuer}/oauth2/revoke`, {
		token: entry.fields.refresh_token as string,
		token_type_hint: "refresh_token",
		client_id: clientId,
	});
	return answer?.ok === true ? "revoked" : "failed";
}

/** Records the outcome of a sign-out, so the doctor can tell the person when one failed. */
function recordSignOut(options: PlanSessionOptions, outcome: "revoked" | "failed"): void {
	const failedMarker = join(options.instanceHome, PLAN_SIGN_OUT_FAILED_FILE);
	if (outcome === "revoked") rmSync(failedMarker, { force: true });
	else writeFileSync(failedMarker, "", { mode: 0o600 });
}

/**
 * 🔴 Ends the plan's session: its refresh token revoked at the issuer, then the file
 * removed. A revoke that failed is RECORDED (`PLAN_SIGN_OUT_FAILED_FILE`), so the doctor
 * tells the person to end the device's sign-in at their Grok account: the file goes
 * either way, the issuer's grant may not. Under `"all"`, a login an interrupted sign-in
 * left in its side file is revoked too, beside the session in force (#3972 review).
 * Answers whether every revoke was accepted.
 */
export async function endPlanSession(
	options: PlanSessionOptions,
	/** `"session"`: the session in force alone, for a new login about to replace it. */
	scope: "all" | "session" = "all",
): Promise<"revoked" | "failed" | "none"> {
	const candidates =
		scope === "session"
			? [planAuthFile(options.instanceHome)]
			: [planAuthFile(options.instanceHome), join(options.instanceHome, PLAN_DIR, NEXT_LOGIN_FILE)];
	const files = candidates.filter((file) => existsSync(file));
	if (files.length === 0) {
		if (scope === "all") {
			rmSync(join(options.instanceHome, PLAN_DIR), { recursive: true, force: true });
		}
		return "none";
	}
	// In parallel, so an uninstall's bound covers every revoke at once.
	const outcomes = await Promise.all(files.map((file) => revokeSessionFile(options, file)));
	const outcome = outcomes.every((one) => one === "revoked") ? "revoked" : "failed";
	// A new login's replacement only ever ADDS a failure: one recorded earlier in the same
	// sign-in, or before it, is told by the sign-in step itself (#3972 review).
	if (scope === "all" || outcome === "failed") recordSignOut(options, outcome);
	rmSync(join(options.instanceHome, PLAN_DIR), { recursive: true, force: true });
	rmSync(join(options.instanceHome, PLAN_REFUSED_FILE), { force: true });
	return outcome;
}

/**
 * 🔴 Ends a login an interrupted sign-in left in the side file, before a new sign-in
 * writes there: revoked at the issuer, its failure recorded, then removed. The session in
 * force is left as it is. Answers whether the revoke was accepted.
 */
export async function endLeftoverLogin(
	options: PlanSessionOptions,
): Promise<"revoked" | "failed" | "none"> {
	const file = join(options.instanceHome, PLAN_DIR, NEXT_LOGIN_FILE);
	if (!existsSync(file)) return "none";
	const outcome = await revokeSessionFile(options, file);
	if (outcome === "failed") recordSignOut(options, "failed");
	rmSync(file, { force: true });
	return outcome;
}

/**
 * 🔴 Replaces the plan's session with a new login written at `nextFile`: the old one is
 * ended at the issuer first (`endPlanSession`, its failure recorded and never a recorded
 * failure cleared: the sign-in step tells it), then the new one takes the plan's file.
 * Answers false, changing nothing, when `nextFile` holds no session.
 */
export async function replacePlanSession(
	options: PlanSessionOptions,
	nextFile: string,
): Promise<boolean> {
	if (readPlanEntry(nextFile) === null) return false;
	const text = readFileSync(nextFile, "utf8");
	await endPlanSession(options, "session");
	rmSync(join(options.instanceHome, PLAN_REFUSED_FILE), { force: true });
	writeWhole(planAuthFile(options.instanceHome), text);
	return true;
}

const LOOPBACK_API = /^(http:\/\/(?:127\.0\.0\.1|localhost):[1-9][0-9]{0,4})\/v1$/;

/**
 * The development issuer: the model seam's loopback origin, which a start sets only in a
 * development plugin directory (`GROK_XAI_API_BASE_URL`); anything else names none.
 */
export function devIssuerOf(apiBase: string | undefined): string | undefined {
	return apiBase === undefined ? undefined : LOOPBACK_API.exec(apiBase)?.[1];
}

/**
 * A session open this long is opened again before its next prompt: its process took a
 * token with at least `RENEW_BELOW_MS` left, so it never prompts on an expired one.
 */
export const PLAN_REOPEN_AFTER_MS = 3 * 60 * 60_000;

/** Whether the issuer refused the plan's session at its last renewal. */
export function planRefused(instanceHome: string): boolean {
	return existsSync(join(instanceHome, PLAN_REFUSED_FILE));
}

/** Whether ending the plan's session could not revoke it at the issuer. */
export function planSignOutFailed(instanceHome: string): boolean {
	return existsSync(join(instanceHome, PLAN_SIGN_OUT_FAILED_FILE));
}
