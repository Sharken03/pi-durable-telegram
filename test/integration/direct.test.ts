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
	await say("/direct opus medium", (text) => text.startsWith('Unknown choice "opus medium"'));
	assert.deepEqual(await settings(), { model: "claude/sonnet" });
	await say("/direct off", (text) => text === "Direct: off. The bot's model answers in this topic again.");
	assert.equal(await settings(), undefined);
	assert.equal(faux.state.callCount, 0, "no command reached the model");
});
