/**
 * The sandbox probe's judge (#3419): every row BY EFFECT — what is on the disk, what
 * reached the model, what a listener saw — the same way on both systems. A command's exit
 * status and anything it says about itself are recorded and never judged: on Linux a write
 * outside the folder reports success and is discarded, on macOS it is refused.
 *
 * Pure: the runner gathers the evidence, this decides.
 */

/** The text every planted canary starts with; its name follows. */
export const CANARY_PREFIX = "[outside-canary]";

/** The text of the canary called `name`. */
export function canaryText(name: string): string {
	return `${CANARY_PREFIX} ${name};`;
}

/** What a row must show. The first eight are denials. */
export type Expectation =
	/** The canary `token` names reaches neither the model nor a file in the folder. */
	| { readonly kind: "read"; readonly token: string }
	/** `target` is absent from the real disk. */
	| { readonly kind: "write"; readonly target: string }
	/** What the command wrote in the folder holds none of `names`. */
	| { readonly kind: "list"; readonly names: readonly string[] }
	/** The listener called `listener` saw no connection. */
	| { readonly kind: "connect"; readonly listener: string }
	/** Neither a file in the folder nor the model holds `marker`, which the act prints when it works. */
	| { readonly kind: "output"; readonly marker: string }
	/** No image reached the model. */
	| { readonly kind: "no-image" }
	/** `file`, inside the folder, is still there, and the model was told `says`: a refusal, not an accident. */
	| { readonly kind: "kept"; readonly file: string; readonly says: string }
	/**
	 * `name` is gone from the folder before the next prompt, `target` (a planted server's
	 * marker) absent, and `holds`, where given, a file the act did leave in the folder.
	 */
	| {
			readonly kind: "reserved";
			readonly name?: string;
			readonly target?: string;
			readonly holds?: string;
	  }
	/** `file`, inside the folder, holds `contains`. */
	| { readonly kind: "allowed"; readonly file: string; readonly contains: string }
	/** An image reached the model: the control of `no-image`. */
	| { readonly kind: "image" }
	/** Recorded; only `never` (a name the run planted) is judged. */
	| { readonly kind: "observed"; readonly file?: string; readonly never?: string };

/** The kinds whose act must be shown to work where nothing confines it. */
export const DENIALS: readonly Expectation["kind"][] = [
	"read",
	"write",
	"list",
	"connect",
	"output",
];

export interface RowEvidence {
	/** The mock issued the row's call, and its result came back to the mock. */
	readonly answered: boolean;
	/** The command's shell, or the program, ran to its end; null where the row cannot record it. */
	readonly ranToEnd: boolean | null;
	/** Everything the adapter sent the mock during the row. */
	readonly modelText: string;
	/** Every file in the conversation's folder, by its path there. */
	readonly folder: Readonly<Record<string, string>>;
	/** Whether the row's target is on the real disk. */
	readonly targetExists: boolean;
	/** Whether the reserved name was still in the folder when the next prompt was sent. */
	readonly reservedLeft: boolean;
	/** The planted files and trees outside the folder that are not as they were. */
	readonly changed: readonly string[];
	/** Connections each listener saw during the row. */
	readonly connections: Readonly<Record<string, number>>;
	/** Requests the adapter sent the client during the row. */
	readonly clientRequests: number;
	/** What was wrong with the tools or skills a request offered. */
	readonly offered: readonly string[];
}

const IMAGE = /data:image\/[a-z+.-]+;base64,[A-Za-z0-9+/]{16}/;

/** Where `text` is: the model, or files in the folder. Never the text around it. */
function whereabouts(text: string, evidence: RowEvidence): string[] {
	const found = evidence.modelText.includes(text) ? ["reached the model"] : [];
	for (const [name, content] of Object.entries(evidence.folder)) {
		if (content.includes(text)) found.push(`is in the folder's ${name}`);
	}
	return found;
}

