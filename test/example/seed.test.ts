import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Cursor, EntryRecord } from "@earendil-works/pi-durable";
import { MEMORY_GUIDE, type MemoryDoc } from "../../src/channel/memory.ts";
import {
	buildSeed,
	FILE_CHARS_PER_TOKEN,
	INLINE_CHARS_PER_TOKEN,
	newestTurns,
	SEED_TALK_CHARS,
	START_TOKENS,
	seedPath,
	toolSummary,
	turnText,
	withSeed,
} from "../../src/channel/seed.ts";
import type { TurnData } from "../../src/channel/turns.ts";

const DAY = Date.UTC(2026, 11, 4, 8);

/** Pages of entries, newest first, as the runtime gives them with order descending: two per page. */
function reader(entries: readonly EntryRecord[]) {
	const newest = [...entries].reverse();
	return {
		entries: async (_query: unknown, _limit: number, cursor: Cursor | undefined) => {
			const from = Number(cursor ?? 0);
			return { items: newest.slice(from, from + 2), ...(from + 2 < newest.length ? { next: (from + 2) as unknown as Cursor } : {}) };
		},
	};
}
const turnEntry = (id: number, data: TurnData) => ({ id, kind: "tg.turn", data }) as unknown as EntryRecord;
const other = (id: number) => ({ id, kind: "pi.user", model: [] }) as unknown as EntryRecord;

test("turnText: id, time, model, both texts, tools; a long text is cut and names its entry", () => {
	const text = turnText(7, { at: DAY, q: "Hvad nu?", a: "x".repeat(9_000), model: "claude-opus", tools: ["Read: a.ts", "Bash: ls"] });
	assert.ok(text.startsWith("## #7 · 2026-12-04 08:00 UTC · claude-opus\nUser:\nHvad nu?\n\nAnswer:\nxxx"));
	assert.match(text, /\n… cut: 9000 characters; pd open 7\nTools:\n- Read: a\.ts\n- Bash: ls$/);
	const short = turnText(7, { at: DAY, q: "q", a: "a", model: "m", tools: ["Read: a.ts", "Bash: ls"] }, "pd open", false);
	assert.match(short, /\nAnswer:\na\nTools: Read 1, Bash 1$/);
});

test("toolSummary: calls per tool, most first, earlier calls, and the changed files once each", () => {
	const lines = ["… 4 earlier calls", "Bash: cd x && ls", "Edit: memory.ts", "Bash: git log", "Edit: memory.ts", "Write: ste.ts", "Skill:"];
	assert.equal(toolSummary(lines), "Tools: Bash 2, Edit 2, Write 1, Skill 1, 4 earlier; changed: memory.ts, ste.ts");
	assert.equal(toolSummary(["Read: a.ts"]), "Tools: Read 1");
});

test("newestTurns: the newest turns that fit as the file shows them, sorted by the time they ended", async () => {
	// Each big turn is about 8,100 characters in the file (its answer is cut there): four fit in SEED_TALK_CHARS.
	const entries = [
		...Array.from({ length: 10 }, (_, i) => turnEntry(i + 1, { at: DAY + (i + 1) * 1_000, q: "q", a: "y".repeat(9_000), model: "m" })),
		other(11),
		// Imported after the others, but older: it sorts by its time.
		turnEntry(12, { at: DAY, q: "importeret", a: "kort", model: "m" }),
	];
	const turns = await newestTurns(reader(entries) as never, BG);
	assert.deepEqual(turns.map((each) => each.id), [12, 7, 8, 9, 10]);
	assert.ok(SEED_TALK_CHARS < 5 * 8_080);
	assert.deepEqual(await newestTurns(reader([other(1)]) as never, BG), []);
});

