import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_VIEW } from "../../src/channel/docs.ts";
import { directFinal, directSpend } from "../../src/plugins/workers/direct-view.ts";

const turn = { answer: "Done.", lines: ["Read: a.ts", "Bash: ls", "Edit: a.ts"], model: "claude/opus" };
const one = { answer: "Done.", lines: ["Read: a.ts"], model: "claude/opus" };

test("direct final with verbose on: no steps fold and no call in the footer", () => {
	const view = { ...DEFAULT_VIEW, verbose: "on" as const };
	assert.equal(directFinal(turn, view, true).markdown, "Done.\n\n_claude/opus_");
	assert.equal(directFinal(one, view, true).markdown, "Done.\n\n_claude/opus_");
});

test("direct final with verbose full: the steps fold shows the calls", () => {
	const { markdown } = directFinal(turn, { ...DEFAULT_VIEW, verbose: "full" }, true);
	assert.match(markdown, /3 steps · read, bash, edit/);
});

test("direct spend: a Claude turn shows the plan now, a priced turn the turn and the chat", () => {
	assert.equal(directSpend({ "5h": 34.4, "7d": 14 }, undefined, undefined), "5t 34% · uge 14%");
	assert.equal(directSpend({ "5h": null, "7d": 86 }, 0.2, 1), "uge 86%", "a Claude turn never shows dollars");
	assert.equal(directSpend({}, undefined, undefined), undefined, "an account without a reading says nothing");
	assert.equal(directSpend(undefined, 0.0042, 0.31), "$0,004 / $0,31");
	assert.equal(directSpend(undefined, 0.21, 48.7), "$0,21 / $48,70");
	assert.equal(directSpend(undefined, undefined, 3), undefined, "an unpriced turn says nothing");
});

test("direct final: the footer has the context without the word, then the spend", () => {
	const priced = { ...one, model: "deepseek/flash", context: 18_000, spend: "$0,004 / $0,31" };
	assert.equal(directFinal(priced, DEFAULT_VIEW, true).markdown, "Done.\n\n_deepseek/flash · 18k · $0,004 / $0,31_");
});
