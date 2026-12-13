/**
 * The two closed lists the drift check reads the Codex home by (#3261 requirement 19),
 * and the closed drift kinds. A name in neither list makes `start` refuse.
 */

/** The drift kinds this package reports. */
export const DRIFT_KINDS = [
	"config_hash",
	"unknown_file",
	"tool_server",
	"memory_file",
	"instruction_file",
	"history_file",
	"os_home_entry",
	"mode",
	"permission_request",
	"context_window",
	"machine_policy",
	"program_changed",
	"adapter_version",
	"dev_model_seam",
	"extra_folder",
] as const;
export type DriftKind = (typeof DRIFT_KINDS)[number];

/**
 * The kinds raised while the adapter runs, appended to `drift.json`. A reserved name
 * removed from a conversation's folder is NOT one (#3636): on Linux the pinned Codex's
 * bubblewrap leaves its synthetic mount targets there, and an agent's own command may make
 * one (`git init`) — the removal is the control working, counted per turn, never drift.
 * An older `drift.json` naming `folder_reserved` reads as none, since only these kinds are read.
 */
export const RUNNING_DRIFT_KINDS: readonly DriftKind[] = [
	"mode",
	"permission_request",
	"context_window",
];

/**
 * Every name Codex READS from its home as configuration or instructions, besides the
 * `config.toml` the package writes: removed when found, each by its kind.
 */
export const CONFIGURATION_NAMES: Readonly<Record<string, DriftKind>> = {
	"AGENTS.md": "instruction_file",
	"AGENTS.override.md": "instruction_file",
	prompts: "instruction_file",
	rules: "instruction_file",
	skills: "instruction_file",
	"hooks.json": "instruction_file",
	".env": "instruction_file",
	"requirements.toml": "instruction_file",
	"managed_config.toml": "instruction_file",
	memories: "memory_file",
	memories_v2: "memory_file",
	"history.jsonl": "history_file",
};

/**
 * Names Codex writes in its home itself (#3290's row `home-writes`, and the sign-in
 * file): never opened, hashed, moved or removed by the drift check. #3515 added what a
 * SIGNED-IN Codex 0.172.0 leaves after its first real turns — the sign-in's lock, the
 * model list's cache, its log and cache folders, the shell snapshots and its version
 * record — seen on the first real install and named in the pinned program. #3519 added
 * the sign-in file's own lock, seen beside `auth.json` on the same machine.
 */
export const HOME_OWN_NAMES: readonly string[] = [
	"auth.json",
	"auth.json.lock",
	"auth.lock",
	".login.lock",
	".sandbox_migration",
	".sqlite-maintenance.lock",
	"archived_sessions",
	"cache",
	"goals_1.sqlite",
	"installation_id",
	"log",
	"logs_2.sqlite",
	"mcp-oauth-locks",
	"memories_1.sqlite",
	"models_cache.json",
	"queue_1.sqlite",
	"session_index.jsonl",
	"session_index.jsonl.lock",
	"sessions",
	"shell_snapshots",
	"state_5.sqlite",
	"thread-writer-locks",
	"thread_history_1.sqlite",
	"tmp",
	"version.json",
];

/** The file the package writes in the Codex home. */
export const CONFIG_FILE = "config.toml";

/** How one top-level name of the Codex home is treated. */
export type HomeEntryVerdict =
	| { readonly kind: "own" }
	| { readonly kind: "config" }
	| { readonly kind: "configuration"; readonly drift: DriftKind }
	| { readonly kind: "unknown" };

/**
 * The files SQLite keeps beside a store it opens (#3460): Codex opens its stores in
 * write-ahead mode, so each own `*.sqlite` comes with its `-wal` and `-shm`, and a
 * rollback leaves a `-journal`. They are the store's own, never configuration.
 */
const SQLITE_SIDECAR = /^(.+\.sqlite)-(wal|shm|journal)$/;

/** Whether `name` is Codex's own: listed, or a sidecar of a listed SQLite store. */
function isOwnName(name: string): boolean {
	if (HOME_OWN_NAMES.includes(name)) return true;
	const store = SQLITE_SIDECAR.exec(name)?.[1];
	return store !== undefined && HOME_OWN_NAMES.includes(store);
}

/** The verdict on one top-level name of the Codex home. */
export function homeEntryVerdict(name: string): HomeEntryVerdict {
	if (name === CONFIG_FILE) return { kind: "config" };
	if (isOwnName(name)) return { kind: "own" };
	const drift = CONFIGURATION_NAMES[name];
	return drift === undefined ? { kind: "unknown" } : { kind: "configuration", drift };
}
