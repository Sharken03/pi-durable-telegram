import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_VIEW } from "../../src/channel/docs.ts";
import { withSpend } from "../../src/plugins/workers/direct-price.ts";
import { directFinal, directSpend, footerHead, footerModel } from "../../src/plugins/workers/direct-view.ts";

const turn = { answer: "Done.", lines: ["Read: a.ts", "Bash: ls", "Edit: a.ts"], model: "claude/opus" };
const one = { answer: "Done.", lines: ["Read: a.ts"], model: "claude/opus" };

test("direct final with verbose on: no steps fold and no call in the footer", () => {
	const view = { ...DEFAULT_VIEW, verbose: "on" as const };
	assert.equal(directFinal(turn, view, true).markdown, "Done.\n\n_opus_");
	assert.equal(directFinal(one, view, true).markdown, "Done.\n\n_opus_");
});

test("direct final with verbose full: the steps fold shows the calls", () => {
	const { markdown } = directFinal(turn, { ...DEFAULT_VIEW, verbose: "full" }, true);
	assert.match(markdown, /3 steps · read, bash, edit/);
});

test("direct spend: the turn's price, then the chat's", () => {
	assert.equal(directSpend(0.0042, 0.31), "$0,004 / $0,31");
	assert.equal(directSpend(0.21, 48.7), "$0,21 / $48,70");
	assert.equal(directSpend(0.05, 0.05), "$0,05 / $0,05");
	assert.equal(directSpend(undefined, 0.13), "$0 / $0,13", "a turn that paid nothing still shows the chat's spend");
	assert.equal(directSpend(undefined, 0), "$0 / $0");
});

test("direct final: the footer has the context without the word, then the spend", () => {
	const priced = { ...one, model: "deepseek/flash", context: 18_000, spend: "$0,004 / $0,31" };
	assert.equal(directFinal(priced, DEFAULT_VIEW, true).markdown, "Done.\n\n_deepseek/flash · 18k · $0,004 / $0,31_");
});

test("a price that comes after the answer goes into the sent footer, right after its head", () => {
	const turn = { answer: "Svar", lines: [], model: "claude2/opus", effort: "high", ms: 201_000, context: 66_000 };
	const head = footerHead(turn);
	assert.equal(head, "opus2 · high · 3m21s · 66k");
	const sent = directFinal(turn, DEFAULT_VIEW, false).markdown;
	assert.equal(withSpend(sent, head, "$0,04 / $0,31"), "Svar\n\n_opus2 · high · 3m21s · 66k · $0,04 / $0,31_");
	assert.equal(withSpend("<i>opus2 · high · 3m21s · 66k</i>", head, "$0,04"), "<i>opus2 · high · 3m21s · 66k · $0,04</i>");
	assert.equal(withSpend("no footer", head, "$0,04"), undefined, "a text without the footer is left as it is");
	assert.equal(
		withSpend("Svar\n\n_opus2 · high · 3m21s · 66k · $0 / $0,27_", head, "$0,04 / $0,31", "$0 / $0,27"),
		"Svar\n\n_opus2 · high · 3m21s · 66k · $0,04 / $0,31_",
		"the late price takes the place of the spend the answer was sent with",
	);
});

test("footer model: a Claude model drops the provider and keeps the account's number", () => {
	assert.equal(footerModel("claude/opus"), "opus");
	assert.equal(footerModel("claude2/sonnet"), "sonnet2");
	assert.equal(footerModel("deepseek/flash"), "deepseek/flash", "other providers keep their name");
	assert.equal(footerModel(undefined), undefined);
});
