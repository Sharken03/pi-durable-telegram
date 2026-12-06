import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ConversationId, Harness } from "@earendil-works/pi-durable";
import { ChatMap, chatKey } from "../../src/channel/docs.ts";
import { CHAPTER_GAP_MS, createMemoryTask, Memory, QUIET_MS, queueMemory } from "../../src/channel/memory.ts";
import { Notes } from "../../src/channel/notes.ts";
import { recordTurn } from "../../src/channel/turns.ts";
import { silentLogger } from "../../src/runtime/log.ts";
import { CHAT, newFaux, startTestAgent, tempDir } from "../helpers/agent.ts";
import { waitFor } from "../helpers/env.ts";
import { FakeTelegram } from "../helpers/fake-telegram.ts";
import { textUpdate } from "../helpers/updates.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const TOPIC = 11;
type Asked = { items: { id: number; text: string }[]; turns: { id: number; user: string }[] };
/** The JSON the update sends the model: the memory's items and the turns it reads. */
const input = (context: { messages: readonly { content: unknown }[] }): Asked =>
	JSON.parse((context.messages.at(-1)?.content as { text: string }[])[0]?.text ?? "{}");

async function memoryTasks(harness: Harness) {
	return (await harness.commit((tx) => tx.scanTasks({ kind: "tg.memory" }, 100), BG)).items;
}

