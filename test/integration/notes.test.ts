import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { type ConversationId, defineTask, type Harness } from "@earendil-works/pi-durable";
import { ChatMap, chatKey } from "../../src/channel/docs.ts";
import { NOTES_TASK, Notes } from "../../src/channel/notes.ts";
import { CHAT, newFaux, startTestAgent, tempDir } from "../helpers/agent.ts";
import { waitFor } from "../helpers/env.ts";
import { FakeTelegram } from "../helpers/fake-telegram.ts";
import { textUpdate } from "../helpers/updates.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const TOPIC = 7;

async function notesTasks(harness: Harness) {
	return (await harness.commit((tx) => tx.scanTasks({ kind: NOTES_TASK }, 100), BG)).items;
}

/** A stored task of the old notes task's kind; the bot has no definition for it, so it never runs. */
const OldNotesTask = defineTask<Record<string, never>, { phase: "wait" }, null>({
	name: NOTES_TASK,
	version: 1,
	initial: () => ({ phase: "wait" }),
	phases: { wait: async () => assert.fail("the bot has no definition for the old notes task") },
	abort: (_task, runtime, context) =>
		runtime.commit(async () => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

test("notes: a stored task of the old notebook ends at start; /notes shows the notebook and clear empties it", async () => {
	const { dir, cleanup } = await tempDir();
	cleanups.push(cleanup);
	const port = new FakeTelegram();
	let t = await startTestAgent({ dir, faux: newFaux(), port });
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/notes", { threadId: TOPIC }));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.startsWith("The notebook is empty")));
	const conversation = (await t.agent.harness.snapshot(ChatMap, BG))?.chats[chatKey(CHAT, TOPIC)] as ConversationId;
	assert.ok(conversation !== undefined);
	await t.agent.harness.commit(async (tx) => {
		const notes = await tx.doc(Notes, conversation);
		notes.items = [{ id: 1, kind: "fact", text: "Pi 3B+ har 1 GB RAM", date: "2026-11-30" }];
		notes.nextId = 2;
		notes.taskId = Number(await tx.createTask(OldNotesTask, {}, { ownership: { kind: "conversation" }, background: true, conversationId: conversation }));
	}, BG);
	assert.equal((await notesTasks(t.agent.harness)).filter((each) => each.state.status !== "terminal").length, 1);

	await t.close();
	t = await startTestAgent({ dir, faux: newFaux(), port });
	cleanups.push(() => t.close());
	await waitFor(async () => (await notesTasks(t.agent.harness)).every((each) => each.state.status === "terminal"), {
		what: "the old notes task ends",
	});

	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "/notes", { threadId: TOPIC }));
	const shown = await waitFor(() => port.textsIn(CHAT).find((text) => text.startsWith("Notebook: 1 items")));
	assert.match(shown, /\nFacts:\n- Pi 3B\+ har 1 GB RAM \(2026-11-30\)/);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 3, "/notes clear", { threadId: TOPIC }));
	await waitFor(() => port.textsIn(CHAT).includes("The notebook is empty now."));
	assert.deepEqual((await t.agent.harness.snapshot(Notes, conversation, BG))?.items, []);
});
