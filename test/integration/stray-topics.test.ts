import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { type FauxResponseFactory, fauxAssistantMessage, type Message } from "@earendil-works/pi-ai";
import { ChatMap, chatKey, TopicNames } from "../../src/channel/docs.ts";
import { StrayTopics } from "../../src/channel/stray-topics.ts";
import { CHAT, newFaux, startTestAgent, type TestAgent, tempDir } from "../helpers/agent.ts";
import { waitFor } from "../helpers/env.ts";
import { FakeTelegram, type FakeMessage } from "../helpers/fake-telegram.ts";
import { lastUserText, textOf } from "../helpers/faux-steps.ts";
import { callbackUpdate, mediaUpdate, textUpdate, topicUpdate } from "../helpers/updates.ts";

const HEAT = 41;
const SHOP = 42;
const STRAY = 50;
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Each request is answered `Svar: <the user's last message>`; the messages the model saw are kept. */
async function setup() {
	const { dir, cleanup } = await tempDir();
	const seen: (readonly Message[])[] = [];
	const answer: FauxResponseFactory = (context) => {
		seen.push(context.messages);
		const asked = lastUserText(context.messages).split("\n").at(-1) ?? "";
		return fauxAssistantMessage(`Svar: ${asked}`);
	};
	const faux = newFaux();
	faux.setResponses(Array.from({ length: 20 }, () => answer));
	const port = new FakeTelegram();
	const t = await startTestAgent({ dir, faux, port });
	cleanups.push(cleanup, () => t.close());
	return { t, port, faux, seen };
}

async function created(t: TestAgent, threadId: number, name: string, implicit: boolean) {
	await t.agent.channel.handleUpdate(
		topicUpdate(
			mediaUpdate(CHAT, threadId, {
				forum_topic_created: { name, icon_color: 7322096, ...(implicit ? { is_name_implicit: true } : {}) },
			}),
			threadId,
		),
	);
}

async function ask(t: TestAgent, port: FakeTelegram, threadId: number, messageId: number, text: string) {
	await t.agent.channel.handleUpdate(textUpdate(CHAT, messageId, text, { threadId }));
	return waitFor(() => port.created(CHAT).find((m) => m.text.startsWith(`Svar: ${text}`)), { what: `answer to ${text}` });
}

const prompts = (port: FakeTelegram) => port.created(CHAT).filter((m) => m.text.startsWith("New topic."));
const labels = (prompt: FakeMessage | undefined) => (prompt?.buttons ?? []).map((row) => row[0]?.text);
const mapped = async (t: TestAgent, threadId: number) =>
	(await t.agent.harness.snapshot(ChatMap, BG))?.chats[chatKey(CHAT, threadId)];

test("stray topic: a message in a new topic from the main view waits; a choice moves it to that topic's history", async () => {
	const { t, port, faux, seen } = await setup();
	await created(t, HEAT, "Varmehub", false);
	await ask(t, port, HEAT, 2, "første");
	await created(t, SHOP, "Indkøb", false);
	await ask(t, port, SHOP, 4, "anden");
	const calls = faux.state.callCount;

	await created(t, STRAY, "Rumføleren var i...", true);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 6, "Rumføleren var i en skuffe", { threadId: STRAY }));
	const prompt = await waitFor(() => prompts(port)[0], { what: "the prompt" });
	assert.equal(prompt.threadId, STRAY);
	assert.equal(prompt.replyTo, 6);
	assert.deepEqual(labels(prompt), ["Indkøb", "Varmehub", "New topic"], "the most recently used topic first");
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 7, "og nu?", { threadId: STRAY }));
	assert.equal(prompts(port).length, 1, "a later message waits with the first, without a second prompt");
	assert.equal(faux.state.callCount, calls, "nothing reached the model");
	assert.equal(await mapped(t, STRAY), undefined, "the new topic has no conversation");

	await t.agent.channel.handleUpdate(callbackUpdate(CHAT, prompt.id, `mv:${STRAY}:${HEAT}`, { threadId: STRAY }));
	const moved = await waitFor(() => port.created(CHAT).find((m) => m.text === "Svar: og nu?"), { what: "the answers" });
	assert.equal(moved.threadId, HEAT);
	const forwards = port.calls.filter((call) => call.method === "forwardMessage");
	assert.deepEqual(
		forwards.map((call) => [call.messageId, call.threadId]),
		[
			[6, HEAT],
			[7, HEAT],
		],
	);
	const context = seen.find((messages) => lastUserText(messages).includes("Rumføleren"));
	assert.ok(
		context?.some((message) => message.role === "user" && textOf(message as never).includes("første")),
		"the message is handled with the chosen topic's history",
	);
	assert.deepEqual(port.deletedTopics, [{ chatId: CHAT, threadId: STRAY }]);
	assert.equal(await mapped(t, STRAY), undefined);
	assert.equal((await t.agent.harness.snapshot(TopicNames, BG))?.topics[chatKey(CHAT, STRAY)], undefined);
	assert.deepEqual((await t.agent.harness.snapshot(StrayTopics, BG))?.topics, {});

	// A second tap on the gone prompt finds nothing left.
	const before = port.calls.length;
	await t.agent.channel.handleUpdate(callbackUpdate(CHAT, prompt.id, `mv:${STRAY}:${SHOP}`, { threadId: STRAY }));
	assert.deepEqual(
		port.calls.slice(before).map((call) => call.method),
		["answerCallbackQuery"],
	);
});

