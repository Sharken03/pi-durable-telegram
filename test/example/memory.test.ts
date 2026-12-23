import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Cursor, EntryRecord } from "@earendil-works/pi-durable";
import {
	ACTIVE_CHARS,
	applyMemoryChange,
	BUDGET_CHARS,
	CHAPTER_GAP_MS,
	chapterLines,
	type MemoryDoc,
	MEMORY_GUIDE,
	memoryLines,
	migrateNotes,
	nextBatch,
	parseMemoryChange,
	quotes,
	queueMemory,
	type ReadTurn,
	turnChars,
	wipe,
} from "../../src/channel/memory.ts";
import type { NotesDoc } from "../../src/channel/notes.ts";
import type { TurnData } from "../../src/channel/turns.ts";

const empty = (): MemoryDoc => ({ items: [], nextId: 1, removed: [], chapters: [], cursor: 0 });
const DAY = Date.UTC(2026, 11, 3, 9);
const read = (id: number, q: string, at = DAY + id * 60_000): ReadTurn => ({ id, turn: { at, q, a: "ok", model: "m" } });

test("parseMemoryChange: the JSON object in the answer; a rule is never cut; bad parts are dropped", () => {
	const long = "Skriv altid commits på engelsk, ".repeat(20).trim();
	const text = `Her er det:\n{"add":[{"kind":"rule","text":" ${long} ","source":4},{"kind":"note","text":"x"},{"text":""},
		{"kind":"decision","text":"Brug Exa","why":" billigst "}],"remove":[3,"4",null],"chapter":{"title":"Søgning","text":"Vi valgte Exa."}}`;
	assert.deepEqual(parseMemoryChange(text), {
		add: [
			{ kind: "rule", text: long, source: 4 },
			{ kind: "fact", text: "x" },
			{ kind: "decision", text: "Brug Exa", why: "billigst" },
		],
		remove: [3],
		chapter: { title: "Søgning", text: "Vi valgte Exa." },
	});
	assert.deepEqual(parseMemoryChange('{"add":[],"remove":[],"drop":[{"id":2,"source":7,"text":" Glem det "},{"id":3}]}'), {
		add: [],
		remove: [],
		drop: [{ id: 2, source: 7, text: "Glem det" }],
	});
	assert.equal(parseMemoryChange("no json"), undefined);
	assert.deepEqual(parseMemoryChange('{"add":[]}'), { add: [], remove: [] }, "no chapter text, no chapter");
});

test("quotes: a rule quotes the user's message of the turn it names, case, quote marks and spaces aside", () => {
	const turns = [read(5, 'Fra nu af: "Svar   altid på dansk." Tak.'), read(6, "ok")];
	assert.equal(quotes({ kind: "rule", text: "svar altid på dansk", source: 5 }, turns), true);
	assert.equal(quotes({ kind: "rule", text: "Svar altid på dansk!", source: 5 }, turns), true, "end marks aside");
	assert.equal(quotes({ kind: "rule", text: "svar altid på dansk", source: 6 }, turns), false, "the wrong turn");
	assert.equal(quotes({ kind: "rule", text: "svar altid på dansk", source: 9 }, turns), false, "a turn not read");
	assert.equal(quotes({ kind: "rule", text: "svar kort", source: 5 }, turns), false, "not the user's words");
	assert.equal(quotes({ kind: "rule", text: "Fr", source: 5 }, turns), false, "too short to be a rule");
});

