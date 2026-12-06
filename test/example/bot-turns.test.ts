import assert from "node:assert/strict";
import { test } from "node:test";
import type { ConversationId, EntryId, EntryRecord } from "@earendil-works/pi-durable";
import { EMPTY_NUDGE } from "../../src/agent/empty-answer.ts";
import {
	type BotTurn,
	botTurn,
	type CompactionSummary,
	memorySummary,
	OLDER_HEAD,
	SUMMARY_HEAD,
	UNREAD_CHARS,
} from "../../src/channel/bot-turns.ts";
import { MEMORY_GUIDE, type MemoryDoc } from "../../src/channel/memory.ts";

const CONVERSATION = 5 as ConversationId;
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

const entry = (id: number, kind: string, model?: unknown[], data?: unknown): EntryRecord =>
	({ id: id as EntryId, conversationId: CONVERSATION, kind, ...(model === undefined ? {} : { model }), ...(data === undefined ? {} : { data }) }) as EntryRecord;
const user = (id: number, text: string, timestamp = 1_000) =>
	entry(id, "pi.user", [{ role: "user", content: [{ type: "text", text }], timestamp }]);
const assistant = (id: number, content: unknown[], stopReason = "stop") =>
	entry(id, "pi.assistant", [{ role: "assistant", content, provider: "deepseek", model: "deepseek-v4", api: "x", usage, stopReason, timestamp: 2_000 }]);
const result = (id: number) =>
	entry(id, "pi.tool-result", [{ role: "toolResult", toolCallId: "c1", toolName: "read", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 1_500 }]);
const system = (id: number) => entry(id, "pi.system", [{ role: "system", content: "prompt", timestamp: 0 }]);
const summaryEntry = (id: number, inner: string) =>
	entry(id, "pi.compaction", [{ role: "user", content: [{ type: "text", text: `The conversation history before this point was compacted into the following summary:\n\n<summary>\n${inner}\n</summary>` }], timestamp: 0 }], { reason: "threshold" });
const turn = (id: number, from: number, to: number, q: string): BotTurn => ({
	id,
	turn: { at: 3_000 + id, q, a: `svar på ${q}`, model: "deepseek/deepseek-v4", source: "bot", from, to },
});
const text = (result: CompactionSummary) => (result.by === "memory" ? result.summary : undefined);
const memory = (cursor: number): MemoryDoc => ({
	items: [{ id: 1, kind: "rule", text: "Svar altid på dansk", date: "2026-12-04", source: 3 }],
	nextId: 2,
	removed: [],
	chapters: [{ from: 0, to: 60_000, first: 3, last: 3, title: "Start", text: "Brugeren bad om dansk." }],
	cursor,
});

test("botTurn: the user's messages without time stamps, the final answer, its model and the tool calls", () => {
	const run = [
		user(10, "[2026-12-04 10:00 CET]\nHvad står der i a.ts?", 1_234),
		assistant(11, [{ type: "text", text: "Jeg læser den." }, { type: "toolCall", id: "c1", name: "read", arguments: { path: "src/a.ts", limit: 20 } }], "toolUse"),
		result(12),
		user(13, EMPTY_NUDGE),
		assistant(14, [{ type: "thinking", thinking: "hmm" }, { type: "text", text: "Den eksporterer `a`." }]),
	];
	assert.deepEqual(botTurn(run, 10, 14, 9_000), {
		at: 9_000,
		started: 1_234,
		q: "Hvad står der i a.ts?",
		a: "Den eksporterer `a`.",
		model: "deepseek/deepseek-v4",
		tools: ["read: src/a.ts"],
		source: "bot",
		from: 10,
		to: 14,
	});
	assert.equal(botTurn([system(1)], 1, 1, 0), undefined, "a run with no message and no answer has no turn");
});

