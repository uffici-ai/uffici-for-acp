/**
 * 🔴 A Grok plan's session, kept by Uffici on the machine: read, renewed at the one
 * issuer, planted as a token-only copy, removed, and ended at the issuer.
 */

import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
	AUTH_FILE,
	devIssuerOf,
	endLeftoverLogin,
	endPlanSession,
	expiresAt,
	hasPlanSession,
	ISSUER,
	type IssuerFetch,
	KEPT_FIELDS,
	NEXT_LOGIN_FILE,
	PLAN_DIR,
	PLAN_REFUSED_FILE,
	PLAN_SIGN_OUT_FAILED_FILE,
	PlanSession,
	planAuthFile,
	planRefused,
	planSignOutFailed,
	plantedCopy,
	RENEW_BELOW_MS,
	readPlanEntry,
	replacePlanSession,
	trustedIssuer,
} from "../src/plan-session.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const NOW = Date.parse("2026-12-29T12:00:00Z");
const NAME = `${ISSUER}::user-1`;

function home(): string {
	const dir = mkdtempSync(join(tmpdir(), "grok-plan-"));
	dirs.push(dir);
	return dir;
}

function session(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		key: "access-1",
		auth_mode: "oidc",
		create_time: "2026-12-29T08:00:00Z",
		user_id: "user-1",
		email: "person@example.com",
		first_name: "Ada",
		profile_image_asset_id: "img",
		principal_type: "user",
		principal_id: "p-1",
		team_id: "t-1",
		coding_data_retention_opt_out: true,
		refresh_token: "refresh-1",
		expires_at: new Date(NOW + 60_000).toISOString(),
		oidc_issuer: ISSUER,
		oidc_client_id: "client-1",
		...overrides,
	};
}

function writePlan(instanceHome: string, file: Record<string, unknown>): string {
	const path = planAuthFile(instanceHome);
	mkdirSync(join(instanceHome, PLAN_DIR), { recursive: true });
	writeFileSync(path, JSON.stringify(file));
	return path;
}

/** A stand-in issuer: records each call, answers as `answer` says. */
function issuer(answer: (url: string, body: URLSearchParams) => Response | Promise<Response>) {
	const calls: { url: string; body: URLSearchParams }[] = [];
	const fetch: IssuerFetch = async (url, init) => {
		const body = new URLSearchParams(String(init.body));
		calls.push({ url, body });
		return answer(url, body);
	};
	return { calls, fetch };
}

const json = (status: number, body: unknown) =>
	new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("the plan's file", () => {
	it("reads exactly one OIDC session holding a token and a refresh token", () => {
		const dir = home();
		expect(readPlanEntry(join(dir, "none.json"))).toBeNull();
		const path = writePlan(dir, { [NAME]: session(), other: { auth_mode: "api_key", key: "k" } });
		expect(readPlanEntry(path)?.name).toBe(NAME);
		expect(hasPlanSession(dir)).toBe(true);
		writePlan(dir, { [NAME]: session(), b: session() });
		expect(readPlanEntry(path)).toBeNull();
		writePlan(dir, { [NAME]: session({ refresh_token: "" }) });
		expect(readPlanEntry(path)).toBeNull();
		writePlan(dir, { [NAME]: session({ key: "" }) });
		expect(readPlanEntry(path)).toBeNull();
		writePlan(dir, [] as unknown as Record<string, unknown>);
		expect(readPlanEntry(path)).toBeNull();
		writeFileSync(path, "not json");
		expect(readPlanEntry(path)).toBeNull();
		expect(hasPlanSession(dir)).toBe(false);
	});

	it("reads the expiry, and none from a missing or unreadable one", () => {
		expect(expiresAt({ name: NAME, fields: session() })).toBe(NOW + 60_000);
		expect(expiresAt({ name: NAME, fields: session({ expires_at: undefined }) })).toBeNull();
		expect(expiresAt({ name: NAME, fields: session({ expires_at: "soon" }) })).toBeNull();
	});

	it("🔴 plants the token and the account's ids alone: no refresh token, name, address or picture", () => {
		const copy = plantedCopy({ name: NAME, fields: session() });
		const kept = copy[NAME] as Record<string, unknown>;
		expect(Object.keys(copy)).toEqual([NAME]);
		expect(kept.key).toBe("access-1");
		for (const field of ["refresh_token", "email", "first_name", "profile_image_asset_id"]) {
			expect(kept).not.toHaveProperty(field);
		}
		expect(
			Object.keys(kept).every((field) => (KEPT_FIELDS as readonly string[]).includes(field)),
		).toBe(true);
	});

	it("trusts the one issuer, or the development seam's origin, and no other", () => {
		const entry = (oidc_issuer: string) => ({ name: NAME, fields: session({ oidc_issuer }) });
		expect(trustedIssuer(entry(ISSUER), undefined)).toBe(ISSUER);
		expect(trustedIssuer(entry("https://evil.example"), undefined)).toBeNull();
		expect(trustedIssuer(entry("http://127.0.0.1:4000"), "http://127.0.0.1:4000")).toBe(
			"http://127.0.0.1:4000",
		);
		expect(trustedIssuer(entry("http://127.0.0.1:4000"), undefined)).toBeNull();
		expect(devIssuerOf("http://127.0.0.1:4000/v1")).toBe("http://127.0.0.1:4000");
		expect(devIssuerOf("http://localhost:9/v1")).toBe("http://localhost:9");
		expect(devIssuerOf("https://api.x.ai/v1")).toBeUndefined();
		expect(devIssuerOf(undefined)).toBeUndefined();
	});
});

