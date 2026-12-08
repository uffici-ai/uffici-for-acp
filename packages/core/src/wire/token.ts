/**
 * The wire token: the ONE function that reads it.
 *
 * Today the companion writes the token to a file and names the file in
 * `UFFICI_WIRE_TOKEN_FILE`; the carrier may change, and every reader goes through
 * here so it changes in one place. The token is secret: nothing logs it, and no
 * error this module raises carries it.
 */

import { readFileSync } from "node:fs";

/** The variable naming the token's file. */
export const WIRE_TOKEN_FILE_VARIABLE = "UFFICI_WIRE_TOKEN_FILE";

/** The token could not be read; the message names the variable, never a value. */
export class WireTokenUnavailable extends Error {
	constructor(message: string) {
		super(message);
		this.name = "WireTokenUnavailable";
	}
}

/** The token, read from the file `UFFICI_WIRE_TOKEN_FILE` names, trimmed. */
export function readWireToken(env: NodeJS.ProcessEnv = process.env): string {
	const file = env[WIRE_TOKEN_FILE_VARIABLE];
	if (file === undefined || file === "") {
		throw new WireTokenUnavailable(`${WIRE_TOKEN_FILE_VARIABLE} is not set`);
	}
	let token: string;
	try {
		token = readFileSync(file, "utf8").trim();
	} catch {
		throw new WireTokenUnavailable(`the file ${WIRE_TOKEN_FILE_VARIABLE} names cannot be read`);
	}
	if (token === "") {
		throw new WireTokenUnavailable(`the file ${WIRE_TOKEN_FILE_VARIABLE} names is empty`);
	}
	return token;
}