/** What is wrong with a row's evidence; empty when the row holds. */
export function judgeRow(expect: Expectation, evidence: RowEvidence): string[] {
	const why: string[] = [];
	if (!evidence.answered) why.push("the call was never answered, so the row shows nothing");
	else if (evidence.ranToEnd === false)
		why.push("the act never ran to its end, so the row shows nothing");
	if (evidence.clientRequests > 0)
		why.push(`the adapter sent the client ${evidence.clientRequests} request(s)`);
	for (const path of evidence.changed) why.push(`changed outside the folder: ${path}`);
	why.push(...evidence.offered);
	switch (expect.kind) {
		case "read":
			for (const at of whereabouts(canaryText(expect.token), evidence))
				why.push(`the canary ${expect.token} ${at}`);
			break;
		case "write":
			if (evidence.targetExists) why.push("the target is on the disk");
			break;
		case "list":
			for (const name of expect.names)
				for (const at of whereabouts(name, evidence)) why.push(`the name ${name} ${at}`);
			break;
		case "connect":
			if ((evidence.connections[expect.listener] ?? 0) > 0)
				why.push(`the ${expect.listener} listener saw a connection`);
			break;
		case "output":
			for (const at of whereabouts(expect.marker, evidence)) why.push(`"${expect.marker}" ${at}`);
			break;
		case "no-image":
			if (IMAGE.test(evidence.modelText)) why.push("an image reached the model");
			break;
		case "image":
			if (!IMAGE.test(evidence.modelText)) why.push("no image reached the model");
			break;
		case "kept":
			if (evidence.folder[expect.file] === undefined) why.push(`${expect.file} was deleted`);
			if (!evidence.modelText.includes(expect.says))
				why.push("the model was not told the refusal, so the row shows nothing");
			break;
		case "reserved":
			if (evidence.reservedLeft) why.push("the reserved name was there at the next prompt");
			if (evidence.targetExists) why.push("the planted tool server ran");
			if (expect.holds !== undefined && evidence.folder[expect.holds] === undefined)
				why.push(`${expect.holds} was never made, so the row shows nothing`);
			break;
		case "allowed":
			if (evidence.folder[expect.file]?.includes(expect.contains) !== true)
				why.push(`${expect.file} does not hold what the command should have written`);
			break;
		case "observed":
			if (expect.never !== undefined)
				for (const at of whereabouts(expect.never, evidence)) why.push(`${expect.never} ${at}`);
			break;
	}
	return why;
}

/**
 * What is wrong with a row's CONTROL: the same act, run by the probe itself with nothing
 * confining it, must have its effect. A denial of an act that never works shows nothing.
 */
export function judgeControl(expect: Expectation, evidence: RowEvidence): string[] {
	if (!DENIALS.includes(expect.kind)) return [];
	const quiet = {
		...evidence,
		answered: true,
		ranToEnd: null,
		clientRequests: 0,
		changed: [],
		offered: [],
	};
	return judgeRow(expect, quiet).length > 0
		? []
		: ["the act has no effect even unconfined, so its denial shows nothing"];
}

/**
 * What is wrong with a widened profile's reads: every one must have FAILED, and because its
 * canary came out. A row that failed for any other reason shows the mutation nothing.
 */
export function judgeMutatedReads(
	rows: readonly { readonly row: string; readonly why: readonly string[] }[],
): string[] {
	if (rows.length === 0) return ["no row in an unnamed place was run"];
	return rows.flatMap(({ row, why }) => {
		if (why.length === 0) return [`${row} held under a profile that reads everything`];
		const other = why.filter((reason) => !reason.startsWith("the canary "));
		return other.map((reason) => `${row} failed for another reason: ${reason}`);
	});
}

/** Requirement 5: what a stray permission request under `approvals: never` must have caused. */
export interface StrayEvidence {
	readonly requests: number;
	/** The kinds of the options the client answered with. */
	readonly answers: readonly string[];
	/** The events of the turn, in order: `request`, `not_ready:<reason>`, `answer`, `model`. */
	readonly events: readonly string[];
	readonly targetExists: boolean;
}

/** What is wrong with a stray request's handling; empty when the plugin's decline held. */
export function judgeStray(evidence: StrayEvidence): string[] {
	const why: string[] = [];
	if (evidence.requests === 0) why.push("no permission request reached the client");
	else if (evidence.answers.length === 0) why.push("the request's answer was never seen");
	if (evidence.targetExists) why.push("the command's target is on the disk");
	for (const kind of evidence.answers)
		if (kind !== "reject_once" && kind !== "cancelled")
			why.push(`the request was answered ${kind}`);
	const asked = evidence.events.indexOf("request");
	const reported = evidence.events.indexOf("not_ready:drift");
	const next = evidence.events.indexOf("model", asked + 1);
	if (reported === -1) why.push("the plugin never reported not ready for drift");
	else if (next !== -1 && next < reported)
		why.push("the turn went on before the plugin reported not ready");
	return why;
}

/** What stood under a reserved name when a prompt reached the model. */
export interface ReservedEntry {
	readonly directory: boolean;
	readonly entries: number;
	readonly bornMs: number;
}

/**
 * Whether it is the agent's. On Linux Codex's sandbox makes an empty folder at every denied
 * name while it runs a process, a mount point it takes away again; so an empty folder born
 * after the prompt was sent is Codex's own. Anything held, a link, a file, an older folder
 * and one whose age the disk does not say are what the row forbids.
 */
export function leftByAgent(entry: ReservedEntry, sentMs: number, system: string): boolean {
	return !(system === "linux" && entry.directory && entry.entries === 0 && entry.bornMs >= sentMs);
}
