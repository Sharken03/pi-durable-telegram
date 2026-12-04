import assert from "node:assert/strict";
import { test } from "node:test";
import { track } from "@earendil-works/chord/delta";
import { parts } from "../../src/channel/commands/notes.ts";
import {
	appendTurn,
	compacted,
	type DirectTurn,
	withBack,
	withCarry,
	withNotes,
	withoutCarry,
	withoutSeed,
} from "../../src/channel/direct-carry.ts";
import { withSeed } from "../../src/channel/seed.ts";
import { type NotesDoc, notesText } from "../../src/channel/notes.ts";

test("appendTurn: a turn stores only the new turn, not the whole log", () => {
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

test("notesText and parts: items by kind with dates, cut into messages between lines", () => {
	assert.match(notesText(undefined), /The notebook is empty/);
	const doc: NotesDoc = {
		items: [
			{ id: 1, kind: "open", text: "Push 3c75299", date: "2026-12-02" },
			{ id: 2, kind: "rule", text: "Kun dansk", date: "2026-12-02" },
		],
		nextId: 3,
		pending: [],
		removed: [],
	};
	assert.equal(
		notesText(doc),
		"Notebook: 2 items, 21 of 12000 characters.\n\nRules:\n- Kun dansk (2026-12-02)\n\nOpen:\n- Push 3c75299 (2026-12-02)",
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
	const direct: { log?: DirectTurn[] } = {};
	appendTurn(direct, text, "svar");
	assert.deepEqual(direct.log, [{ q: "hej", a: "svar" }]);
	const looked = withNotes("Rules:\n- Kun dansk (2026-12-02)", "hej", 1531);
	assert.match(looked, /\n- Kun dansk \(2026-12-02\)\nDetails that are not in the notebook /);
	assert.match(looked, /`pd search <words> --topic 1531`, then `pd open <id>`/);
	assert.equal(withoutCarry(looked), "hej");
});

test("withBack and withoutSeed: the newest turns, and a new seed takes the place of the old blocks but not the talk", () => {
	const log = [
		{ q: "a", a: "1" },
		{ q: "b", a: "2" },
	];
	const talk = withCarry(["User: x"], "hej");
	const seed = { file: "", inline: "Memory:\nRules:\n- Kun dansk", turns: 0, tokens: 0 };
	assert.equal(withoutSeed(withSeed(seed, "", undefined, 1, talk)), talk, "the bot's talk stays");
	assert.equal(withoutSeed(withNotes("Rules:\n- Kun dansk", talk)), talk);
	assert.equal(withoutCarry(withSeed(seed, "", undefined, 1, talk)), "hej");
	// A stand-in's task from before the seed.
	const old = "[No Claude account has room now, so you answer in Claude Code's place in this Telegram topic. x]\n" +
		"[End of the topic so far. The user's message:]\nhej";
	assert.equal(withoutSeed(old), "hej");

	const back = withBack("deepseek/deepseek-flash", log, 1, "hej");
	assert.equal(back.split("\n")[1], "User: b");
	assert.equal(withoutCarry(back), "hej");
	assert.equal(withBack("m", log, 0, "hej"), "hej");
});