describe("🔴 renewing the access token", () => {
	it("keeps a token with enough left, and calls no issuer", async () => {
		const dir = home();
		writePlan(dir, {
			[NAME]: session({ expires_at: new Date(NOW + RENEW_BELOW_MS).toISOString() }),
		});
		const stand = issuer(() => json(500, {}));
		const plan = new PlanSession({ instanceHome: dir, fetch: stand.fetch, now: () => NOW });
		expect(await plan.renewIfNeeded()).toBe("kept");
		expect(stand.calls).toEqual([]);
	});

	it("renews near its end at the issuer, keeping the rest of the file, and once for callers at once", async () => {
		const dir = home();
		const path = writePlan(dir, { [NAME]: session(), beside: { kept: true } });
		writeFileSync(join(dir, PLAN_REFUSED_FILE), "");
		const stand = issuer(() =>
			json(200, { access_token: "access-2", refresh_token: "refresh-2", expires_in: 21600 }),
		);
		const plan = new PlanSession({ instanceHome: dir, fetch: stand.fetch, now: () => NOW });
		const [a, b] = await Promise.all([plan.renewIfNeeded(), plan.renewIfNeeded()]);
		expect([a, b]).toEqual(["renewed", "renewed"]);
		expect(stand.calls).toHaveLength(1);
		expect(stand.calls[0]?.url).toBe(`${ISSUER}/oauth2/token`);
		expect(Object.fromEntries(stand.calls[0]?.body ?? [])).toEqual({
			grant_type: "refresh_token",
			refresh_token: "refresh-1",
			client_id: "client-1",
		});
		const file = JSON.parse(readFileSync(path, "utf8")) as Record<string, Record<string, unknown>>;
		expect(file.beside).toEqual({ kept: true });
		expect(file[NAME]).toMatchObject({
			key: "access-2",
			refresh_token: "refresh-2",
			email: "person@example.com",
			expires_at: new Date(NOW + 21600_000).toISOString(),
			create_time: new Date(NOW).toISOString(),
		});
		expect(statSync(path).mode & 0o777).toBe(0o600);
		expect(planRefused(dir)).toBe(false);
	});

	it("keeps the refresh token the issuer did not rotate, and takes six hours when it names none", async () => {
		const dir = home();
		const path = writePlan(dir, { [NAME]: session({ expires_at: undefined }) });
		const stand = issuer(() => json(200, { access_token: "access-2" }));
		const plan = new PlanSession({ instanceHome: dir, fetch: stand.fetch, now: () => NOW });
		expect(await plan.renewIfNeeded()).toBe("renewed");
		const file = JSON.parse(readFileSync(path, "utf8")) as Record<string, Record<string, unknown>>;
		expect(file[NAME]?.refresh_token).toBe("refresh-1");
		expect(file[NAME]?.expires_at).toBe(new Date(NOW + 6 * 3600_000).toISOString());
	});

	it("records a session the issuer refused, and nothing for an outage", async () => {
		const dir = home();
		writePlan(dir, { [NAME]: session() });
		const refusing = new PlanSession({
			instanceHome: dir,
			fetch: issuer(() => json(400, { error: "invalid_grant" })).fetch,
			now: () => NOW,
		});
		expect(await refusing.renewIfNeeded()).toBe("refused");
		expect(planRefused(dir)).toBe(true);
		rmSync(join(dir, PLAN_REFUSED_FILE));
		for (const answer of [
			() => json(503, { error: "unavailable" }),
			() => new Response("<html>", { status: 500 }),
			() => json(200, { token_type: "Bearer" }),
			() => new Response("not json", { status: 200 }),
			() => Promise.reject(new Error("offline")),
		]) {
			const plan = new PlanSession({
				instanceHome: dir,
				fetch: issuer(answer).fetch,
				now: () => NOW,
			});
			expect(await plan.renewIfNeeded()).toBe("unavailable");
		}
		expect(planRefused(dir)).toBe(false);
	});

	it("🔴 never sends the refresh token to an issuer it does not trust, or without a client", async () => {
		const dir = home();
		const stand = issuer(() => json(200, { access_token: "x" }));
		const plan = new PlanSession({ instanceHome: dir, fetch: stand.fetch, now: () => NOW });
		expect(await plan.renewIfNeeded()).toBe("unavailable");
		writePlan(dir, { [NAME]: session({ oidc_issuer: "https://evil.example" }) });
		expect(await plan.renewIfNeeded()).toBe("unavailable");
		writePlan(dir, { [NAME]: session({ oidc_client_id: "" }) });
		expect(await plan.renewIfNeeded()).toBe("unavailable");
		expect(stand.calls).toEqual([]);
	});

	it("renews at the development seam's origin in a development build", async () => {
		const dir = home();
		writePlan(dir, { [NAME]: session({ oidc_issuer: "http://127.0.0.1:4000" }) });
		const stand = issuer(() => json(200, { access_token: "access-2" }));
		const plan = new PlanSession({
			instanceHome: dir,
			devIssuer: "http://127.0.0.1:4000",
			fetch: stand.fetch,
			now: () => NOW,
		});
		expect(await plan.renewIfNeeded()).toBe("renewed");
		expect(stand.calls[0]?.url).toBe("http://127.0.0.1:4000/oauth2/token");
	});
});

