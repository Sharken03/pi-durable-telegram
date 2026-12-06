import assert from "node:assert/strict";
import { test } from "node:test";
import { createSteExtension, lazyEngine, newText, STE_PROMPT, steAfterTool } from "../../src/plugins/ste.ts";

const load = lazyEngine();
const LONG_DANISH = `Dette er ${"en meget lang sætning ".repeat(8)}uden punktum før nu.`;
const ok = { output: [{ type: "text" as const, text: "Successfully wrote to a.md" }] };

test("T-ste-text: the new text of each file tool, and nothing for other tools", () => {
	assert.deepEqual(newText("write", { path: "a.md", content: "Hej." }), { path: "a.md", texts: ["Hej."] });
	assert.deepEqual(newText("edit", { path: "a.md", edits: [{ oldText: "x", newText: "y" }, { newText: "z" }] }), {
		path: "a.md",
		texts: ["y", "z"],
	});
	assert.deepEqual(newText("mcp__agent8t__replace_in_file", { path: "a.md", old: "x", new: "y" }), { path: "a.md", texts: ["y"] });
	assert.deepEqual(newText("mcp__agent8t__edit_project_file", { path: "a.md", content: "c" }), { path: "a.md", texts: ["c"] });
	assert.equal(newText("replace_in_file", { path: "a.md", new: "y" }), undefined);
	assert.equal(newText("read", { path: "a.md" }), undefined);
	assert.equal(newText("mcp__other__write", { path: "a.md", content: "c" }), undefined, "an MCP tool named write is not a file tool");
	assert.equal(newText("write", { content: "no path" }), undefined);
});

test("T-ste-note: a hard fault adds a note to the result, and the write stays a success", async () => {
	const after = steAfterTool(load);
	const result = await after({ name: "write", arguments: { path: "a.md", content: LONG_DANISH } }, ok);
	assert.equal(result?.isError, undefined);
	assert.equal(result?.output?.length, 2);
	const note = result?.output?.[1];
	assert.match(note?.type === "text" ? note.text : "", /^STE: 1 fault\(s\) in the new text of a\.md\. The file is saved\.\n.*\[length\/sentence\]/);
});

test("T-ste-quiet: clean text, a failed call, a file with no prose and another tool get no note", async () => {
	const after = steAfterTool(load);
	assert.equal(await after({ name: "write", arguments: { path: "a.md", content: "Botten virker." } }, ok), undefined);
	assert.equal(await after({ name: "write", arguments: { path: "a.md", content: LONG_DANISH } }, { ...ok, isError: true }), undefined);
	assert.equal(await after({ name: "write", arguments: { path: "a.json", content: `{"a": "${LONG_DANISH}"}` } }, ok), undefined);
	assert.equal(await after({ name: "read", arguments: { path: "a.md" } }, ok), undefined);
	const broken = steAfterTool(() => Promise.reject(new Error("no engine")));
	assert.equal(await broken({ name: "write", arguments: { path: "a.md", content: LONG_DANISH } }, ok), undefined);
});

test("T-ste-lint: the tool lists English faults; the prompt stays short", async () => {
	const extension = createSteExtension(load);
	const tool = extension.tools?.find((each) => each.name === "ste_lint");
	assert.ok(tool);
	const result = await tool.execute({ text: "We have added the robust code; it is working." } as never, {} as never, {} as never);
	const text = result.output?.[0]?.type === "text" ? result.output[0].text : "";
	assert.match(text, /^\d+ hard, \d+ soft:\n/);
	assert.ok(STE_PROMPT.length < 1000, `${STE_PROMPT.length} chars`);
});
