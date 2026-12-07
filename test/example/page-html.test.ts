import assert from "node:assert/strict";
import { test } from "node:test";
import { answerPage, nodesToHtml } from "../../src/format/page-html.ts";
import { markdownToTelegraph } from "../../src/format/telegraph.ts";

test("page HTML: links only to http(s) and mailto, unknown tags keep their text, text is escaped", () => {
	assert.equal(nodesToHtml([{ tag: "a", attrs: { href: "javascript:alert(1)" }, children: ["x"] }]), "x");
	assert.equal(
		nodesToHtml([{ tag: "a", attrs: { href: 'https://a.dk/?q="1"' }, children: ["y"] }]),
		'<a href="https://a.dk/?q=&quot;1&quot;" rel="noopener noreferrer">y</a>',
	);
	assert.equal(nodesToHtml([{ tag: "script", children: ["<b>"] }]), "&lt;b&gt;");
	assert.match(answerPage("A <b>", "7/12-2026 09:30", []), /<title>A &lt;b&gt;<\/title>/);
});

test("markdownToTelegraph keeps a table as a table on request, and as cards by default", () => {
	const markdown = "| Væv | Pris |\n|---|---|\n| A | 1 |\n| B |";
	const html = nodesToHtml(markdownToTelegraph(markdown, { tables: "table" }));
	assert.equal(
		html,
		'<div class="tw"><table><thead><tr><th>Væv</th><th>Pris</th></tr></thead>' +
			"<tbody><tr><td>A</td><td>1</td></tr><tr><td>B</td><td></td></tr></tbody></table></div>",
	);
	assert.match(nodesToHtml(markdownToTelegraph(markdown)), /<p><b>A<\/b><br><i>Pris: <\/i>1<\/p>/);
});
