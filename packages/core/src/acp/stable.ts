/**
 * What the core may call of ACP: the stable v1 schema of the protocol library's
 * 2.12.0 line (#3258 requirement 22). A test reads every call the core makes and
 * fails on a method or a request field outside this list unless the call site names
 * a row of the contract probe that proves it (a comment `probe-row: <name>`).
 */

/** The stable methods, with the request fields each may carry. */
export const STABLE_METHODS: Readonly<Record<string, readonly string[]>> = {
	initialize: ["protocolVersion", "clientCapabilities", "clientInfo"],
	authenticate: ["methodId"],
	logout: [],
	"session/new": ["cwd", "additionalDirectories", "mcpServers", "systemPrompt"],
	"session/load": ["mcpServers", "cwd", "additionalDirectories", "sessionId", "systemPrompt"],
	"session/list": ["cwd", "cursor"],
	"session/delete": ["sessionId"],
	"session/resume": ["sessionId", "cwd", "additionalDirectories", "mcpServers", "systemPrompt"],
	"session/close": ["sessionId"],
	"session/set_mode": ["sessionId", "modeId"],
	"session/set_config_option": ["sessionId", "configId", "value"],
	"session/prompt": ["sessionId", "prompt"],
	"session/cancel": ["sessionId"],
};

/** The stable methods an agent may call on the client, which the core answers. */
export const STABLE_AGENT_METHODS: readonly string[] = [
	"session/request_permission",
	"session/update",
	"elicitation/create",
	"elicitation/complete",
	"fs/read_text_file",
	"fs/write_text_file",
	"terminal/create",
	"terminal/output",
	"terminal/release",
	"terminal/wait_for_exit",
	"terminal/kill",
];
