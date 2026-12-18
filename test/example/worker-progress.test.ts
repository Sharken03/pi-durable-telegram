import assert from "node:assert/strict";
import { test } from "node:test";
import {
	ANSWER_SO_FAR_CHARS,
	formatProgress,
	plainThought,
	PROGRESS_MAX_CHARS,
	withAnswerSoFar,
} from "../../src/plugins/workers/progress.ts";

const view = { status: "running", turn_active: true, model: "claude/opus" };
const lines = ["Read: wkfclient.py", "tænker: The cache keeps an empty <schema> for an hour.", "Edit: wkfclient.py", "siger: Nu retter jeg koden."];

test("worker progress on: no tool lines, only the newest thought or text under the head", () => {
	const text = formatProgress("w1", view, lines);
	assert.equal(text, "<b>⏳ w1 · claude/opus · working</b>\n💬 Nu retter jeg koden.");
	assert.equal(formatProgress("w1", view, ["Read: wkfclient.py"]), "<b>⏳ w1 · claude/opus · working</b>");
	const thinking = formatProgress("w1", view, lines.slice(0, 2));
	assert.match(thinking, /\n💭 <i>The cache keeps an empty &lt;schema&gt; for an hour\.<\/i>$/);
});

test("worker progress full: every thought and text in order between blocks of tool lines", () => {
	const text = formatProgress("w1", view, lines, true);
	assert.equal(
		text,
		"<b>⏳ w1 · claude/opus · working</b>\n<pre>Read: wkfclient.py</pre>\n💭 <i>The cache keeps an empty &lt;schema&gt; for an hour.</i>\n" +
			"<pre>Edit: wkfclient.py</pre>\n💬 Nu retter jeg koden.",
	);
});

test("a Codex heading shows as a plain italic thought, and other stars stay", () => {
	for (const full of [false, true])
		assert.match(formatProgress("w1", view, ["tænker: **Checking 2003 aerials**"], full), /\n💭 <i>Checking 2003 aerials<\/i>$/);
	assert.equal(plainThought("**First part** **Second part**"), "First part Second part");
	assert.equal(plainThought("**First part** **Second pa…"), "First part Second pa…");
	for (const text of ["src/**/*.ts and test/**/*.ts", "**/*.ts and **/*.js", "2**3 or 2 ** 3"]) assert.equal(plainThought(text), text);
});

test("withAnswerSoFar: the end of the answer being written, escaped, under the progress text", () => {
	assert.equal(withAnswerSoFar("<b>top</b>", "  "), "<b>top</b>");
	assert.equal(withAnswerSoFar("<b>top</b>", "Svar <i> & mere"), "<b>top</b>\n\nSvar &lt;i&gt; &amp; mere");
	const long = withAnswerSoFar("<b>top</b>", `${"a".repeat(5_000)}slut`);
	assert.ok(long.startsWith("<b>top</b>\n\n…a"));
	assert.ok(long.endsWith("slut"));
	assert.ok(long.length <= "<b>top</b>".length + 3 + ANSWER_SO_FAR_CHARS);
	const escaped = withAnswerSoFar("x", "<".repeat(3_000));
	assert.ok(escaped.length <= PROGRESS_MAX_CHARS);
	assert.equal(withAnswerSoFar("y".repeat(PROGRESS_MAX_CHARS - 50), "tekst"), "y".repeat(PROGRESS_MAX_CHARS - 50), "no room");
	const full = "y".repeat(PROGRESS_MAX_CHARS - 103);
	assert.equal(withAnswerSoFar(full, "<".repeat(200)), full, "an escaped end that cannot fit is left out");
	assert.equal(withAnswerSoFar("x", "😀".repeat(1_000)).includes("\ud83d\n"), false);
});
