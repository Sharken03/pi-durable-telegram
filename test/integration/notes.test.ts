import assert from "node:assert/strict";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ConversationId, Harness } from "@earendil-works/pi-durable";
import { ChatMap, chatKey } from "../../src/channel/docs.ts";
import { createNotesTask, Notes, QUIET_MS, queueNoteTurn } from "../../src/channel/notes.ts";
import { silentLogger } from "../../src/runtime/log.ts";
import { TelegramApiError } from "../../src/telegram/errors.ts";
import { CHAT, newFaux, startTestAgent, tempDir } from "../helpers/agent.ts";
import { waitFor } from "../helpers/env.ts";
import { FakeTelegram } from "../helpers/fake-telegram.ts";
import { textUpdate } from "../helpers/updates.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const TOPIC = 7;
const WEEK = 7 * 24 * 60 * 60_000;

async function notesTasks(harness: Harness) {
	return (await harness.commit((tx) => tx.scanTasks({ kind: "tg.notes" }, 100), BG)).items;
}

test("notes: a quiet topic's turns become notebook items; /notes shows them; a deleted topic's notebook is emptied", async () => {
	const { dir, cleanup } = await tempDir();
	cleanups.push(cleanup);
	let offset = 0;
	const now = () => Date.now() + offset;
	const asked: string[] = [];
	const faux = newFaux();
	faux.setResponses([
		(context) => {
			asked.push(JSON.stringify(context.messages));
			return fauxAssistantMessage('{"add":[{"kind":"rule","text":"Svar altid på dansk"}],"remove":[]}');
		},
	]);
	const port = new FakeTelegram();
	const start = () => startTestAgent({ dir, faux, port, deps: { now } });
	let t = await start();
	const say = async (id: number, text: string, done: (texts: string[]) => boolean) => {
		await t.agent.channel.handleUpdate(textUpdate(CHAT, id, text, { threadId: TOPIC }));
		await waitFor(() => done(port.textsIn(CHAT)), { what: text });
	};
	await say(1, "/notes", (texts) => texts.some((text) => text.startsWith("The notebook is empty")));
	const conversation = (await t.agent.harness.snapshot(ChatMap, BG))?.chats[chatKey(CHAT, TOPIC)] as ConversationId;
	assert.ok(conversation !== undefined);

	// A turn that ended more than QUIET_MS ago: the update runs at once.
	const task = createNotesTask({ models: undefined, model: { provider: "x", modelId: "y" }, port: () => port, log: silentLogger });
	const turn = { q: "Svar på dansk fremover", a: "Det gør jeg." };
	await t.agent.harness.commit((tx) => queueNoteTurn(tx, task, conversation, turn, now() - QUIET_MS - 1000), BG);
	const doc = await waitFor(async () => {
		const notes = await t.agent.harness.snapshot(Notes, conversation, BG);
		return notes?.items.length === 1 && notes.checkAt !== undefined ? notes : undefined;
	});
	assert.match(asked[0] ?? "", /new_turns.*Svar på dansk fremover/);
	assert.deepEqual(doc.items.map((item) => [item.kind, item.text]), [["rule", "Svar altid på dansk"]]);
	assert.deepEqual(doc.pending, []);
	assert.ok((doc.checkAt ?? 0) > now() + WEEK - 60_000, "the topic is checked in a week");

	await say(2, "/notes", (texts) => texts.some((text) => text.includes("- Svar altid på dansk (")));

	// A week later the topic is gone: the check is invisible while it exists, and empties the notebook when it is not.
	await t.close();
	port.use((call) => {
		if (call.method === "renameTopic") throw new TelegramApiError("editForumTopic", 400, "Bad Request: message thread not found");
	});
	offset += WEEK + 60_000;
	t = await start();
	cleanups.push(() => t.close());
	await waitFor(async () => (await notesTasks(t.agent.harness)).every((each) => each.state.status === "terminal"), {
		what: "the notes task ends",
	});
	const cleared = await t.agent.harness.snapshot(Notes, conversation, BG);
	assert.deepEqual(cleared?.items, []);
	assert.equal(cleared?.taskId, undefined);
	assert.ok(port.calls.some((call) => call.method === "renameTopic" && call.threadId === TOPIC && call.text === ""));
	assert.equal(port.renamedTopics.length, 0, "the check never renames the topic");
});