test("botTurn: of a worker's report or a reminder only the head is in the turn, never as the user's words", () => {
	const report =
		'[worker wa9cf5020 done, 202s, /home/x/elbil]\n<worker_log id="wa9cf5020">\nSvar altid med pris og batteri.\n</worker_log>';
	const worker = botTurn([user(10, report), assistant(11, [{ type: "text", text: "14 kandidater." }])], 10, 11, 0);
	assert.equal(worker?.q, "[worker wa9cf5020 done, 202s, /home/x/elbil]");
	const reminder = "[reminder 3, set 2026-12-04 10:00 CET] Tjek batteriet på bilen i Silkeborg";
	const wake = botTurn([user(10, reminder), assistant(11, [{ type: "text", text: "Gjort." }])], 10, 11, 0);
	assert.equal(wake?.q, "[reminder 3, set 2026-12-04 10:00 CET]");
	const own = botTurn([user(10, "[2026-12-04 10:00 CET]\n[Vigtigt] Brug altid km-pris")], 10, 10, 0);
	assert.equal(own?.q, "[Vigtigt] Brug altid km-pris", "the user's own bracket stays");
});

test("memorySummary: the memory and the unread compacted turns stand in, when every compacted message is in a turn", () => {
	const entries = [system(1), user(2, "a"), assistant(3, [{ type: "text", text: "svar på a" }]), user(5, "b"), assistant(6, [{ type: "text", text: "svar på b" }])];
	const turns = [turn(4, 2, 3, "a"), turn(7, 5, 6, "b"), turn(10, 8, 9, "c")];
	const result = memorySummary(entries, 8, turns, memory(4));
	assert.equal(result.by === "memory" && result.unread, 1);
	const summary = text(result);
	assert.ok(summary !== undefined);
	assert.ok(summary.startsWith(SUMMARY_HEAD));
	assert.ok(summary.includes(`\nMemory:\n${MEMORY_GUIDE}\n\nRules (the user's words):\n- "Svar altid på dansk" (2026-12-04, #3)\n`));
	assert.match(summary, /\nRecent chapters, oldest first \(UTC\):\n.*Start\nBrugeren bad om dansk\./);
	assert.match(summary, /\nThe last 1 compacted turns, which the memory has not read yet, word for word:\n## #7 · .*\nUser:\nb\n\nAnswer:\nsvar på b$/);
	assert.doesNotMatch(summary, /User:\na\n/, "a turn the memory has read is in the memory");
	assert.doesNotMatch(summary, /User:\nc\n/, "a kept turn is not in the summary");

	assert.deepEqual(
		memorySummary(entries, 8, turns.slice(1), memory(4)),
		{ by: "model", why: "unrecorded", entry: 2 },
		"a message in no turn: the model summarizes",
	);
	assert.deepEqual(
		memorySummary(entries, 8, turns, { ...memory(4), items: [] }),
		{ by: "model", why: "no memory" },
		"an empty memory: the model summarizes",
	);
	const long = (n: number) => Array.from({ length: n }, (_, i) => ({ ...turn(20 + i, 10 + i, 10 + i, "x"), turn: { ...turn(20 + i, 10 + i, 10 + i, "x").turn, a: "x".repeat(20_000) } }));
	const some = text(memorySummary(entries, 100, [...turns.slice(0, 2), ...long(2)], memory(4)));
	assert.match(some ?? "", /\n… cut: 20000 characters; history_open 20\n/, "a cut turn names the bot's tool");
	const all = [...turns.slice(0, 2), ...long(Math.ceil(UNREAD_CHARS / 8_000))];
	assert.deepEqual(
		memorySummary(entries, 100, all, memory(4)),
		{ by: "model", why: "too many unread" },
		"too many unread turns: the model summarizes",
	);
});

test("memorySummary: a model's summary before the memory is carried on, once, under its own line", () => {
	const turns = [turn(4, 2, 3, "a")];
	const first = text(memorySummary([summaryEntry(1, "Tidligere: brugeren byggede X."), user(2, "a"), assistant(3, [])], 5, turns, memory(4)));
	assert.ok(first?.endsWith(`\n${OLDER_HEAD}\nTidligere: brugeren byggede X.`));
	const again = text(memorySummary([summaryEntry(1, first ?? ""), user(2, "a"), assistant(3, [])], 5, turns, memory(4)));
	assert.equal(again?.split(OLDER_HEAD).length, 2, "the older summary is there once");
	assert.ok(again?.endsWith(`\n${OLDER_HEAD}\nTidligere: brugeren byggede X.`));
	const own = text(memorySummary([summaryEntry(1, `${SUMMARY_HEAD} x]\nMemory:\n- y`), user(2, "a"), assistant(3, [])], 5, turns, memory(4)));
	assert.ok(own !== undefined && !own.includes(OLDER_HEAD), "a summary the memory wrote is not carried on");
});