test("applyMemoryChange: removals are kept, a rule without a quote becomes a decision, and the chapter names its turns", () => {
	const doc = empty();
	const turns = [read(10, "Svar altid på dansk, også i commits"), read(12, "fint")];
	const counts = applyMemoryChange(
		doc,
		{
			add: [
				{ kind: "rule", text: "Svar altid på dansk", source: 10 },
				{ kind: "rule", text: "Brugeren vil have korte svar", source: 12 },
				{ kind: "decision", text: "Exa først", why: "bedst i testen" },
				{ kind: "fact", text: "Pi'en har 1 GB RAM", why: "ignored for a fact" },
			],
			remove: [],
			chapter: { title: "Opstart", text: "Sprog og søgning." },
		},
		turns,
	);
	assert.deepEqual(counts, { added: 4, removed: 0, kept: 0, trimmed: 0, unquoted: 1 });
	assert.deepEqual(doc.items, [
		{ id: 1, kind: "rule", text: "Svar altid på dansk", date: "2026-12-03", source: 10 },
		{ id: 2, kind: "decision", text: "The user wants: Brugeren vil have korte svar", date: "2026-12-03", source: 12 },
		{ id: 3, kind: "decision", text: "Exa først", date: "2026-12-03", why: "bedst i testen" },
		{ id: 4, kind: "fact", text: "Pi'en har 1 GB RAM", date: "2026-12-03" },
	]);
	assert.deepEqual(doc.chapters, [
		{ from: DAY + 10 * 60_000, to: DAY + 12 * 60_000, first: 10, last: 12, title: "Opstart", text: "Sprog og søgning." },
	]);
	applyMemoryChange(doc, { add: [], remove: [4, 2] }, [read(13, "x")]);
	assert.deepEqual(doc.items.map((item) => item.id), [1, 3]);
	assert.deepEqual(doc.removed.map((item) => item.id), [2, 4], "removed in list order");
	assert.equal(doc.chapters.length, 1, "no chapter text, no chapter");
});

test("applyMemoryChange: a rule leaves only by a drop that quotes the user; its id in remove is ignored", () => {
	const doc = empty();
	const rule = "Token forbrug skal være absolut minimalt";
	applyMemoryChange(doc, { add: [{ kind: "rule", text: rule, source: 1 }, { kind: "fact", text: "x" }], remove: [] }, [
		read(1, `Husk: ${rule}.`),
	]);
	const turns = [read(2, "Glem reglen om tokens, det gælder ikke mere"), read(3, "videre")];
	assert.deepEqual(applyMemoryChange(doc, { add: [], remove: [1, 2] }, turns), {
		added: 0,
		removed: 1,
		kept: 1,
		trimmed: 0,
		unquoted: 0,
	});
	assert.deepEqual(doc.items.map((item) => item.id), [1], "the fact goes, the rule stays");
	const unquoted = { add: [], remove: [], drop: [{ id: 1, source: 2, text: "tokens er ligegyldige" }] };
	assert.equal(applyMemoryChange(doc, unquoted, turns).kept, 1, "the drop's words are not the user's");
	const wrongTurn = { add: [], remove: [], drop: [{ id: 1, source: 3, text: "Glem reglen om tokens" }] };
	assert.equal(applyMemoryChange(doc, wrongTurn, turns).kept, 1, "the words are in another turn");
	assert.deepEqual(doc.items.map((item) => item.id), [1]);
	const quoted = { add: [], remove: [1], drop: [{ id: 1, source: 2, text: "Glem reglen om tokens" }] };
	assert.deepEqual(applyMemoryChange(doc, quoted, turns), { added: 0, removed: 1, kept: 0, trimmed: 0, unquoted: 0 });
	assert.deepEqual(doc.items, []);
	assert.deepEqual(doc.removed.map((item) => item.id), [2, 1]);
});

test("wipe: at least ten items and more than half of those that are not rules", () => {
	const doc = empty();
	const add = (kind: "rule" | "fact", id: number) => doc.items.push({ id, kind, text: `${id}`, date: "2026-12-03" });
	for (let id = 1; id <= 20; id++) add("fact", id);
	for (let id = 21; id <= 30; id++) add("rule", id);
	const ids = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => from + index);
	const remove = (...list: number[]) => wipe(doc, { add: [], remove: list });
	assert.equal(remove(...ids(1, 10)), undefined, "half is not a wipe");
	assert.deepEqual(remove(...ids(1, 11)), { remove: 11, of: 20 });
	assert.equal(remove(...ids(1, 10), ...ids(21, 30), 1, 99), undefined, "rules, unknown ids and repeats do not count");
	doc.items = doc.items.slice(0, 9);
	assert.equal(remove(...ids(1, 9)), undefined, "a small memory may be replaced");
});