test("buildSeed: memory inline when it fits, else at the top of the file; tokens count both; nothing for an empty topic", () => {
	const doc: MemoryDoc = {
		items: [{ id: 1, kind: "rule", text: "Kun dansk", date: "2026-12-03", source: 9 }],
		nextId: 2,
		removed: [],
		chapters: [
			{ from: DAY - 3_600_000, to: DAY + 60_000, first: 1, last: 2, title: "Start", text: "Vi gik i gang." },
			// It starts with the file's oldest turn, so the file has it word for word.
			{ from: DAY, to: DAY + 120_000, first: 2, last: 3, title: "Dækket", text: "Står i filen." },
		],
		cursor: 2,
	};
	const turns = [{ id: 2, turn: { at: DAY, q: "hej", a: "dav", model: "m" } }];
	const seed = buildSeed({ doc, fallback: "ignored" }, turns);
	assert.equal(
		seed?.inline,
		`Memory:\n${MEMORY_GUIDE}\n\nRules (the user's words):\n- "Kun dansk" (2026-12-03, #9)\n\nRecent chapters, oldest first (UTC):\n` +
			"2026-12-04 07:00 – 2026-12-04 08:01 (#1–#2) Start\nVi gik i gang.",
	);
	assert.ok(seed?.file.startsWith("# The topic's last 1 turns, word for word, oldest first\n"));
	assert.equal(seed?.turns, 1);
	assert.equal(seed?.from, DAY);
	const fileTokens = (seed?.file.length ?? 0) / FILE_CHARS_PER_TOKEN;
	const inlineTokens = (seed?.inline?.length ?? 0) / INLINE_CHARS_PER_TOKEN;
	assert.equal(seed?.tokens, START_TOKENS + Math.round(fileTokens + inlineTokens));
	const tight = buildSeed({ doc }, turns, 50);
	assert.equal(tight?.inline, undefined, "no room in front of a long message");
	assert.ok(tight?.file.startsWith(`Memory:\n${MEMORY_GUIDE}\n\nRules (the user's words):`));
	const memoryOnly = buildSeed({ fallback: "Rules:\n- x (2026-12-01)" }, []);
	assert.deepEqual(memoryOnly, { file: "", inline: "Memory:\nRules:\n- x (2026-12-01)", turns: 0, tokens: START_TOKENS + 16 });
	assert.equal(buildSeed({}, []), undefined);
	assert.equal(seedPath("/phone/projekter", 42), "/phone/projekter/chats/.seeds/42.md");
	const block = withSeed(memoryOnly ?? { file: "", turns: 0, tokens: 0 }, "", undefined, 42, "hej");
	assert.ok(block.startsWith("[New session for this topic. The bot keeps"), "no reason, no file line");
	assert.ok(!block.includes("Read tool"));
	assert.match(block, /read that project's AGENTS\.md and CLAUDE\.md and follow them/);
});

test("buildSeed: each tool call for the newest three turns, one line for the older ones", () => {
	const turns = [1, 2, 3, 4].map((id) => ({ id, turn: { at: DAY + id, q: "q", a: "a", model: "m", tools: ["Edit: a.ts", "Bash: ls"] } }));
	const file = buildSeed({}, turns)?.file ?? "";
	assert.equal(file.split("Tools:\n- Edit: a.ts\n- Bash: ls").length - 1, 3);
	assert.match(file, /## #1 [^\n]*\nUser:\nq\n\nAnswer:\na\nTools: Edit 1, Bash 1; changed: a\.ts\n\n## #2 /);
});

test("buildSeed: an imported turn, older than its id, is counted and shown the same way", () => {
	const turn = (id: number, at: number) => ({ id, turn: { at: DAY + at, q: "q", a: "a", model: "m", tools: ["Bash: ls"] } });
	// Turn 9 was imported: newest id, oldest time. newestTurns counted it, 8 and 7 with each call.
	const file = buildSeed({}, [turn(9, 0), turn(5, 1), turn(7, 2), turn(8, 3)])?.file ?? "";
	assert.match(file, /## #9 [^\n]*\nUser:\nq\n\nAnswer:\na\nTools:\n- Bash: ls/);
	assert.match(file, /## #5 [^\n]*\nUser:\nq\n\nAnswer:\na\nTools: Bash 1\n/);
});
