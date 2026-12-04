import assert from "node:assert/strict";
import { test } from "node:test";
import { track } from "@earendil-works/chord/delta";
import { parts } from "../../src/channel/commands/notes.ts";
import {
	appendTurn,
	compacted,
	type DirectTurn,
	withBack,
	withFallback,
	withNotes,
	withoutCarry,
} from "../../src/channel/direct-carry.ts";
import {
	applyChange,
	BUDGET_CHARS,
	type NotesDoc,
	notesText,
	parseChange,
	RULE_CHARS,
} from "../../src/channel/notes.ts";

const empty = (): NotesDoc => ({ items: [], nextId: 1, pending: [], removed: [] });

test("parseChange: the JSON object in the answer; unknown kinds become facts; bad parts are dropped", () => {
	assert.deepEqual(parseChange('```json\n{"add":[{"kind":"rule","text":" Svar på dansk "}],"remove":[3]}\n```'), {
		add: [{ kind: "rule", text: "Svar på dansk" }],
		remove: [3],
	});
	assert.deepEqual(parseChange('{"add":[{"kind":"wish","text":"x"},{"text":""},{"kind":"open"}],"remove":["a",2.5,4]}'), {
		add: [{ kind: "fact", text: "x" }],
		remove: [4],
	});
	assert.deepEqual(parseChange('{"add":[],"remove":[]}'), { add: [], remove: [] });
	assert.equal(parseChange("no change"), undefined);
	assert.equal(parseChange("{not json}"), undefined);
});

test("applyChange: removals go to removed, additions get new ids, and over the budget facts go before rules", () => {
	const doc = empty();
	applyChange(doc, { add: [{ kind: "rule", text: "Kun dansk" }, { kind: "fact", text: "Pi 3B+" }], remove: [] }, "2026-12-02");
	assert.deepEqual(
		doc.items.map((item) => [item.id, item.kind, item.text, item.date]),
		[
			[1, "rule", "Kun dansk", "2026-12-02"],
			[2, "fact", "Pi 3B+", "2026-12-02"],
		],
	);
	const counts = applyChange(doc, { add: [{ kind: "fact", text: "Pi 4" }], remove: [2, 99] }, "2026-12-03");
	assert.deepEqual(counts, { added: 1, removed: 2, trimmed: 0 });
	assert.deepEqual(doc.items.map((item) => item.id), [1, 3]);
	assert.deepEqual(doc.removed.map((item) => item.text), ["Pi 3B+"]);

	const big = "x".repeat(300);
	const many = Array.from({ length: 60 }, () => ({ kind: "fact" as const, text: big }));
	const trimmed = applyChange(doc, { add: [{ kind: "decision", text: "Ingen pauseregel" }, ...many], remove: [] }, "d");
	assert.ok(trimmed.trimmed > 0);
	assert.ok(doc.items.reduce((sum, item) => sum + item.text.length, 0) <= BUDGET_CHARS);
	assert.ok(doc.items.some((item) => item.text === "Kun dansk"), "the rule stays");
	assert.ok(doc.items.some((item) => item.text === "Ingen pauseregel"), "the decision stays");
	assert.ok(!doc.items.some((item) => item.text === "Pi 4"), "the oldest fact goes first");
	assert.equal(doc.removed.length, 20, "removed keeps the last 20");
});

test("applyChange and appendTurn: a change stores only what changed, not the whole list", () => {
	const doc = empty();
	const big = (i: number) => ({ kind: "fact" as const, text: `F${i} ${"y".repeat(290)}` });
	applyChange(doc, { add: Array.from({ length: 30 }, (_, i) => big(i)), remove: [] }, "d");
	doc.removed.push(...doc.items.slice(0, 20).map((item) => ({ ...item })));
	const tracker = track(structuredClone(doc));
	const change = tracker.beginChange();
	applyChange(change.state as NotesDoc, { add: [{ kind: "rule", text: "Kun dansk" }], remove: [5] }, "d");
	const ops = change.prepare().ops;
	assert.ok(ops.every((op) => op[0] !== "s" || op[1][0] === "nextId"), "no list is stored again");
	assert.ok(JSON.stringify(ops).length < 1500, `the delta is small: ${JSON.stringify(ops).length} chars`);

	const settings = { direct: { log: Array.from({ length: 6 }, (_, i) => ({ q: `q${i} ${"q".repeat(1000)}`, a: "a" })) } };
	const logged = track(structuredClone(settings)).beginChange();
	appendTurn(logged.state.direct as { log?: DirectTurn[] }, "ny", "svar");
	const prepared = logged.prepare();
	assert.ok(JSON.stringify(prepared.ops).length < 200, `one turn's delta: ${JSON.stringify(prepared.ops)}`);
	assert.deepEqual(
		prepared.value.direct.log.map((turn) => turn.q.slice(0, 2)),
		["q1", "q2", "q3", "q4", "q5", "ny"],
	);
});