test("applyMemoryChange: over the budget the oldest facts go first, then open items, then decisions; rules stay", () => {
	const doc = empty();
	const big = (n: number) => `${n} ${"x".repeat(4_995)}`;
	const rule = "Rør aldrig env-filen ".repeat(40).trim();
	applyMemoryChange(
		doc,
		{
			add: [
				{ kind: "rule", text: rule, source: 1 },
				{ kind: "decision", text: big(1) },
				{ kind: "open", text: big(2) },
				{ kind: "fact", text: big(3) },
				{ kind: "fact", text: big(4) },
				{ kind: "decision", text: big(5) },
			],
			remove: [],
		},
		[read(1, rule)],
	);
	assert.deepEqual(doc.items.map((item) => [item.id, item.kind]), [
		[1, "rule"],
		[2, "decision"],
		[6, "decision"],
	]);
	assert.ok(doc.items.filter((item) => item.kind !== "rule").reduce((sum, item) => sum + item.text.length, 0) <= BUDGET_CHARS);
	assert.equal(doc.items[0]?.text, rule, "a long rule is kept whole and outside the budget");
});

test("migrateNotes: the notebook's items come over once; its rules count as the user's words", () => {
	const doc = empty();
	const notes = {
		items: [
			{ id: 4, kind: "rule", text: "Svar altid på dansk", date: "2026-12-01" },
			{ id: 7, kind: "fact", text: "Repoet hedder orkestrator", date: "2026-12-02" },
		],
	} as unknown as NotesDoc;
	assert.equal(migrateNotes(doc, notes), 2);
	assert.equal(migrateNotes(doc, notes), 0, "only once");
	assert.deepEqual(doc.items, [
		{ id: 1, kind: "rule", text: "Svar altid på dansk", date: "2026-12-01", source: 0 },
		{ id: 2, kind: "fact", text: "Repoet hedder orkestrator", date: "2026-12-02" },
	]);
	assert.equal(memoryLines(doc), 'Rules (the user\'s words):\n- "Svar altid på dansk" (2026-12-01)\n\nFacts:\n- Repoet hedder orkestrator (2026-12-02)');
});

test("memoryLines and chapterLines: kinds in order, a rule's source turn, a decision's reason, the newest chapters", () => {
	assert.equal(memoryLines(empty()), undefined);
	const doc = empty();
	doc.items = [
		{ id: 2, kind: "open", text: "Deploy venter", date: "2026-12-03" },
		{ id: 1, kind: "rule", text: "Kun dansk", date: "2026-12-03", source: 41 },
		{ id: 3, kind: "decision", text: "Exa først", date: "2026-12-02", why: "bedst" },
	];
	assert.equal(
		memoryLines(doc),
		'Rules (the user\'s words):\n- "Kun dansk" (2026-12-03, #41)\n\nDecisions:\n- Exa først Why: bedst (2026-12-02)\n\nOpen:\n- Deploy venter (2026-12-03)',
	);
	doc.chapters = [1, 2, 3].map((n) => ({ from: DAY, to: DAY + n * 60_000, first: n, last: n + 1, title: `K${n}`, text: `Tekst ${n}.` }));
	assert.equal(chapterLines(doc, 2), "2026-12-03 09:00 – 2026-12-03 09:02 (#2–#3) K2\nTekst 2.\n\n2026-12-03 09:00 – 2026-12-03 09:03 (#3–#4) K3\nTekst 3.");
	assert.equal(chapterLines(empty(), 3), undefined);
});

