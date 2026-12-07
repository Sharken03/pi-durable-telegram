import assert from "node:assert/strict";
import { test } from "node:test";
import { markdownToTelegraph, telegraphText } from "../../src/format/telegraph.ts";

test("telegraph: inline marks, links and escaped characters", () => {
	const nodes = markdownToTelegraph("Fandt **tre** væve, se [DBA](https://dba.dk/x?a=1&b=2) og `kode` & <tegn>.");
	assert.deepEqual(nodes, [
		{
			tag: "p",
			children: [
				"Fandt ",
				{ tag: "b", children: ["tre"] },
				" væve, se ",
				{ tag: "a", attrs: { href: "https://dba.dk/x?a=1&b=2" }, children: ["DBA"] },
				" og ",
				{ tag: "code", children: ["kode"] },
				" & <tegn>.",
			],
		},
	]);
});

test("telegraph: lines of a paragraph keep their breaks; a blank line starts a new paragraph", () => {
	const nodes = markdownToTelegraph("en\nto\n\ntre");
	assert.deepEqual(nodes, [
		{ tag: "p", children: ["en", { tag: "br" }, "to"] },
		{ tag: "p", children: ["tre"] },
	]);
});

test("telegraph: a table becomes one card per row, empty cells left out", () => {
	const md = "| Annonce | Pris | Link |\n|---|---|---|\n| **Billedvev** | 300 NOK | [finn](https://finn.no/1) |\n| Lille | 100 kr. | |";
	assert.deepEqual(markdownToTelegraph(md), [
		{
			tag: "p",
			children: [
				{ tag: "b", children: [{ tag: "b", children: ["Billedvev"] }] },
				{ tag: "br" },
				{ tag: "i", children: ["Pris: "] },
				"300 NOK",
				{ tag: "br" },
				{ tag: "i", children: ["Link: "] },
				{ tag: "a", attrs: { href: "https://finn.no/1" }, children: ["finn"] },
			],
		},
		{ tag: "p", children: [{ tag: "b", children: ["Lille"] }, { tag: "br" }, { tag: "i", children: ["Pris: "] }, "100 kr."] },
	]);
});

test("telegraph: headings, lists, quotes, rules and code", () => {
	const md = [
		"## Brugte",
		"### Lille",
		"- en",
		"  fortsat",
		"- *to*",
		"",
		"1. første",
		"> citat",
		"> linje",
		"---",
		"```bash",
		"echo <hi>",
		"```",
		"Slut",
	].join("\n");
	assert.deepEqual(markdownToTelegraph(md), [
		{ tag: "h3", children: ["Brugte"] },
		{ tag: "h4", children: ["Lille"] },
		{
			tag: "ul",
			children: [
				{ tag: "li", children: ["en", { tag: "br" }, "fortsat"] },
				{ tag: "li", children: [{ tag: "i", children: ["to"] }] },
			],
		},
		{ tag: "ol", children: [{ tag: "li", children: ["første"] }] },
		{ tag: "blockquote", children: ["citat", { tag: "br" }, "linje"] },
		{ tag: "hr" },
		{ tag: "pre", children: ["echo <hi>"] },
		{ tag: "p", children: ["Slut"] },
	]);
});

test("telegraph: a fold and buttons become plain text", () => {
	const md = "<details><summary>Mere</summary>\nIndhold\n</details>";
	assert.equal(telegraphText(markdownToTelegraph(md)), "MereIndhold");
});

test("telegraph: a spoiler keeps its text", () => {
	assert.deepEqual(markdownToTelegraph("a ||skjult|| b"), [{ tag: "p", children: ["a ", "skjult", " b"] }]);
});
