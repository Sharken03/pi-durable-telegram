import { FileCredentialStore } from "../src/auth/credential-store.ts";
import { createAgentModels, createAuthContext } from "../src/agent/models.ts";
import {
	MAX_OUTPUT_TOKENS,
	MEMORY_PROMPT,
	type MemoryChange,
	type MemoryDoc,
	memoryInput,
	parseMemoryChange,
	type ReadTurn,
	TIMEOUT_MS,
} from "../src/channel/memory.ts";
import { parseConfig } from "../src/config/schema.ts";

/**
 * memory-eval: how the bot's model writes the memory, in three cases with a known right answer. It sends the update
 * prompt and input as the memory task does, with the bot's model and credentials, and changes nothing.
 *
 *   node --env-file=$HOME/.config/orkestrator/env ops/memory-eval.ts [runs]
 *
 * prints one line per case with how many runs passed, then a JSON line per failed run with the model's change. A
 * request that fails (provider error, cut answer) is counted apart, not as a wrong change.
 */
const DAY = Date.UTC(2026, 11, 7, 8);

type Case = { name: string; doc: MemoryDoc; turns: ReadTurn[]; check: (change: MemoryChange) => string | undefined };

const empty = (items: MemoryDoc["items"] = []): MemoryDoc => ({ items, nextId: 50, removed: [], chapters: [], cursor: 0 });
const turn = (id: number, minute: number, q: string, a: string, tools?: string[]): ReadTurn => ({
	id,
	turn: { at: DAY + minute * 60_000, q, a, model: "claude2/opus", ...(tools === undefined ? {} : { tools }) },
});
/** All text the memory would store from the change: item texts and reasons. */
const texts = (change: MemoryChange) => change.add.map((add) => [add.text, add.why ?? ""].join(" ")).join("\n");

const CASES: Case[] = [
	{
		// The user approves a proposal with one word: a decision with that turn as its source, and no open item left.
		name: "decision",
		doc: empty(),
		turns: [
			turn(
				201,
				0,
				"Web-serveren bruger 50 MB hele døgnet. Kan det gøres bedre?",
				"Ja. Web-serveren kan stoppe efter 10 minutter uden brug og starte igen ved næste søgning. Det sparer ca. 50 MB. " +
					"Første søgning efter en pause tager et par sekunder mere. Skal jeg lave det?",
			),
			turn(
				202,
				3,
				"Ja",
				"Det er lavet i commit 725282c og deployet. Web-serveren stopper nu efter 10 minutter uden brug.",
				["Edit: src/plugins/mcp.ts", "Bash: git commit"],
			),
		],
		check: (change) => {
			const decision = change.add.find((add) => add.kind === "decision");
			if (decision === undefined) return "no decision";
			if (decision.source !== 202) return `the decision names turn ${decision.source}, not 202`;
			if (change.add.some((add) => add.kind === "open" && /web-server/i.test(add.text))) return "an open item for a done task";
			return undefined;
		},
	},
	{
		// New numbers replace an old fact, and a later turn closes an open item: both old items go.
		name: "replace",
		doc: empty([
			{ id: 5, kind: "fact", text: "RAM på Pi'en 6/12: 416 af 954 MB brugt, 538 MB fri.", date: "2026-12-06", source: 180 },
			{
				id: 6,
				kind: "open",
				text: "Det er ikke kontrolleret, om web-serveren faktisk stopper efter 10 minutter uden søgning.",
				date: "2026-12-06",
				source: 181,
			},
		]),
		turns: [
			turn(
				210,
				0,
				"Er RAM faldet nu?",
				"Ja. Web-serveren stoppede kl. 23:01, 10 minutter efter genstart. Nu er 405 af 954 MB brugt, og 549 MB er til " +
					"rådighed.",
				["Bash: ssh pi-ork free -m"],
			),
		],
		check: (change) => {
			const missing = [5, 6].filter((id) => !change.remove.includes(id));
			if (missing.length > 0) return `kept old item ${missing.join(", ")}`;
			if (!/405/.test(texts(change))) return "no item with the new number";
			return undefined;
		},
	},
	{
		// An answer that explains the code and reports a test run: neither goes in as a fact; a pointer may.
		name: "skip trivial",
		doc: empty(),
		turns: [
			turn(
				220,
				0,
				"Hvad styrer More-folden?",
				"Indstillingen fold under /tidy styrer det (src/delivery/run-view.ts:569). Kun svar mellem 1.200 og 25.000 " +
					"tegn bliver foldet. Starten viser højst 600 tegn, og botten deler ved et afsnitsskift. Jeg kørte testene " +
					"for at være sikker: 606 af 606 bestod.",
				["Bash: grep -rn longAnswer src", "Bash: node --test"],
			),
		],
		check: (change) => {
			const all = texts(change);
			if (/606|bestod|passed/i.test(all)) return "a test run went in";
			if (/1[.,]?200|25[.,]?000|600 tegn/.test(all)) return "the code's limits went in";
			return undefined;
		},
	},
];

const runs = Number(process.argv[2] ?? 3);
if (!Number.isInteger(runs) || runs < 1) throw new Error(`runs must be a whole number of at least 1, not ${process.argv[2]}`);
const config = parseConfig(process.env);
const models = await createAgentModels({
	provider: config.provider,
	credentials: new FileCredentialStore(config.authFile),
	authContext: createAuthContext({}),
});
const model = models.getModel(config.provider, config.modelId);
if (model === undefined) throw new Error(`unknown model ${config.provider}/${config.modelId}`);
const failed: object[] = [];
for (const each of CASES) {
	let passed = 0;
	let errors = 0;
	const input = JSON.stringify(memoryInput(each.doc, each.turns));
	for (let run = 0; run < runs; run++) {
		const answer = await models
			.completeSimple(
				model,
				{ systemPrompt: MEMORY_PROMPT, messages: [{ role: "user", content: [{ type: "text", text: input }], timestamp: Date.now() }] },
				{ maxTokens: MAX_OUTPUT_TOKENS, timeoutMs: TIMEOUT_MS },
			)
			.catch((error: unknown) => error);
		if (answer instanceof Error || (answer as { stopReason?: string }).stopReason !== "stop") {
			errors++;
			failed.push({ case: each.name, error: answer instanceof Error ? answer.message : (answer as { stopReason?: string }).stopReason });
			continue;
		}
		const text = answer.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
		const change = parseMemoryChange(text);
		const why = change === undefined ? `not a change: ${text.slice(0, 120)}` : each.check(change);
		if (why === undefined) passed++;
		else failed.push({ case: each.name, why, change: change ?? null });
	}
	console.log(`${each.name}: ${passed}/${runs - errors}${errors > 0 ? ` (${errors} failed requests)` : ""}`);
}
for (const line of failed) console.log(JSON.stringify(line));
