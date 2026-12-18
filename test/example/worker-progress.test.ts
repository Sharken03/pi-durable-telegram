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

test("worker progress on: the newest thoughts and texts under the head, oldest first, then the latest tool", () => {
	const text = formatProgress("w1", view, lines);
	assert.equal(text, "<b>⏳ w1 · claude/opus · working</b>\n💭 <i>The cache keeps an empty &lt;schema&gt; for an hour.</i>\n💬 Nu retter jeg koden.\n🔧 Senest: edit · wkfclient.py");
	assert.equal(formatProgress("w1", view, ["Read: wkfclient.py"]), "<b>⏳ w1 · claude/opus · working</b>\n🔧 Senest: read · wkfclient.py");
	const thinking = formatProgress("w1", view, lines.slice(0, 2));
	assert.match(thinking, /\n💭 <i>The cache keeps an empty &lt;schema&gt; for an hour\.<\/i>\n🔧 Senest: read · wkfclient\.py$/);
});

test("worker progress full: every thought and text in order between blocks of tool lines", () => {
	const text = formatProgress("w1", view, lines, true);
	assert.equal(
		text,
		"<b>⏳ w1 · claude/opus · working</b>\n<pre>Read: wkfclient.py</pre>\n💭 <i>The cache keeps an empty &lt;schema&gt; for an hour.</i>\n" +
			"<pre>Edit: wkfclient.py</pre>\n💬 Nu retter jeg koden.",
	);
});

test("worker progress on: at most five notes, and long ones only as far as the characters reach", () => {
	const notes = (texts: string[]) => formatProgress("w1", view, texts.flatMap((text) => [`tænker: ${text}`, "bash: ls", "read: a"])).split("\n").slice(1, -1);
	assert.deepEqual(notes(["1", "2", "3", "4", "5", "6"]), ["2", "3", "4", "5", "6"].map((text) => `💭 <i>${text}</i>`));
	const long = (letter: string) => letter.repeat(230);
	assert.deepEqual(notes([long("a"), long("b")]), [`💭 <i>${long("b")}</i>`], "two long thoughts do not fit: the newest stays");
	assert.deepEqual(notes([long("a"), "kort", long("b")]), ["💭 <i>kort</i>", `💭 <i>${long("b")}</i>`]);
	assert.deepEqual(notes(["c".repeat(500)]), [`💭 <i>${"c".repeat(500)}</i>`], "the newest always shows");
});

test("the latest tool line: a file's name, a command's program without arguments, and no bookkeeping", () => {
	const tool = (...given: string[]) => formatProgress("w1", view, given).split("\n").slice(1).join("|");
	assert.equal(tool("read: ../historik/README.md"), "🔧 Senest: read · README.md");
	assert.equal(tool("bash: cd ../x && TOKEN=abc /usr/bin/rg 'a<b' | head"), "🔧 Senest: bash · rg");
	assert.equal(tool("bash: name='x"), "🔧 Senest: bash");
	assert.equal(tool("codemode:"), "🔧 Senest: codemode");
	assert.equal(tool("mcp__hub__fetch_page: https://a.dk/<b>"), "🔧 Senest: fetch_page · https://a.dk/&lt;b&gt;");
	assert.equal(tool("Grep: plan", "TodoWrite:", "steer: stop", "næste besked: ny tur"), "🔧 Senest: grep · plan");
	assert.equal(tool("steer: stop"), "");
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
