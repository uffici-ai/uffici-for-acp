/**
 * The seam between Uffici's tool server and the harness (#3260): what every way of
 * reaching the harness implements, so the server is written once and a seam added
 * later touches nothing above this file.
 *
 * A transport carries a server's list and its calls between the harness and the
 * server; it holds no logic, no tool list of its own and no conversation id. 🔴 No
 * transport opens a listening network socket: no TCP or HTTP listener, on loopback
 * or anywhere (requirement 2, pinned by a static test over the core's source).
 *
 * The contract probe picked the `acp` seam on the pinned adapter (#3290, `toolSeam`):
 * `AcpTransport` is the one built. The stdio shim stays as the issue's text.
 */

import type { AcpValue } from "../harness-package.ts";

/** One tool as the harness is shown it: the MCP `Tool` shape's three fields. */
export interface PresentedTool {
	readonly name: string;
	readonly description: string;
	readonly inputSchema: Readonly<Record<string, unknown>>;
}

/** What a call answers the harness: one text, and whether the model reads it as an error. */
export interface ToolAnswer {
	readonly text: string;
	readonly isError: boolean;
}

/**
 * The tool server as a transport sees it: its name, its list and a call. 🔴 Nothing
 * here names a conversation or a request: a call can only act for the conversation
 * the server was created for (requirement 8).
 */
export interface ToolEndpoint {
	readonly name: string;
	tools(): readonly PresentedTool[];
	call(name: string, args: unknown): Promise<ToolAnswer>;
}

/** One session's attachment of a server. */
export interface ServedTools {
	/** The session's one `mcpServers` entry; its `name` is the server's. */
	readonly entry: Readonly<Record<string, AcpValue>>;
	/** Tells the harness the server's list changed. */
	listChanged(): void;
	/** Detaches the server: no call reaches it afterwards. */
	close(): Promise<void>;
}

/** The ways of reaching the harness: what a package's `sessionOptions` names as `toolSeam`. */
export const TOOL_SEAMS = ["acp", "stdio_shim"] as const;
export type ToolSeam = (typeof TOOL_SEAMS)[number];

/** What each seam implements. */
export interface ToolTransport {
	/** The seam this transport is, matched against the package's `toolSeam`. */
	readonly seam: ToolSeam | "memory";
	/** Attaches `endpoint` for one session, and answers the entry its open names. */
	serve(endpoint: ToolEndpoint): Promise<ServedTools>;
	/** Whether a request the adapter sends on the ACP connection is this seam's. */
	handles?(method: string): boolean;
	/** Answers such a request. */
	incoming?(params: unknown): Promise<AcpValue>;
}
