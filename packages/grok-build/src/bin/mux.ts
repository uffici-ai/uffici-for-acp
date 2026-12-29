// The multiplexer's bundle: started by the plugin's start command with the program, the
// key file and the instance home; its environment is the closed one the start built.
import { join } from "node:path";
import { AGENT_PROFILE } from "../config.ts";
import { LOBBY_DIR, prepareHome } from "../conversation-home.ts";
import { Mux, spawnProgram } from "../mux.ts";

const [program, keyFile, instanceHome] = process.argv.slice(2);
if (program === undefined || keyFile === undefined || instanceHome === undefined) {
	process.stderr.write("usage: mux.js <program> <key file> <instance home>\n");
	process.exit(2);
}
const env: Record<string, string> = {};
for (const [name, value] of Object.entries(process.env)) {
	if (value !== undefined) env[name] = value;
}
const mux = new Mux({
	spawnChild: spawnProgram({
		program,
		keyFile,
		env,
		homeFor: (cwd) => prepareHome(instanceHome, cwd),
	}),
	lobbyDir: join(instanceHome, LOBBY_DIR),
	agentProfile: AGENT_PROFILE,
	input: process.stdin,
	output: process.stdout,
	errorOutput: process.stderr,
});
await mux.run();