describe("🔴 planting and removing a process's copy", () => {
	it("plants the renewed token-only copy owner-only, and removes it with what the program left", async () => {
		const dir = home();
		writePlan(dir, { [NAME]: session() });
		const programHome = join(dir, "homes", "a");
		const plan = new PlanSession({
			instanceHome: dir,
			fetch: issuer(() => json(200, { access_token: "access-2" })).fetch,
			now: () => NOW,
		});
		expect(await plan.plant(programHome)).toBe(true);
		const planted = join(programHome, AUTH_FILE);
		expect(statSync(planted).mode & 0o777).toBe(0o600);
		const copy = JSON.parse(readFileSync(planted, "utf8")) as Record<
			string,
			Record<string, unknown>
		>;
		expect(copy[NAME]?.key).toBe("access-2");
		expect(JSON.stringify(copy)).not.toContain("refresh");
		expect(JSON.stringify(copy)).not.toContain("person@example.com");
		writeFileSync(join(programHome, `${AUTH_FILE}.lock`), "");
		PlanSession.remove(programHome);
		expect(existsSync(planted)).toBe(false);
		expect(existsSync(join(programHome, `${AUTH_FILE}.lock`))).toBe(false);
		PlanSession.remove(programHome);
	});

	it("plants nothing, and removes a stale copy, when no session is there", async () => {
		const dir = home();
		const programHome = join(dir, "homes", "a");
		mkdirSync(programHome, { recursive: true });
		writeFileSync(join(programHome, AUTH_FILE), "{}");
		const plan = new PlanSession({ instanceHome: dir, now: () => NOW });
		expect(await plan.plant(programHome)).toBe(false);
		expect(existsSync(join(programHome, AUTH_FILE))).toBe(false);
	});
});