test("memory: the notebook comes over once, each working period is one update and one chapter, and the task ends", async () => {
	const { dir, cleanup } = await tempDir();
	cleanups.push(cleanup);
	const asked: Asked[] = [];
	const faux = newFaux();
	faux.setResponses([
		(context) => {
			asked.push(input(context));
			const first = asked[0]?.turns[0]?.id ?? 0;
			return fauxAssistantMessage(
				JSON.stringify({
					add: [
						{ kind: "rule", text: "commits på engelsk", source: first },
						{ kind: "rule", text: "Brugeren vil have korte svar", source: first },
						{ kind: "decision", text: "Exa er første søgning", why: "bedst i testen" },
					],
					remove: [],
					chapter: { title: "Søgning", text: "Exa blev valgt." },
				}),
			);
		},
		(context) => {
			asked.push(input(context));
			return fauxAssistantMessage('{"add":[{"kind":"open","text":"Deploy venter"}],"remove":[],"chapter":{"title":"Deploy","text":"Klar."}}');
		},
		// The rebuild: the model tries to remove every item, the notebook's rule too.
		(context) => {
			const seen = input(context);
			asked.push(seen);
			const remove = seen.items.map((item) => item.id);
			const chapter = { title: "Igen", text: "Forfra." };
			return fauxAssistantMessage(JSON.stringify({ add: [{ kind: "fact", text: "Bygget igen" }], remove, chapter }));
		},
		(context) => {
			asked.push(input(context));
			return fauxAssistantMessage('{"add":[],"remove":[],"chapter":{"title":"Deploy","text":"Klar."}}');
		},
	]);
	const port = new FakeTelegram();
	const t = await startTestAgent({ dir, faux, port });
	cleanups.push(() => t.close());
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/notes", { threadId: TOPIC }));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.startsWith("The notebook is empty")));
	const conversation = (await t.agent.harness.snapshot(ChatMap, BG))?.chats[chatKey(CHAT, TOPIC)] as ConversationId;

	const task = createMemoryTask({ models: undefined, model: { provider: "x", modelId: "y" }, log: silentLogger });
	const start = Date.now() - 3 * CHAPTER_GAP_MS;
	await t.agent.harness.commit(async (tx) => {
		const notes = await tx.doc(Notes, conversation);
		notes.items = [{ id: 1, kind: "rule", text: "Svar altid på dansk", date: "2026-12-01" }];
		notes.nextId = 2;
		await recordTurn(tx, conversation, { at: start, q: "Skriv commits på engelsk, tak", a: "Ja.", model: "m" });
		await recordTurn(tx, conversation, { at: start + 60_000, q: "Hvilken søgning?", a: "Exa.", model: "m" });
		// More than an hour later: a new working period.
		await recordTurn(tx, conversation, { at: start + 2 * CHAPTER_GAP_MS, q: "Deploy i morgen", a: "Ok.", model: "m" });
		await queueMemory(tx, task, conversation, Date.now() - QUIET_MS - 1000);
	}, BG);

	const doc = await waitFor(async () => {
		const memory = await t.agent.harness.snapshot(Memory, conversation, BG);
		return memory?.chapters.length === 2 && memory.taskId === undefined ? memory : undefined;
	}, { what: "two updates", timeoutMs: 30_000 });
	assert.equal(asked.length, 2);
	assert.deepEqual(asked[0]?.items.map((item) => item.text), ["Svar altid på dansk"], "the model sees the notebook's items");
	assert.deepEqual(asked[0]?.turns.map((turn) => turn.user), ["Skriv commits på engelsk, tak", "Hvilken søgning?"]);
	assert.deepEqual(asked[1]?.turns.map((turn) => turn.user), ["Deploy i morgen"]);
	const first = asked[0]?.turns[0]?.id ?? 0;
	assert.deepEqual(
		doc.items.map(({ id, kind, text, source }) => ({ id, kind, text, ...(source === undefined ? {} : { source }) })),
		[
			{ id: 1, kind: "rule", text: "Svar altid på dansk", source: 0 },
			{ id: 2, kind: "rule", text: "commits på engelsk", source: first },
			{ id: 3, kind: "decision", text: "The user wants: Brugeren vil have korte svar", source: 14 },
			{ id: 4, kind: "decision", text: "Exa er første søgning" },
			{ id: 5, kind: "open", text: "Deploy venter" },
		],
	);
	assert.deepEqual(doc.chapters.map((chapter) => chapter.title), ["Søgning", "Deploy"]);
	assert.equal(doc.cursor, asked[1]?.turns[0]?.id, "the cursor is at the last turn read");
	await waitFor(async () => (await memoryTasks(t.agent.harness)).every((each) => each.state.status === "terminal"), {
		what: "the memory task ends",
	});

	// /notes shows the memory once it has items; clear empties it and the old notebook.
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "/notes", { threadId: TOPIC }));
	const shown = await waitFor(() => port.textsIn(CHAT).find((text) => text.startsWith("Memory: 5 items and 2 chapters")));
	assert.match(shown, /\nRules \(the user's words\):\n- "Svar altid på dansk" \(2026-12-01\)\n- "commits på engelsk" /);
	assert.match(shown, /\nNewest chapters, oldest first \(UTC\):\n.*Søgning\nExa blev valgt\./);

	// /notes rebuild: the notebook comes over again and all turns are read again; the rule stays.
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 4, "/notes rebuild", { threadId: TOPIC }));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.startsWith("The memory starts over")));
	const rebuilt = await waitFor(async () => {
		const memory = await t.agent.harness.snapshot(Memory, conversation, BG);
		return memory?.chapters.length === 2 && memory.taskId === undefined ? memory : undefined;
	}, { what: "the rebuild", timeoutMs: 30_000 });
	assert.equal(asked.length, 4);
	assert.deepEqual(asked[2]?.turns.map((turn) => turn.user), ["Skriv commits på engelsk, tak", "Hvilken søgning?"]);
	assert.deepEqual(rebuilt.items.map(({ kind, text }) => [kind, text]), [
		["rule", "Svar altid på dansk"],
		["fact", "Bygget igen"],
	]);
	assert.deepEqual(rebuilt.chapters.map((chapter) => chapter.title), ["Igen", "Deploy"]);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 3, "/notes clear", { threadId: TOPIC }));
	await waitFor(() => port.textsIn(CHAT).includes("The notebook is empty now."));
	const cleared = await t.agent.harness.snapshot(Memory, conversation, BG);
	assert.deepEqual([cleared?.items.length, cleared?.chapters.length, cleared?.migrated], [0, 0, true]);
	assert.equal((await t.agent.harness.snapshot(Notes, conversation, BG))?.items.length, 0);
});