test("stray topic: New topic handles the messages where they are; a named new topic never waits", async () => {
	const { t, port } = await setup();
	await created(t, HEAT, "Varmehub", false);
	await ask(t, port, HEAT, 2, "første");

	await created(t, STRAY, "Noget nyt...", true);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 4, "Noget nyt", { threadId: STRAY }));
	const prompt = await waitFor(() => prompts(port)[0], { what: "the prompt" });
	assert.deepEqual(labels(prompt), ["Varmehub", "New topic"]);
	await t.agent.channel.handleUpdate(callbackUpdate(CHAT, prompt.id, `mv:${STRAY}:0`, { threadId: STRAY }));
	const answer = await waitFor(() => port.created(CHAT).find((m) => m.text === "Svar: Noget nyt"), { what: "answer" });
	assert.equal(answer.threadId, STRAY);
	assert.equal(port.messages.has(prompt.id), false, "the prompt is deleted");
	assert.ok((await mapped(t, STRAY)) !== undefined);
	assert.deepEqual(port.deletedTopics, []);

	await created(t, 60, "Julegaver", false);
	const named = await ask(t, port, 60, 6, "gaveliste");
	assert.equal(named.threadId, 60);
	const sent = port.calls.filter((call) => call.method === "sendMessage" && call.text?.startsWith("New topic."));
	assert.equal(sent.length, 1, "only the stray topic got a prompt");
});

test("stray topic: More topics shows every topic in the same prompt, and an older one can be chosen", async () => {
	const { t, port } = await setup();
	const names = ["Varmehub", "Indkøb", "Julegaver", "Bil", "Spotify"];
	for (const [index, name] of names.entries()) {
		await created(t, HEAT + index, name, false);
		await ask(t, port, HEAT + index, 2 + index, `spørgsmål ${index}`);
	}

	await created(t, STRAY, "Hvad med radiatoren...", true);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 20, "Hvad med radiatoren", { threadId: STRAY }));
	const prompt = await waitFor(() => prompts(port)[0], { what: "the prompt" });
	assert.deepEqual(labels(prompt), ["Spotify", "Bil", "Julegaver", "More topics…", "New topic"]);

	await t.agent.channel.handleUpdate(callbackUpdate(CHAT, prompt.id, `mv:${STRAY}:more`, { threadId: STRAY }));
	const rows = (port.messages.get(prompt.id)?.buttons ?? []).map((row) => row.map((button) => button.text));
	assert.deepEqual(rows, [["Spotify", "Bil"], ["Julegaver", "Indkøb"], ["Varmehub"], ["New topic"]], "all topics, two in a row");
	assert.equal(prompts(port).length, 1, "the same prompt, not a new one");

	const varmehub = port.messages.get(prompt.id)?.buttons?.[2]?.[0]?.data ?? "";
	assert.equal(varmehub, `mv:${STRAY}:${HEAT}`);
	await t.agent.channel.handleUpdate(callbackUpdate(CHAT, prompt.id, varmehub, { threadId: STRAY }));
	const moved = await waitFor(() => port.created(CHAT).find((m) => m.text === "Svar: Hvad med radiatoren"), { what: "answer" });
	assert.equal(moved.threadId, HEAT);
	assert.deepEqual(port.deletedTopics, [{ chatId: CHAT, threadId: STRAY }]);
});