describe("🔴 a renewal racing a new login (#3972 review)", () => {
	it("writes nothing when the stored session changed while the renewal was out", async () => {
		const dir = home();
		const path = writePlan(dir, { [NAME]: session() });
		const stand = issuer(() => {
			// A login replaced the session while the issuer answered.
			writeFileSync(path, JSON.stringify({ [NAME]: session({ refresh_token: "login-2" }) }));
			return json(200, { access_token: "access-2", refresh_token: "refresh-2" });
		});
		const plan = new PlanSession({ instanceHome: dir, fetch: stand.fetch, now: () => NOW });
		expect(await plan.renewIfNeeded()).toBe("kept");
		expect(readPlanEntry(path)?.fields.refresh_token).toBe("login-2");
		expect(readPlanEntry(path)?.fields.key).toBe("access-1");
	});

	it("never marks the new login refused for the old session's refusal", async () => {
		const dir = home();
		const path = writePlan(dir, { [NAME]: session() });
		const stand = issuer(() => {
			writeFileSync(path, JSON.stringify({ [NAME]: session({ refresh_token: "login-2" }) }));
			return json(400, { error: "invalid_grant" });
		});
		const plan = new PlanSession({ instanceHome: dir, fetch: stand.fetch, now: () => NOW });
		expect(await plan.renewIfNeeded()).toBe("kept");
		expect(planRefused(dir)).toBe(false);
		expect(readPlanEntry(path)?.fields.refresh_token).toBe("login-2");
	});
});

describe("🔴 replacing the plan's session with a new login (#3972 review)", () => {
	function next(dir: string, refreshToken: string): string {
		mkdirSync(join(dir, PLAN_DIR), { recursive: true });
		const file = join(dir, PLAN_DIR, "next-auth.json");
		writeFileSync(file, JSON.stringify({ [NAME]: session({ refresh_token: refreshToken }) }));
		return file;
	}

	it("revokes the earlier session, then the new login takes the plan's file", async () => {
		const dir = home();
		writePlan(dir, { [NAME]: session() });
		const file = next(dir, "refresh-new");
		writeFileSync(join(dir, PLAN_REFUSED_FILE), "");
		const stand = issuer(() => new Response(null, { status: 200 }));
		expect(await replacePlanSession({ instanceHome: dir, fetch: stand.fetch }, file)).toBe(true);
		expect(stand.calls.map((call) => call.body.get("token"))).toEqual(["refresh-1"]);
		expect(readPlanEntry(planAuthFile(dir))?.fields.refresh_token).toBe("refresh-new");
		expect(planRefused(dir)).toBe(false);
		expect(planSignOutFailed(dir)).toBe(false);
	});

	it("records an earlier session it could not revoke, and still takes the new login", async () => {
		const dir = home();
		writePlan(dir, { [NAME]: session() });
		const file = next(dir, "refresh-new");
		const stand = issuer(() => json(503, {}));
		expect(await replacePlanSession({ instanceHome: dir, fetch: stand.fetch }, file)).toBe(true);
		expect(planSignOutFailed(dir)).toBe(true);
		expect(readPlanEntry(planAuthFile(dir))?.fields.refresh_token).toBe("refresh-new");
	});

	it("changes nothing for a login that left no session", async () => {
		const dir = home();
		writePlan(dir, { [NAME]: session() });
		mkdirSync(join(dir, PLAN_DIR), { recursive: true });
		const file = join(dir, PLAN_DIR, "next-auth.json");
		writeFileSync(file, "{}");
		const stand = issuer(() => json(200, {}));
		expect(await replacePlanSession({ instanceHome: dir, fetch: stand.fetch }, file)).toBe(false);
		expect(stand.calls).toEqual([]);
		expect(readPlanEntry(planAuthFile(dir))?.fields.refresh_token).toBe("refresh-1");
	});
});

