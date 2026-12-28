/**
 * A harness package's log rules (#3421 requirement 2), applied by the core after its bounds
 * and its wire-token check, to the plugin's lines and the harness's stderr alike: a path
 * inside the instance's credential store, and anything shaped like an email address (an
 * adapter holds the signed-in account's address; agent logs have no per-person erasure).
 * Key and token shapes are the companion's redactor's alone: this file holds no copy of any
 * of its patterns. One copy for every harness package.
 */

import { realpathSync } from "node:fs";

import type { LogEntry } from "../harness-package.ts";

/** What a credential-store path is replaced by. */
export const CREDENTIAL_PATH_MARK = "[credential-store path]";
/** What an email-shaped run is replaced by. */
export const EMAIL_MARK = "[email address]";

/** Anything shaped like an email address: never a name, a host or a key. */
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;

/** The real path of `path`, or `path` itself when it cannot be resolved (not there yet). */
function realPath(path: string): string {
	try {
		// Native: spelled as on disk, as the harness may print it (macOS ignores case).
		return realpathSync.native(path);
	} catch {
		return path;
	}
}

/** Escapes `text` for use inside a regular expression. */
function escaped(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The rules for one instance: `storeHome` is the folder its harness keeps its sign-in in
 * (`""` before any start: the email rule alone), `shipStderr` whether a `harness` line
 * ships at all: each package's own judgement of its adapter's stderr.
 */
export function credentialStoreLogRules(
	storeHome: string,
	shipStderr: boolean,
): (entry: LogEntry) => LogEntry | null {
	// A path that starts inside the store, up to the next whitespace or quote: by the home's
	// own spelling and, where a link stands on the way, by its real path too.
	const stores = [...new Set(storeHome === "" ? [] : [storeHome, realPath(storeHome)])].map(
		(home) => new RegExp(`${escaped(home)}[^\\s"']*`, "g"),
	);
	const scrub = (text: string): string => {
		let pathless = text;
		for (const store of stores) pathless = pathless.replace(store, CREDENTIAL_PATH_MARK);
		return pathless.replace(EMAIL, EMAIL_MARK);
	};
	const scrubValue = (value: unknown): unknown =>
		typeof value === "string" ? scrub(value) : value;
	return (entry) => {
		if (entry.source === "harness" && !shipStderr) return null;
		const out: Record<string, unknown> = {};
		for (const [key, value] of Object.entries(entry)) {
			if (key === "attrs" && typeof value === "object" && value !== null) {
				out.attrs = Object.fromEntries(
					Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, scrubValue(v)]),
				);
			} else if (key === "message") {
				out.message = scrubValue(value);
			} else {
				out[key] = value;
			}
		}
		return out;
	};
}
