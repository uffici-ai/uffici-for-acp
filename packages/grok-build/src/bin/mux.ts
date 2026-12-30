// The multiplexer's bundle: started by the plugin's start command with the program, the
// key file, the instance home and the sign-in method; its environment is the closed one
// the start built.
import { join } from "node:path";
import { AGENT_PROFILE } from "../config.ts";
import { homePath, LOBBY_DIR, prepareHome } from "../conversation-home.ts";
import { Mux, spawnProgram } from "../mux.ts";
import { devIssuerOf, PlanSession } from "../plan-session.ts";

const [program, keyFile, instanceHome, signIn = "apiKey"] = process.argv.slice(2);
if (program === undefined || keyFile === undefined || instanceHome === undefined) {
	process.stderr.write("usage: mux.js <program> <key file> <instance home> [sign-in]\n");
	process.exit(2);
}
const env: Record<string, string> = {};
for (const [name, value] of Object.entries(process.env)) {
	if (value !== undefined) env[name] = value;
}
const plan = signIn === "grokPlan";
const session = plan
	? new PlanSession({ instanceHome, devIssuer: devIssuerOf(env.GROK_XAI_API_BASE_URL) })
	: undefined;
const mux = new Mux({
	spawnChild: spawnProgram({
		program,
		keyFile: plan ? null : keyFile,
		env,
		homeFor: (key) => prepareHome(instanceHome, key),
	}),
	lobbyDir: join(instanceHome, LOBBY_DIR),
	agentProfile: AGENT_PROFILE,
	input: process.stdin,
	output: process.stdout,
	errorOutput: process.stderr,
	...(session === undefined
		? {}
		: {
				credential: {
					plant: async (homeKey: string) => {
						await session.plant(homePath(instanceHome, homeKey));
					},
					remove: (homeKey: string) => PlanSession.remove(homePath(instanceHome, homeKey)),
				},
			}),
});
await mux.run();
