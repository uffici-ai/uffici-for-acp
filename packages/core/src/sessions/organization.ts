/**
 * The organization the harness instance was last used under (#3427 requirement 13):
 * `instance-organization.json` in the plugin's data directory, `{organizationId}`. At
 * every hello the companion's `organizationId` is compared with it; a different one
 * owes the instance's clear — every harness session and the sign-in — before a brief is
 * answered, and the new id is written only once that clear succeeded. An absent id in
 * the hello is no change; no recorded id is recorded and removes nothing.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The file, in the plugin's data directory. */
export const INSTANCE_ORGANIZATION_FILE = "instance-organization.json";

/** The longest id read back: an opaque id, never more. */
const MAX_ID_LENGTH = 256;

/** What a hello's organization means for the instance. */
export type OrganizationChange =
	| { readonly kind: "none" }
	| { readonly kind: "first"; readonly organizationId: string }
	| { readonly kind: "unchanged" }
	| { readonly kind: "changed"; readonly organizationId: string };

/** The recorded id, or undefined when there is none or it cannot be read. */
export function readInstanceOrganization(dataDir: string): string | undefined {
	const path = join(dataDir, INSTANCE_ORGANIZATION_FILE);
	if (!existsSync(path)) return undefined;
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
		const id =
			typeof parsed === "object" && parsed !== null
				? (parsed as Record<string, unknown>).organizationId
				: undefined;
		return typeof id === "string" && id !== "" && id.length <= MAX_ID_LENGTH ? id : undefined;
	} catch {
		return undefined;
	}
}

/** Records the id: written to a temporary file and renamed, mode 0600. */
export function writeInstanceOrganization(dataDir: string, organizationId: string): void {
	mkdirSync(dataDir, { recursive: true });
	const path = join(dataDir, INSTANCE_ORGANIZATION_FILE);
	const temp = `${path}.tmp`;
	writeFileSync(temp, `${JSON.stringify({ organizationId })}\n`, { mode: 0o600 });
	renameSync(temp, path);
}

/** Compares a hello's `organizationId` with the recorded one. */
export function organizationChange(
	dataDir: string,
	hello: Readonly<Record<string, unknown>>,
): OrganizationChange {
	const id = hello.organizationId;
	if (typeof id !== "string" || id === "") return { kind: "none" };
	const recorded = readInstanceOrganization(dataDir);
	if (recorded === undefined) return { kind: "first", organizationId: id };
	return recorded === id ? { kind: "unchanged" } : { kind: "changed", organizationId: id };
}
