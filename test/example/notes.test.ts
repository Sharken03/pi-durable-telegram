import assert from "node:assert/strict";
import { test } from "node:test";
import { parts } from "../../src/channel/commands/notes.ts";
import { compacted, pushTurn, withNotes, withoutCarry } from "../../src/channel/direct-carry.ts";
import { applyChange, BUDGET_CHARS, type NotesDoc, notesText, parseChange } from "../../src/channel/notes.ts";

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
	assert.deepEqual(pushTurn(undefined, text, "svar"), [{ q: "hej", a: "svar" }]);
});
