/**
 * An in-memory `ToolTransport` (#3260): what a seam does, with no seam — each
 * session's server held by the test, its entry named `uffici` with its own server id,
 * and every list-changed notice and close counted. The tool server's suites run on
 * it, so they pass unchanged whichever seam is built.
 */

import type { ServedTools, ToolEndpoint, ToolTransport } from "../../src/tools/transport.ts";

export interface MemoryServed {
	readonly serverId: string;
	readonly endpoint: ToolEndpoint;
	notices: number;
	closed: boolean;
}

export class MemoryTransport implements ToolTransport {
	readonly seam = "memory";
	readonly served: MemoryServed[] = [];

	async serve(endpoint: ToolEndpoint): Promise<ServedTools> {
		const record: MemoryServed = {
			serverId: `memory-${this.served.length + 1}`,
			endpoint,
			notices: 0,
			closed: false,
		};
		this.served.push(record);
		return {
			entry: { type: "memory", name: endpoint.name, serverId: record.serverId },
			listChanged: () => {
				if (!record.closed) record.notices += 1;
			},
			close: async () => {
				record.closed = true;
			},
		};
	}

	/** The open attachment whose entry a session's open named. */
	byServerId(serverId: string): MemoryServed {
		const found = this.served.find((record) => record.serverId === serverId);
		if (found === undefined) throw new Error(`no server ${serverId}`);
		return found;
	}

	/** A call through the attachment, refused once it is closed, as a seam refuses it. */
	async call(serverId: string, name: string, args: unknown) {
		const record = this.byServerId(serverId);
		if (record.closed) throw new Error("the server is detached");
		return record.endpoint.call(name, args);
	}
}
