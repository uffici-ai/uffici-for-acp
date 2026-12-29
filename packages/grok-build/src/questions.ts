/**
 * The program's own question tool is not in the session's tool list, so an agent asks
 * with `uffici_ask`. A form the adapter still sends is no question: the core answers it
 * `cancel` and the turn goes on.
 */

import type { Elicitation, MappedQuestion } from "@uffici-for-acp/core";

export function mapQuestion(_elicitation: Elicitation): MappedQuestion | undefined {
	return undefined;
}
