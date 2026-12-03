import assert from "node:assert/strict";
import { test } from "node:test";
import type { LogFields, Logger } from "../../src/runtime/log.ts";
import { TelegramApiError } from "../../src/telegram/errors.ts";
import type { TelegramPort } from "../../src/telegram/port.ts";
import { draftAge, sendLag, tracePort } from "../../src/telegram/trace.ts";

type Line = { level: string; event: string; fields?: LogFields };

function recorder(): { log: Logger; lines: Line[] } {
	const lines: Line[] = [];
	const at = (level: string) => (event: string, fields?: LogFields) => lines.push({ level, event, fields });
	return { lines, log: { debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") } };
}

function fakePort(failTyping = false): TelegramPort {
	return {
		sendChatAction: async () => {
			if (failTyping) throw new TelegramApiError("sendChatAction", 400, "Bad Request: message thread not found");
		},
		sendDraft: async () => undefined,
		sendMessage: async () => 7,
		answerCallbackQuery: async () => undefined,
	} as unknown as TelegramPort;
}

test("trace logs the first typing of a burst and every refused one", async () => {
	let clock = 1_000;
	const { log, lines } = recorder();
	const port = tracePort(fakePort(), log, () => clock);
	await port.sendChatAction(1, "typing", undefined, 5);
	clock += 4_500;
	await port.sendChatAction(1, "typing", undefined, 5);
	clock += 20_000;
	await port.sendChatAction(1, "typing", undefined, 5);
	assert.deepEqual(
		lines.map((l) => l.event),
		["chat_action_sent", "chat_action_sent"],
	);
	const failing = tracePort(fakePort(true), log, () => clock);
	await assert.rejects(failing.sendChatAction(1, "typing", undefined, 5));
	assert.equal(lines.at(-1)?.event, "chat_action_failed");
	assert.equal(lines.at(-1)?.fields?.thread, 5);
});

test("trace logs a gap within a burst that the Telegram app shows as no typing", async () => {
	let clock = 1_000;
	const { log, lines } = recorder();
	const port = tracePort(fakePort(), log, () => clock);
	await port.sendChatAction(1, "typing", undefined, 5);
	clock += 4_000;
	await port.sendChatAction(1, "typing", undefined, 5);
	clock += 7_500;
	await port.sendChatAction(1, "typing", undefined, 5);
	assert.deepEqual(
		lines.map((l) => [l.event, l.fields?.gap_ms]),
		[
			["chat_action_sent", undefined],
			["chat_action_gap", 7_500],
		],
	);
});

test("trace logs a sent message and the first typing after it, since Telegram clears typing on a message", async () => {
	let clock = 1_000;
	const { log, lines } = recorder();
	const port = tracePort(fakePort(), log, () => clock);
	await port.sendChatAction(1, "typing", undefined, 5);
	clock += 800;
	await port.sendMessage(1, "progress", { threadId: 5, silent: true });
	clock += 3_700;
	await port.sendChatAction(1, "typing", undefined, 5);
	clock += 4_500;
	await port.sendChatAction(1, "typing", undefined, 5);
	assert.deepEqual(
		lines.map((l) => [l.event, l.fields?.last_typing_ago_ms ?? l.fields?.after_ms]),
		[
			["chat_action_sent", undefined],
			["message_sent", 800],
			["chat_action_after_message", 3_700],
		],
	);
});

test("trace logs a draft's start and the message that follows it, and keeps its age for a stop tap", async () => {
	let clock = 10_000;
	const { log, lines } = recorder();
	const port = tracePort(fakePort(), log, () => clock);
	await port.sendDraft(1, 9001, "a", undefined, 5);
	clock += 1_000;
	await port.sendDraft(1, 9001, "ab", undefined, 5);
	clock += 2_000;
	await port.sendMessage(1, "other topic", { threadId: 6 });
	assert.equal(lines.filter((l) => l.event === "draft_followed").length, 0);
	await port.sendMessage(1, "answer", { threadId: 5 });
	const followed = lines.find((l) => l.event === "draft_followed");
	assert.deepEqual(followed?.fields, {
		chat: 1,
		thread: 5,
		draft: 9001,
		updates: 2,
		open_ms: 3_000,
		last_draft_ago_ms: 2_000,
	});
	assert.deepEqual(draftAge(9001, clock + 5_000), { last_draft_ago_ms: 7_000, followed_ago_ms: 5_000 });
	assert.deepEqual(draftAge(4242), {});
	assert.equal(await port.answerCallbackQuery("q"), undefined);
});

test("sendLag counts from Telegram's send second", () => {
	assert.deepEqual(sendLag({ date: 100 }, 100_400), { sent_ago_ms: 400 });
});
