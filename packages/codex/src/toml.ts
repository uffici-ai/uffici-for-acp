/**
 * The one TOML library the package writes and reads `config.toml` with: smol-toml,
 * bundled. The file is written WHOLE, never patched.
 */

import { createHash } from "node:crypto";

import { parse, stringify } from "smol-toml";

import type { ConfigTable } from "./config.ts";

/** The text of `config.toml` for `config`. */
export function configText(config: ConfigTable): string {
	return `${stringify(config)}\n`;
}

/** `config.toml`'s text, read back. */
export function parseConfig(text: string): Record<string, unknown> {
	return parse(text) as Record<string, unknown>;
}

/** The hash the data directory keeps of what was written: sha256, hex. */
export function configHash(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}