describe("🔴 ending the plan's session", () => {
	it("revokes the refresh token at the issuer, then removes the plan's folder", async () => {
		const dir = home();
		writePlan(dir, { [NAME]: session() });
		writeFileSync(join(dir, PLAN_REFUSED_FILE), "");
		writeFileSync(join(dir, PLAN_SIGN_OUT_FAILED_FILE), "");
		const stand = issuer(() => new Response(null, { status: 200 }));
		expect(await endPlanSession({ instanceHome: dir, fetch: stand.fetch })).toBe("revoked");
		expect(stand.calls[0]?.url).toBe(`${ISSUER}/oauth2/revoke`);
		expect(Object.fromEntries(stand.calls[0]?.body ?? [])).toEqual({
			token: "refresh-1",
			token_type_hint: "refresh_token",
			client_id: "client-1",
		});
		expect(existsSync(join(dir, PLAN_DIR))).toBe(false);
		expect(planRefused(dir)).toBe(false);
		expect(planSignOutFailed(dir)).toBe(false);
	});

	it("records a revoke that failed or could not be sent, and removes the folder either way", async () => {
		for (const [file, answer] of [
			[{ [NAME]: session() }, () => json(503, {})],
			[{ [NAME]: session() }, () => Promise.reject(new Error("offline"))],
			[{ [NAME]: session({ oidc_issuer: "https://evil.example" }) }, () => json(200, {})],
			[{ broken: true }, () => json(200, {})],
		] as const) {
			const dir = home();
			writePlan(dir, file as Record<string, unknown>);
			const stand = issuer(answer as () => Response);
			expect(await endPlanSession({ instanceHome: dir, fetch: stand.fetch })).toBe("failed");
			expect(planSignOutFailed(dir)).toBe(true);
			expect(existsSync(join(dir, PLAN_DIR))).toBe(false);
		}
	});

	it("revokes a login an interrupted sign-in left in its side file", async () => {
		const dir = home();
		mkdirSync(join(dir, PLAN_DIR), { recursive: true });
		writeFileSync(
			join(dir, PLAN_DIR, NEXT_LOGIN_FILE),
			JSON.stringify({ [NAME]: session({ refresh_token: "half" }) }),
		);
		const stand = issuer(() => new Response(null, { status: 200 }));
		expect(await endPlanSession({ instanceHome: dir, fetch: stand.fetch })).toBe("revoked");
		expect(stand.calls[0]?.body.get("token")).toBe("half");
		expect(existsSync(join(dir, PLAN_DIR))).toBe(false);
	});

	it("🔴 revokes both the session in force and a leftover login, and records a failure of either (#3972 review)", async () => {
		const dir = home();
		mkdirSync(join(dir, PLAN_DIR), { recursive: true });
		writeFileSync(planAuthFile(dir), JSON.stringify({ [NAME]: session({ refresh_token: "old" }) }));
		writeFileSync(
			join(dir, PLAN_DIR, NEXT_LOGIN_FILE),
			JSON.stringify({ [NAME]: session({ refresh_token: "new" }) }),
		);
		const stand = issuer(
			(_url, body) => new Response(null, { status: body.get("token") === "new" ? 500 : 200 }),
		);
		expect(await endPlanSession({ instanceHome: dir, fetch: stand.fetch })).toBe("failed");
		expect(stand.calls.map((call) => call.body.get("token")).sort()).toEqual(["new", "old"]);
		expect(planSignOutFailed(dir)).toBe(true);
		expect(existsSync(join(dir, PLAN_DIR))).toBe(false);
	});

	it("🔴 revokes a leftover login before a new sign-in writes there, and keeps the session in force (#3972 review)", async () => {
		const dir = home();
		mkdirSync(join(dir, PLAN_DIR), { recursive: true });
		writeFileSync(
			planAuthFile(dir),
			JSON.stringify({ [NAME]: session({ refresh_token: "kept" }) }),
		);
		writeFileSync(
			join(dir, PLAN_DIR, NEXT_LOGIN_FILE),
			JSON.stringify({ [NAME]: session({ refresh_token: "left" }) }),
		);
		const stand = issuer(() => new Response(null, { status: 500 }));
		await endLeftoverLogin({ instanceHome: dir, fetch: stand.fetch });
		expect(stand.calls.map((call) => call.body.get("token"))).toEqual(["left"]);
		expect(existsSync(join(dir, PLAN_DIR, NEXT_LOGIN_FILE))).toBe(false);
		expect(existsSync(planAuthFile(dir))).toBe(true);
		expect(planSignOutFailed(dir)).toBe(true);
	});

	it("does nothing when no plan's session is there", async () => {
		const dir = home();
		const stand = issuer(() => json(200, {}));
		expect(await endPlanSession({ instanceHome: dir, fetch: stand.fetch })).toBe("none");
		expect(stand.calls).toEqual([]);
		expect(planSignOutFailed(dir)).toBe(false);
	});
});
