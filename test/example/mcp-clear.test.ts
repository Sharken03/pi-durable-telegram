import assert from "node:assert/strict";
import { test } from "node:test";
import type { Message } from "@earendil-works/pi-ai";
import { CLEAR_MIN_CHARS, CLEAR_STEP_TURNS, clearOldResults } from "../../src/plugins/mcp-clear.ts";

const big = "x".repeat(CLEAR_MIN_CHARS);
const user = (text: string): Message => ({ role: "user", content: text, timestamp: 0 });
const result = (id: string, tool: string, text: string): Message =>
	({ role: "toolResult", toolCallId: id, toolName: tool, content: [{ type: "text", text }], isError: false, timestamp: 0 }) as Message;

/** `turns` user turns; each has one large web result and one small web result. */
function chat(turns: number): Message[] {
	return Array.from({ length: turns }, (_, i) => [
		user(`q${i + 1}`),
		result(`big${i + 1}`, "mcp__web__web_search", big),
		result(`small${i + 1}`, "mcp__web__web_search", "short"),
	]).flat();
}
const cleared = (messages: readonly Message[]) =>
	messages.flatMap((m) =>
		m.role === "toolResult" && m.content[0]?.type === "text" && m.content[0].text.startsWith("[Old result") ? [m.toolCallId] : [],
	);
const keep2 = (tool: string) => (tool.startsWith("mcp__web__") ? 2 : undefined);

test("T-mcp-clear-step: old large results are cleared in steps; recent and small results stay whole", () => {
	assert.equal(CLEAR_STEP_TURNS, 4);
	const short = chat(5);
	assert.equal(clearOldResults(short, keep2), short, "nothing to clear returns the same array");
	assert.deepEqual(cleared(clearOldResults(chat(6), keep2)), ["big1", "big2", "big3", "big4"]);
	assert.deepEqual(cleared(clearOldResults(chat(9), keep2)), ["big1", "big2", "big3", "big4"], "the boundary waits for the next step");
	assert.deepEqual(cleared(clearOldResults(chat(10), keep2)), ["big1", "big2", "big3", "big4", "big5", "big6", "big7", "big8"]);
	const note = clearOldResults(chat(6), keep2)[1];
	assert.match(note?.role === "toolResult" && note.content[0]?.type === "text" ? note.content[0].text : "", /mcp__web__web_search .*1500 characters/);
});

test("T-mcp-clear-prefix: requests between two steps share the same prefix, so the prompt cache still hits", () => {
	const six = clearOldResults(chat(6), keep2);
	const eight = clearOldResults(chat(8), keep2);
	assert.deepEqual(eight.slice(0, six.length), six);
});

test("T-mcp-clear-skip: other tools, images and the stored messages are not changed", () => {
	const messages = chat(6);
	const other = clearOldResults(messages, () => undefined);
	assert.equal(other, messages);
	const image = [
		user("q1"),
		{
			role: "toolResult",
			toolCallId: "img",
			toolName: "mcp__web__fetch_content",
			content: [
				{ type: "text", text: big },
				{ type: "image", data: "AA==", mimeType: "image/png" },
			],
			isError: false,
			timestamp: 0,
		} as Message,
		...chat(8),
	];
	assert.deepEqual(cleared(clearOldResults(image, keep2)).includes("img"), false);
	clearOldResults(messages, keep2);
	assert.equal(cleared(messages).length, 0, "the input array is not changed");
});