test("notes: /notes clear empties the notebook; a topic that exists keeps its notebook and its weekly check", async () => {
	const { dir, cleanup } = await tempDir();
	cleanups.push(cleanup);
	let offset = 0;
	const now = () => Date.now() + offset;
	const faux = newFaux();
	faux.setResponses([fauxAssistantMessage('{"add":[{"kind":"fact","text":"Pi 3B+ har 1 GB RAM"}],"remove":[]}')]);
	const port = new FakeTelegram();
	const start = () => startTestAgent({ dir, faux, port, deps: { now } });
	let t = await start();
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/notes", { threadId: TOPIC }));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.startsWith("The notebook is empty")));
	const conversation = (await t.agent.harness.snapshot(ChatMap, BG))?.chats[chatKey(CHAT, TOPIC)] as ConversationId;
	const task = createNotesTask({ models: undefined, model: { provider: "x", modelId: "y" }, port: () => port, log: silentLogger });
	await t.agent.harness.commit(
		(tx) => queueNoteTurn(tx, task, conversation, { q: "hvor meget RAM?", a: "1 GB" }, now() - QUIET_MS - 1000),
		BG,
	);
	await waitFor(async () => (await t.agent.harness.snapshot(Notes, conversation, BG))?.items.length === 1);

	await t.close();
	offset += WEEK + 60_000;
	t = await start();
	cleanups.push(() => t.close());
	await waitFor(() => port.calls.some((call) => call.method === "renameTopic"), { what: "the weekly check" });
	const kept = await waitFor(async () => {
		const notes = await t.agent.harness.snapshot(Notes, conversation, BG);
		return (notes?.checkAt ?? 0) > now() + WEEK - 60_000 ? notes : undefined;
	});
	assert.equal(kept.items.length, 1, "an existing topic keeps its notebook");
	assert.equal((await notesTasks(t.agent.harness)).filter((each) => each.state.status !== "terminal").length, 1);

	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "/notes clear", { threadId: TOPIC }));
	await waitFor(() => port.textsIn(CHAT).includes("The notebook is empty now."));
	assert.deepEqual((await t.agent.harness.snapshot(Notes, conversation, BG))?.items, []);
});

test("notes import: old turns go to the notebook in batches with their own dates, and the file is deleted", async () => {
	const { dir, cleanup } = await tempDir();
	cleanups.push(cleanup);
	const batches: number[] = [];
	const faux = newFaux();
	const answer = (context: { messages: readonly { content: unknown }[] }) => {
		const input = JSON.parse(JSON.stringify(context.messages.at(-1)?.content)) as { text: string }[];
		const turns = (JSON.parse(input[0]?.text ?? "{}") as { new_turns: { user: string }[] }).new_turns;
		batches.push(turns.length);
		return fauxAssistantMessage(JSON.stringify({ add: [{ kind: "fact", text: `læst ${turns[0]?.user}` }], remove: [] }));
	};
	faux.setResponses([answer, answer, answer]);
	const port = new FakeTelegram();
	let t = await startTestAgent({ dir, faux, port });
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/notes", { threadId: TOPIC }));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.startsWith("The notebook is empty")));
	const conversation = (await t.agent.harness.snapshot(ChatMap, BG))?.chats[chatKey(CHAT, TOPIC)] as ConversationId;
	const dataDir = t.agent.config.dataDir;
	await t.close();
	const day = Date.UTC(2026, 10, 20, 12);
	const turns = Array.from({ length: 12 }, (_, i) => ({ q: `tur ${i}`, a: "x".repeat(5000), at: day + i * 86_400_000 }));
	await mkdir(join(dataDir, "notes-import"), { recursive: true });
	const file = join(dataDir, "notes-import", "topic.json");
	// An item from before: `replace` empties the notebook first.
	t = await startTestAgent({ dir, faux, port });
	await t.agent.harness.commit(async (tx) => {
		(await tx.doc(Notes, conversation)).items.push({ id: 99, kind: "fact", text: "gammel", date: "2026-11-01" });
	}, BG);
	await t.close();
	await writeFile(file, JSON.stringify({ conversation, turns, replace: true }));
	t = await startTestAgent({ dir, faux, port });
	cleanups.push(() => t.close());
	await waitFor(async () => !(await stat(file).catch(() => undefined)), { what: "the import file is gone", timeoutMs: 30_000 });
	const doc = await t.agent.harness.snapshot(Notes, conversation, BG);
	assert.deepEqual(batches, [9, 3], "turns of 4,000 + 5 characters: 9 fit in a batch of 40,000");
	assert.deepEqual(
		doc?.items.map((item) => [item.text, item.date]),
		[
			["læst tur 0", "2026-11-28"],
			["læst tur 9", "2026-12-01"],
		],
		"the item has the day of the batch's last turn",
	);
});
