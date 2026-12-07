import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_VIEW } from "../../src/channel/docs.ts";
import { directFinal } from "../../src/plugins/workers/direct-view.ts";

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
