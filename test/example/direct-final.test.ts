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

test("direct spend: the turn's price, then the chat's", () => {
	assert.equal(directSpend(0.0042, 0.31), "$0,004 / $0,31");
	assert.equal(directSpend(0.21, 48.7), "$0,21 / $48,70");
	assert.equal(directSpend(0.05, undefined), "$0,05 / $0,05");
	assert.equal(directSpend(undefined, 3), undefined, "a turn that paid nothing says nothing");
});

test("direct final: the footer has the context without the word, then the spend", () => {
	const priced = { ...one, model: "deepseek/flash", context: 18_000, spend: "$0,004 / $0,31" };
	assert.equal(directFinal(priced, DEFAULT_VIEW, true).markdown, "Done.\n\n_deepseek/flash · 18k · $0,004 / $0,31_");
});
