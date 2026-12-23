import assert from "node:assert/strict";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ConversationId, Harness } from "@earendil-works/pi-durable";
import { ChatMap, chatKey } from "../../src/channel/docs.ts";
import { CHAPTER_GAP_MS, createMemoryTask, Memory, QUIET_MS, queueMemory, requestFailure } from "../../src/channel/memory.ts";
import { Notes } from "../../src/channel/notes.ts";
import { recordTurn } from "../../src/channel/turns.ts";
import { importTurns } from "../../src/channel/turns-import.ts";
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

test("memory: a batch waits while the model cannot be asked, a bad answer skips it, and a reread file reads it again", async () => {
	const { dir, cleanup } = await tempDir();
	cleanups.push(cleanup);
	const asked: Asked[] = [];
	const faux = newFaux();
	const fact = (text: string) => (context: Parameters<typeof input>[0]) => {
		asked.push(input(context));
		return fauxAssistantMessage(JSON.stringify({ add: [{ kind: "fact", text }], remove: [], chapter: { title: text, text } }));
	};
	faux.setResponses([
		fauxAssistantMessage("", { stopReason: "error", errorMessage: '402: {"message":"Insufficient Balance"}' }),
		fauxAssistantMessage("not a change"),
		fact("to"),
		fact("en igen"),
		fact("to igen"),
	]);
	const port = new FakeTelegram();
	const t = await startTestAgent({ dir, faux, port });
	cleanups.push(() => t.close());
	const { harness, config } = t.agent;
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/notes", { threadId: TOPIC }));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.startsWith("The notebook is empty")));
	const conversation = (await harness.snapshot(ChatMap, BG))?.chats[chatKey(CHAT, TOPIC)] as ConversationId;
	const task = createMemoryTask({ models: undefined, model: { provider: "x", modelId: "y" }, log: silentLogger });
	const start = Date.now() - 3 * CHAPTER_GAP_MS;
	const memory = () => harness.snapshot(Memory, conversation, BG);
	/** Update now, in a new task: a task that waits for its next try would sleep on. */
	const updateNow = (turn?: { at: number; q: string }) =>
		harness.commit(async (tx) => {
			const doc = await tx.doc(Memory, conversation);
			doc.migrated = true;
			delete doc.taskId;
			if (turn !== undefined) await recordTurn(tx, conversation, { ...turn, a: "Ja.", model: "m" });
			await queueMemory(tx, task, conversation, Date.now() - QUIET_MS - 1000);
		}, BG);

	// Two bad answers before this: one more skips the batch, but missing credits are not a bad answer.
	await harness.commit(async (tx) => {
		(await tx.doc(Memory, conversation)).failures = 2;
	}, BG);
	await updateNow({ at: start, q: "en" });
	const waiting = await waitFor(async () => {
		const doc = await memory();
		return doc?.lastError === undefined ? undefined : doc;
	}, { what: "the failed request" });
	assert.match(waiting.lastError ?? "", /^402/);
	assert.deepEqual([waiting.cursor, waiting.failures], [0, 2], "the batch waits and the count stands");
	assert.ok((waiting.due ?? 0) > Date.now(), "it tries again later");

	await updateNow();
	const skipped = await waitFor(async () => {
		const doc = await memory();
		return (doc?.cursor ?? 0) > 0 && doc?.taskId === undefined ? doc : undefined;
	}, { what: "the skipped batch" });
	assert.equal(skipped.items.length, 0);
	await updateNow({ at: start + 2 * CHAPTER_GAP_MS, q: "to" });
	const after = await waitFor(async () => {
		const doc = await memory();
		return doc?.items.length === 1 && doc.taskId === undefined ? doc : undefined;
	}, { what: "the update after it" });
	assert.deepEqual(asked.map(({ turns }) => turns.map((turn) => turn.user)), [["to"]], "the skipped turn is missing");

	// Back to the state before the skipped turn: both turns are read, in order, with new ids.
	const files = join(config.dataDir, "turns-import");
	await mkdir(files, { recursive: true });
	await writeFile(join(files, "again.json"), JSON.stringify({ conversation, reread: skipped.cursor }));
	await importTurns(harness, config.dataDir, silentLogger, BG, task);
	assert.deepEqual(await readdir(files), [], "the file is gone");
	const reread = await waitFor(async () => {
		const doc = await memory();
		return doc?.items.length === 2 && doc.taskId === undefined ? doc : undefined;
	}, { what: "the reread" });
	assert.deepEqual(asked.slice(1).map(({ turns }) => turns.map((turn) => turn.user)), [["en"], ["to"]]);
	assert.deepEqual(asked[1]?.items, [], "the later fact is not there while the older turn is read");
	assert.deepEqual(reread.items.map((item) => item.text), ["en igen", "to igen"]);
	assert.ok((reread.items[0]?.id ?? 0) > (after.items[0]?.id ?? 0), "an id never names two items");
	assert.equal(reread.cursor, after.cursor);

	// A turn before the memory's first state has nothing to go back to: the memory stays, and so does the file.
	await writeFile(join(files, "none.json"), JSON.stringify({ conversation, reread: 1 }));
	await importTurns(harness, config.dataDir, silentLogger, BG, task);
	assert.deepEqual(await readdir(files), ["none.json"]);
	assert.equal((await memory())?.items.length, 2);
});

