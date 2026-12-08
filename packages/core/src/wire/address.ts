/** Where the companion serves the wire, and the exit codes every way of reaching it shares. */

/** The variable naming the companion's wire socket. */
export const WIRE_SOCKET_VARIABLE = "UFFICI_WIRE_SOCKET";
/** The path the companion serves the wire on. */
export const WIRE_PATH = "/v1/ring";
/** The close reason the companion gives when it stops on purpose. */
export const SHUTTING_DOWN = "shutting_down";

/** Exit codes: 0 a clean close, 1 a refused or broken connection, 2 a missing setting. */
export const EXIT = { clean: 0, failed: 1, misconfigured: 2 } as const;

/** The ws library's address for a WebSocket over a unix socket. */
export function wireAddress(socket: string): string {
	return `ws+unix://${socket}:${WIRE_PATH}`;
}