/** Pages of entries as the runtime gives them: three per page, the query's lower bound applied. */
function reader(entries: readonly EntryRecord[]) {
	return {
		entries: async (query: { minEntryId?: unknown }, _limit: number, cursor: Cursor | undefined) => {
			const from = Number(cursor ?? 0);
			const after = entries.filter((entry) => Number(entry.id) >= Number(query.minEntryId ?? 0));
			const items = after.slice(from, from + 3);
			return { items, ...(from + 3 < after.length ? { next: (from + 3) as unknown as Cursor } : {}) };
		},
	};
}
const turnEntry = (id: number, data: TurnData) => ({ id, kind: "tg.turn", data }) as unknown as EntryRecord;
const other = (id: number) => ({ id, kind: "pi.user", model: [] }) as unknown as EntryRecord;

test("nextBatch: the turns after the cursor, across pages, up to a pause of an hour or the size limit", async () => {
	const at = (minutes: number) => DAY + minutes * 60_000;
	const entries = [
		turnEntry(1, { at: at(0), q: "a", a: "b", model: "m" }),
		other(2),
		turnEntry(3, { at: at(5), q: "c", a: "d", model: "m" }),
		turnEntry(4, { at: at(9), q: "e", a: "f", model: "m" }),
		other(5),
		turnEntry(6, { at: at(9) + CHAPTER_GAP_MS + 1, q: "g", a: "h", model: "m" }),
		turnEntry(7, { at: at(200), q: "x".repeat(30_000), a: "y".repeat(30_000), model: "m" }),
		turnEntry(8, { at: at(201), q: "z", a: "z", model: "m" }),
		...[9, 10, 11, 12, 13].map((id) => turnEntry(id, { at: at(200 + id), q: "q".repeat(4_000), a: "a".repeat(4_000), model: "m" })),
	];
	const ids = async (cursor: number) => (await nextBatch(reader(entries) as never, cursor, BG)).map((turn) => turn.id);
	assert.deepEqual(await ids(0), [1, 3, 4], "a pause of more than an hour ends the batch");
	assert.deepEqual(await ids(4), [6], "the next period");
	assert.deepEqual(await ids(1), [3, 4]);
	assert.deepEqual(await ids(6), [7, 8, 9, 10, 11], "a turn counts with the 4,000 + 4,000 characters the update reads");
	assert.deepEqual(await ids(11), [12, 13]);
	assert.deepEqual(await ids(13), []);
});

test("applyMemoryChange: every item keeps the turn it names when the update read it; priority is kept, not for rules", () => {
	const doc = empty();
	const turns = [read(20, "Brug Exa fra nu af"), read(21, "ok")];
	const change = parseMemoryChange(
		`{"add":[{"kind":"decision","text":"Exa først","source":20,"priority":"high"},
		{"kind":"fact","text":"Pi'en har 1 GB RAM","source":99,"priority":"low"},
		{"kind":"open","text":"Deploy","priority":"medium"},
		{"kind":"rule","text":"Brug Exa fra nu af","source":20,"priority":"high"},
		{"kind":"rule","text":"Brugeren vil have Exa","source":21,"priority":"high"}],"remove":[]}`,
	);
	assert.ok(change !== undefined);
	applyMemoryChange(doc, change, turns);
	assert.deepEqual(doc.items, [
		{ id: 1, kind: "decision", text: "Exa først", date: "2026-12-03", source: 20, priority: "high" },
		{ id: 2, kind: "fact", text: "Pi'en har 1 GB RAM", date: "2026-12-03", priority: "low" },
		{ id: 3, kind: "open", text: "Deploy", date: "2026-12-03" },
		{ id: 4, kind: "rule", text: "Brug Exa fra nu af", date: "2026-12-03", source: 20 },
		{ id: 5, kind: "decision", text: "The user wants: Brugeren vil have Exa", date: "2026-12-03", source: 21, priority: "high" },
	]);
	doc.items.pop();
	assert.equal(
		memoryLines(doc),
		'Rules (the user\'s words):\n- "Brug Exa fra nu af" (2026-12-03, #20)\n\nDecisions:\n- Exa først (2026-12-03, #20)\n\n' +
			"Facts:\n- Pi'en har 1 GB RAM (2026-12-03)\n\nOpen:\n- Deploy (2026-12-03)",
	);
	assert.equal(memoryLines(doc, { guide: true })?.split("\n")[0], MEMORY_GUIDE, "the guide comes first for a model");
});

