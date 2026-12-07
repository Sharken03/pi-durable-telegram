import assert from "node:assert/strict";
import { test } from "node:test";
import { formatProgress } from "../../src/plugins/workers/progress.ts";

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