test("applyChange: rules keep within their share, and decisions go after facts and open items", () => {
	const doc = empty();
	const rules = Array.from({ length: 16 }, (_, i) => ({ kind: "rule" as const, text: `R${i} ${"r".repeat(296)}` }));
	applyChange(doc, { add: rules, remove: [] }, "d");
	const ruleChars = doc.items.filter((item) => item.kind === "rule").reduce((sum, item) => sum + item.text.length, 0);
	assert.ok(ruleChars <= RULE_CHARS, "the rules stay within their share");
	assert.ok(!doc.items.some((item) => item.text.startsWith("R0 ")), "the oldest rule goes");
	assert.ok(doc.items.some((item) => item.text.startsWith("R15 ")), "the newest rule stays");

	const item = (kind: "decision" | "open" | "fact", i: number) => ({ kind, text: `${kind}${i} ${"z".repeat(290)}` });
	const decisions = Array.from({ length: 30 }, (_, i) => item("decision", i));
	applyChange(doc, { add: [...decisions, item("open", 0), item("fact", 0)], remove: [] }, "d");
	const size = doc.items.reduce((sum, each) => sum + each.text.length, 0);
	assert.ok(size <= BUDGET_CHARS, "the notebook has a fixed size");
	assert.ok(!doc.items.some((each) => each.kind === "fact" || each.kind === "open"), "facts and open items go first");
	assert.ok(!doc.items.some((each) => each.text.startsWith("decision0 ")), "then the oldest decisions");
	assert.ok(doc.items.some((each) => each.text.startsWith("decision29 ")), "the newest decision stays");
	assert.ok(doc.items.some((each) => each.text.startsWith("R15 ")), "the rules stay");
});

test("notesText and parts: items by kind with dates, cut into messages between lines", () => {
	assert.match(notesText(undefined), /The notebook is empty/);
	const doc = empty();
	applyChange(doc, { add: [{ kind: "open", text: "Push 3c75299" }, { kind: "rule", text: "Kun dansk" }], remove: [] }, "2026-12-02");
	doc.pending.push({ q: "q", a: "a", at: 1 });
	assert.equal(
		notesText(doc),
		"Notebook: 2 items, 21 of 12000 characters.\n\nRules:\n- Kun dansk (2026-12-02)\n\nOpen:\n" +
			"- Push 3c75299 (2026-12-02)\n\n1 turn(s) wait for the next update.",
	);
	doc.failures = 1;
	doc.lastError = "the answer was cut at 8000 output tokens";
	assert.match(notesText(doc), /\nThe last update failed \(1 time\(s\)\): the answer was cut at 8000 output tokens$/);
	const long = Array.from({ length: 30 }, (_, i) => `${i} ${"y".repeat(300)}`).join("\n");
	const cut = parts(long);
	assert.ok(cut.length > 1 && cut.every((part) => part.length <= 4000));
	assert.equal(cut.join("\n"), long);
});

test("compacted and withNotes: a drop to half or less from 60k is a compaction; the notebook block is stripped again", () => {
	assert.equal(compacted(undefined, 10_000), false);
	assert.equal(compacted(50_000, 10_000), false, "a small session is not a compaction");
	assert.equal(compacted(200_000, 120_000), false);
	assert.equal(compacted(200_000, 100_000), true);
	const text = withNotes("Rules:\n- Kun dansk (2026-12-02)", "hej");
	assert.match(text, /^\[The bot's notebook for this topic:/);
	assert.equal(withoutCarry(text), "hej");
	const direct: { log?: DirectTurn[] } = {};
	appendTurn(direct, text, "svar");
	assert.deepEqual(direct.log, [{ q: "hej", a: "svar" }]);
	const looked = withNotes("Rules:\n- Kun dansk (2026-12-02)", "hej", "d6b6eed5-6467-4a5a-b9bb-d40561147846");
	assert.match(looked, /\n- Kun dansk \(2026-12-02\)\nDetails that are not in the notebook /);
	assert.match(looked, /`turns read d6b6eed5 --n 0 \| grep -i -C2 '<word>'`/);
	assert.equal(withoutCarry(looked), "hej");
});

test("withFallback and withBack: the notebook once, the newest turns that fit, and the blocks are stripped", () => {
	const log = [
		{ q: "a", a: "1" },
		{ q: "b", a: "2" },
	];
	const text = withFallback("Rules:\n- Kun dansk", log, "hej");
	assert.match(text, /^\[No Claude account has room now/);
	assert.match(text, /The topic's notebook:\nRules:\n- Kun dansk\nThe last turns, oldest first:\nUser: a\nAnswer: 1\n/);
	assert.equal(withoutCarry(text), "hej");
	const noted = withNotes("Rules:\n- Kun dansk", "hej");
	const once = withFallback("Rules:\n- Kun dansk", log, noted);
	assert.ok(!once.includes("The topic's notebook:"), "the notebook goes once");
	assert.equal(withoutCarry(withFallback("x", log, noted)), "hej");

	const big = Array.from({ length: 4 }, (_, i) => ({ q: `q${i}`, a: "z".repeat(1500) }));
	const fitted = withFallback("y".repeat(12_000), big, "hej");
	assert.ok(fitted.length <= 18_000, "the phone takes at most 20,000 characters");
	assert.ok(fitted.includes("User: q3") && !fitted.includes("User: q0"), "the oldest turns go first");

	const back = withBack("deepseek/deepseek-flash", log, 1, "hej");
	assert.equal(back.split("\n")[1], "User: b");
	assert.equal(withoutCarry(back), "hej");
	assert.equal(withBack("m", log, 0, "hej"), "hej");
});