test("applyMemoryChange: over the budget low-priority items go first, then normal ones, then high ones", () => {
	const doc = empty();
	const big = (n: number) => `${n} ${"x".repeat(3_003)}`;
	applyMemoryChange(
		doc,
		{
			add: [
				{ kind: "fact", text: big(1), priority: "high" },
				{ kind: "fact", text: big(2) },
				{ kind: "decision", text: big(3), priority: "low" },
				{ kind: "open", text: big(4) },
				{ kind: "fact", text: big(5) },
				{ kind: "fact", text: big(6), priority: "low" },
			],
			remove: [],
		},
		[read(1, "x")],
	);
	// 6 × 3,005 chars over a 12,000 budget: both low items go, then the oldest normal fact.
	assert.deepEqual(doc.items.map((item) => item.id), [1, 4, 5]);
	assert.deepEqual(doc.removed.map((item) => item.id), [6, 3, 2]);
});

test("queueMemory: waits for a quiet period until ACTIVE_CHARS of turn text are unread; a read batch counts down", async () => {
	const doc = empty();
	doc.taskId = 7;
	const tx = { doc: async () => doc } as unknown as Parameters<typeof queueMemory>[0];
	const task = {} as Parameters<typeof queueMemory>[1];
	const conversation = 1 as unknown as Parameters<typeof queueMemory>[2];
	const turn = { q: "q".repeat(4_000), a: "a".repeat(9_000) };
	assert.equal(turnChars(turn), 8_000, "each side counts up to 4,000");
	for (let n = 1; n < ACTIVE_CHARS / 8_000; n++) {
		await queueMemory(tx, task, conversation, DAY + n, turn);
		assert.equal(doc.due, DAY + n + 10 * 60_000, "a quiet period first");
	}
	await queueMemory(tx, task, conversation, DAY + 100, turn);
	assert.equal(doc.unread, ACTIVE_CHARS);
	assert.equal(doc.due, DAY + 100, "no quiet period once a batch waits");
	await queueMemory(tx, task, conversation, DAY + 200);
	assert.equal(doc.due, DAY + 100, "a later turn does not move it on");
});

test("memoryLines: a facts cap leaves out low-priority facts first, then the oldest, never high ones", () => {
	const doc = empty();
	const fact = (id: number, text: string, priority?: "high" | "low") =>
		({ id, kind: "fact", text, date: "2026-12-13", ...(priority === undefined ? {} : { priority }) }) as const;
	doc.items = [
		fact(1, "a".repeat(100), "high"),
		fact(2, "b".repeat(100)),
		fact(3, "c".repeat(100)),
		fact(4, "d".repeat(100), "low"),
		{ id: 5, kind: "decision", text: "beslutning", date: "2026-12-13" },
	];
	const lines = memoryLines(doc, { facts: 200 }) ?? "";
	assert.match(lines, /Decisions:\n- beslutning/);
	assert.match(lines, /Facts:\n\(2 facts are left out here, the least important and the oldest; `pd search` finds them in the turns\.\)\n- a{100} .*\n- c{100} /);
	assert.doesNotMatch(lines, /b{100}|d{100}/);
	// The high fact stays even when it alone is over the cap; without a cap every fact shows.
	assert.match(memoryLines(doc, { facts: 10 }) ?? "", /\(3 facts are left out.*\n- a{100}/);
	assert.doesNotMatch(memoryLines(doc) ?? "", /left out/);
	assert.match(memoryLines(doc, { facts: 1_000 }) ?? "", /b{100}[^]*c{100}[^]*d{100}/);
	// With no fact left, the heading and the count still show.
	doc.items = [fact(2, "b".repeat(100)), fact(3, "c".repeat(100))];
	assert.equal(memoryLines(doc, { facts: 10 }), "Facts:\n(2 facts are left out here, the least important and the oldest; `pd search` finds them in the turns.)");
});
