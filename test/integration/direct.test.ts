import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { ChatMap, ChatSettings, chatKey } from "../../src/channel/docs.ts";
import { CHAT, newFaux, startTestAgent, tempDir } from "../helpers/agent.ts";
import { waitFor } from "../helpers/env.ts";
import { FakeTelegram } from "../helpers/fake-telegram.ts";
import { textUpdate } from "../helpers/updates.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

test("/direct: off by default; opus or sonnet with an effort; a bad choice is refused; /status shows it; off again", async () => {
	const { dir, cleanup } = await tempDir();
	const port = new FakeTelegram();
	const faux = newFaux();
	const t = await startTestAgent({ dir, faux, port });
	cleanups.push(cleanup, () => t.close());
	let update = 1;
	const say = async (text: string, expect: (reply: string) => boolean) => {
		await t.agent.channel.handleUpdate(textUpdate(CHAT, update++, text));
		return waitFor(() => port.textsIn(CHAT).find(expect), { what: text });
	};
	const settings = async () => {
		const id = (await t.agent.harness.snapshot(ChatMap, BG))?.chats[chatKey(CHAT)];
		assert.ok(id !== undefined);
		return (await t.agent.harness.snapshot(ChatSettings, id as never, BG))?.direct;
	};

	await say("/direct", (text) => text.startsWith("Direct: off (the bot's model answers). Use /direct opus"));
	await say("/direct opus high", (text) => text === "Direct: claude/opus, effort high. Messages in this topic go to Claude Code on the phone.");
	assert.deepEqual(await settings(), { model: "claude/opus", effort: "high" });
	await say("/status", (text) => text.includes("\nDirect: claude/opus, effort high\n"));
	await say("/direct sonnet", (text) => text.startsWith("Direct: claude/sonnet, effort phone default."));
	await say("/direct gpt", (text) => text.startsWith('Unknown choice "gpt"'));
	await say("/direct opus ultra", (text) => text.startsWith('Unknown choice "opus ultra"'));
	assert.deepEqual(await settings(), { model: "claude/sonnet" });
	await say("/direct sonnet medium", (text) => text.startsWith("Direct: claude/sonnet, effort medium."));
	await say("/direct sonnet", (text) => text === "Direct: claude/sonnet, effort phone default. Messages in this topic go to Claude Code on the phone.");
	assert.deepEqual(await settings(), { model: "claude/sonnet" });
	await say("/direct keep on", (text) => text.startsWith("Keep: on. The Claude Code session keeps its context"));
	assert.deepEqual(await settings(), { model: "claude/sonnet", keep: true });
	await say("/status", (text) => text.includes("keep on: the session keeps its context"));
	await say("/direct opus high", (text) => text.includes("keep on"));
	const kept = { model: "claude/opus", effort: "high", keep: true };
	assert.deepEqual(await settings(), kept, "keep on stays with a new model");
	await say("/direct keep maybe", (text) => text === "Use /direct keep on or /direct keep off.");
	await say("/direct keep off", (text) => text.startsWith("Keep: off. After a pause of over 1 hour"));
	assert.deepEqual(await settings(), { model: "claude/opus", effort: "high" });
	await say("/direct off", (text) => text === "Direct: off. The bot's model answers in this topic again.");
	assert.equal(await settings(), undefined);
	await say("/direct keep off", (text) => text === "Direct mode is off in this topic.");
	assert.equal(faux.state.callCount, 0, "no command reached the model");
});

test("/direct back: goes on in the session the idle reset or /new left, and back again", async () => {
	const { dir, cleanup } = await tempDir();
	const port = new FakeTelegram();
	const faux = newFaux();
	const t = await startTestAgent({ dir, faux, port });
	cleanups.push(cleanup, () => t.close());
	let update = 1;
	const say = async (text: string, expect: (reply: string) => boolean) => {
		await t.agent.channel.handleUpdate(textUpdate(CHAT, update++, text));
		return waitFor(() => port.textsIn(CHAT).find(expect), { what: text });
	};
	const id = async () => {
		const found = (await t.agent.harness.snapshot(ChatMap, BG))?.chats[chatKey(CHAT)];
		assert.ok(found !== undefined);
		return found as never;
	};
	const settings = async () => (await t.agent.harness.snapshot(ChatSettings, await id(), BG))?.direct;

	await say("/direct back", (text) => text === "Direct mode is off in this topic.");
	await say("/direct opus high", (text) => text.startsWith("Direct: claude/opus, effort high."));
	await say("/direct back", (text) => text === "There is no earlier Claude Code session to go back to.");
	const conversation = await t.agent.harness.conversation(await id(), BG);
	assert.ok(conversation !== undefined);
	await conversation.commit(async (tx) => {
		const doc = await tx.doc(ChatSettings, conversation.id);
		assert.ok(doc.direct !== undefined);
		doc.direct.session = "new-session";
		doc.direct.account = "claude";
		doc.direct.lastTurnAt = 1;
		doc.direct.context = 5000;
		doc.direct.previous = { session: "old-session-1234", account: "claude2" };
	}, BG);
	await say("/direct back", (text) => text.startsWith("The next message goes on in the earlier Claude Code session (old-sess)."));
	assert.deepEqual(await settings(), {
		model: "claude/opus",
		effort: "high",
		session: "old-session-1234",
		account: "claude2",
		previous: { session: "new-session", account: "claude" },
	});
	assert.equal(faux.state.callCount, 0, "no command reached the model");
});