test("memory: an update that would wipe the items is refused, and the last try keeps them and adds its own", async () => {
	const { dir, cleanup } = await tempDir();
	cleanups.push(cleanup);
	const faux = newFaux();
	const wipeAll = (text: string) => (context: Parameters<typeof input>[0]) =>
		fauxAssistantMessage(JSON.stringify({ add: [{ kind: "fact", text }], remove: input(context).items.map((item) => item.id) }));
	faux.setResponses([wipeAll("first"), wipeAll("last")]);
	const port = new FakeTelegram();
	const t = await startTestAgent({ dir, faux, port });
	cleanups.push(() => t.close());
	const { harness } = t.agent;
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/notes", { threadId: TOPIC }));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.startsWith("The notebook is empty")));
	const conversation = (await harness.snapshot(ChatMap, BG))?.chats[chatKey(CHAT, TOPIC)] as ConversationId;
	const task = createMemoryTask({ models: undefined, model: { provider: "x", modelId: "y" }, log: silentLogger });
	const memory = () => harness.snapshot(Memory, conversation, BG);
	const updateNow = (failures: number) =>
		harness.commit(async (tx) => {
			const doc = await tx.doc(Memory, conversation);
			doc.failures = failures;
			delete doc.taskId;
			await queueMemory(tx, task, conversation, Date.now() - QUIET_MS - 1000);
		}, BG);
	await harness.commit(async (tx) => {
		const doc = await tx.doc(Memory, conversation);
		doc.migrated = true;
		doc.items = Array.from({ length: 12 }, (_, index) => ({ id: index + 1, kind: "fact" as const, text: `${index}`, date: "2026-12-01" }));
		doc.nextId = 13;
		await recordTurn(tx, conversation, { at: Date.now() - CHAPTER_GAP_MS, q: "en", a: "Ja.", model: "m" });
	}, BG);

	await updateNow(0);
	const refused = await waitFor(async () => {
		const doc = await memory();
		return doc?.lastError === undefined ? undefined : doc;
	}, { what: "the refused update" });
	assert.equal(refused.lastError, "the update would remove 12 of 12 items");
	assert.deepEqual([refused.items.length, refused.cursor, refused.failures], [12, 0, 1], "nothing changed, and it tries again");

	await updateNow(2);
	const kept = await waitFor(async () => {
		const doc = await memory();
		return (doc?.cursor ?? 0) > 0 ? doc : undefined;
	}, { what: "the last try" });
	assert.deepEqual([kept.items.length, kept.items.at(-1)?.text, kept.failures], [13, "last", 0]);
	assert.equal(kept.lastError, undefined);
});

test("requestFailure: a known outage waits, and any other error counts towards skipping the batch", () => {
	const waits = (error: string) => requestFailure(error).wait;
	for (const error of ["402: Insufficient Balance", "429: slow down", "503 Service Unavailable", "Request timed out.: Connect Timeout Error", "fetch failed"])
		assert.equal(waits(error), true, error);
	for (const error of ["400: context too long", "422: invalid", "The model refused to complete the request", "Provider stopped with: sensitive"])
		assert.equal(waits(error), false, error);
});
