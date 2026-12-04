import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { CompactionEntry, type ConversationId, type EntryRecord, type Harness } from "@earendil-works/pi-durable";
import { SUMMARY_HEAD } from "../../src/channel/bot-turns.ts";
import { ChatMap, chatKey } from "../../src/channel/docs.ts";
import { Memory } from "../../src/channel/memory.ts";
import { type TurnData, TurnEntry } from "../../src/channel/turns.ts";
import { CHAT, newFaux, startTestAgent, tempDir } from "../helpers/agent.ts";
import { waitFor } from "../helpers/env.ts";
import { FakeTelegram } from "../helpers/fake-telegram.ts";
import { textUpdate } from "../helpers/updates.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const TOPIC = 9;

async function entries(harness: Harness, conversation: ConversationId): Promise<readonly EntryRecord[]> {
	const handle = await harness.conversation(conversation, BG);
	return (await handle?.entries({ order: "ascending" }, 500, undefined, BG))?.items ?? [];
}

test("bot turns: each run in a topic is a tg.turn, the memory waits for it, and a compaction takes the memory", async () => {
	const { dir, cleanup } = await tempDir();
	cleanups.push(cleanup);
	const answer = (n: number) => `Svar ${n}: ${"lang forklaring ".repeat(400)}`.trim();
	const faux = newFaux();
	faux.setResponses([1, 2, 3].map((n) => fauxAssistantMessage(answer(n))));
	const port = new FakeTelegram();
	// A small context cap, so a compaction keeps only the newest turns.
	const t = await startTestAgent({ dir, faux, port, config: { PI_CONTEXT_CAP: "12000" } });
	cleanups.push(() => t.close());
	for (const n of [1, 2, 3]) {
		await t.agent.channel.handleUpdate(textUpdate(CHAT, n, `Spørgsmål ${n} ${"detalje ".repeat(100)}`, { threadId: TOPIC }));
		await waitFor(async () => {
			const conversation = (await t.agent.harness.snapshot(ChatMap, BG))?.chats[chatKey(CHAT, TOPIC)] as ConversationId;
			if (conversation === undefined) return false;
			return (await entries(t.agent.harness, conversation)).filter((entry) => TurnEntry.is(entry)).length === n;
		}, { what: `turn ${n}` });
	}
	const conversation = (await t.agent.harness.snapshot(ChatMap, BG))?.chats[chatKey(CHAT, TOPIC)] as ConversationId;
	const all = await entries(t.agent.harness, conversation);
	const turns = all.filter((entry) => TurnEntry.is(entry)).map((entry) => ({ id: Number(entry.id), turn: entry.data as TurnData }));
	const first = turns[0]?.turn;
	assert.equal(first?.source, "bot");
	assert.match(first?.q ?? "", /^Spørgsmål 1 detalje/, "the message without its time stamp line");
	assert.equal(first?.a, answer(1));
	assert.ok(first?.from !== undefined && first.to !== undefined && first.from < first.to && first.to < (turns[0]?.id ?? 0));
	const memory = await t.agent.harness.snapshot(Memory, conversation, BG);
	assert.ok(memory?.taskId !== undefined && (memory.due ?? 0) > Date.now(), "the memory waits for the topic to go quiet");

	// The memory has a rule but has read no turn yet: the compaction takes it and the compacted turn, and asks no model.
	await t.agent.harness.commit(async (tx) => {
		const doc = await tx.doc(Memory, conversation);
		doc.items.push({ id: 1, kind: "rule", text: "Svar altid kort", date: "2026-12-04", source: turns[0]?.id ?? 0 });
		doc.nextId = 2;
	}, BG);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 4, "/compact", { threadId: TOPIC }));
	await waitFor(() => port.textsIn(CHAT).some((text) => text === "Compacted." || text === "Nothing to compact."), {
		what: "the compaction",
	});
	assert.ok(port.textsIn(CHAT).includes("Compacted."));
	const summary = (await entries(t.agent.harness, conversation)).find((entry) => CompactionEntry.is(entry));
	const text = JSON.stringify(summary?.model);
	assert.ok(text.includes(SUMMARY_HEAD.slice(1)), "the memory's summary");
	assert.ok(text.includes("Svar altid kort"));
	assert.ok(text.includes("Spørgsmål 1 "), "the compacted turn the memory has not read is word for word");
	assert.ok(!text.includes("Spørgsmål 3 "), "a kept turn is not in the summary");
	const line = t.logs.find((each) => each.includes("compaction_summary"));
	assert.match(line ?? "", / by=memory unread=1 /, "the log tells that the memory wrote the summary");
});
