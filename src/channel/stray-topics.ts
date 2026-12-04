import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { type ConversationId, defineDoc, type JsonObject } from "@earendil-works/pi-durable";
import type { CallbackQuery, Message } from "grammy/types";
import { telegramErrorSummary } from "../telegram/errors.ts";
import type { InlineButton } from "../telegram/port.ts";
import { ChatMap, chatKey, TopicNames } from "./docs.ts";
import type { ChannelRuntime } from "./scope.ts";

/**
 * A topic that Telegram made for a message the user wrote in the chat's main view (its name is implicit). Its
 * messages wait until the user picks a topic: one of the recent topics, where the bot forwards them and handles them
 * with that topic's history, or this new topic.
 */
export type StrayTopic = {
	chatId: number;
	threadId: number;
	/** The waiting messages, in the order they came, with their update ids. */
	messages: { updateId: number; message: JsonObject }[];
	/** The bot's message with the buttons. */
	promptId?: number;
};

export const StrayTopics = defineDoc<{ topics: Record<string, StrayTopic> }>({
	kind: "tg.stray-topics",
	version: 1,
	checkpointWhen: () => false,
	scope: "session",
	initial: () => ({ topics: {} }),
});

/**
 * Callback data of a choice: `mv:<new topic>:<target topic>`; target 0 keeps the messages in the new topic, and
 * `more` shows all of the chat's other topics in the same prompt.
 */
export const STRAY_DATA = "mv:";
const MORE = "more";
const CHOICES = 3;
/** Topic buttons in each row once the prompt shows all topics. */
const ALL_PER_ROW = 2;
const LABEL_CHARS = 40;
const PROMPT = "New topic. Does this message belong in one of these topics? It waits for your choice.";
const STAY_LABEL = "New topic";
const MORE_LABEL = "More topics…";

/** Handles one message in its chat or topic, as if it came now: `route` in handlers.ts. */
export type RouteMessage = (rt: ChannelRuntime, message: Message, updateId: number) => Promise<void>;
type Target = { threadId: number; name: string };

export function isStrayData(data: string | undefined): boolean {
	return data?.startsWith(STRAY_DATA) === true;
}

/**
 * Keep the message if it is in a stray topic: one the bot has no conversation for yet, whose name is implicit, while
 * the chat has other topics to offer. The first message gets the buttons; later ones wait with it. True when kept.
 */
export async function parkInNewTopic(rt: ChannelRuntime, message: Message, updateId: number): Promise<boolean> {
	const threadId = message.message_thread_id;
	if (message.chat.type !== "private" || threadId === undefined || threadId <= 0) return false;
	if (rt.port.forwardMessage === undefined) return false;
	const chatId = message.chat.id;
	const key = chatKey(chatId, threadId);
	const stored = JSON.parse(JSON.stringify(message)) as JsonObject;
	const waiting = await rt.harness.commit(async (tx) => {
		const topic = (await tx.doc(StrayTopics)).topics[key];
		if (topic === undefined) return false;
		if (!topic.messages.some((each) => each.message.message_id === message.message_id))
			topic.messages.push({ updateId, message: stored });
		return true;
	}, BG);
	if (waiting) return true;
	if ((await rt.harness.snapshot(ChatMap, BG))?.chats[key] !== undefined) return false;
	if ((await rt.harness.snapshot(TopicNames, BG))?.topics[key]?.implicit !== true) return false;
	const targets = await recentTopics(rt, chatId, threadId);
	if (targets.length === 0) return false;
	await rt.harness.commit(async (tx) => {
		const topics = (await tx.doc(StrayTopics)).topics;
		topics[key] ??= { chatId, threadId, messages: [] };
		topics[key].messages.push({ updateId, message: stored });
	}, BG);
	try {
		const promptId = await rt.port.sendMessage(chatId, PROMPT, {
			threadId,
			replyTo: message.message_id,
			buttons: promptButtons(threadId, targets, false),
		});
		await rt.harness.commit(async (tx) => {
			const topic = (await tx.doc(StrayTopics)).topics[key];
			if (topic !== undefined) topic.promptId = promptId;
		}, BG);
	} catch (error) {
		rt.log.warn("stray_prompt_failed", { chat: chatId, thread: threadId, ...telegramErrorSummary(error) });
	}
	rt.log.info("stray_topic_parked", { chat: chatId, thread: threadId, targets: targets.length });
	return true;
}

/**
 * The user's choice: forward the waiting messages to the chosen topic, handle them there and delete the new topic;
 * or handle them in the new topic; or show all topics to choose from. A second tap finds nothing left and does
 * nothing. When a forward fails, the messages stay in the new topic.
 */
export async function strayTap(rt: ChannelRuntime, query: CallbackQuery, route: RouteMessage): Promise<void> {
	await rt.port.answerCallbackQuery(query.id).catch((error: unknown) => {
		rt.log.debug("callback_answer_failed", telegramErrorSummary(error));
	});
	const prompt = query.message;
	const [thread, choice] = (query.data ?? "").slice(STRAY_DATA.length).split(":");
	const threadId = Number(thread);
	const target = Number(choice);
	if (prompt === undefined || !(threadId > 0)) return;
	const chatId = prompt.chat.id;
	const key = chatKey(chatId, threadId);
	if (choice === MORE) {
		if ((await rt.harness.snapshot(StrayTopics, BG))?.topics[key] === undefined) return;
		const buttons = promptButtons(threadId, await recentTopics(rt, chatId, threadId), true);
		await rt.port
			.editMessageText(chatId, prompt.message_id, PROMPT, { buttons })
			.catch((error: unknown) => rt.log.debug("stray_prompt_edit_failed", telegramErrorSummary(error)));
		return;
	}
	if (!(target >= 0)) return;
	const topic = await rt.harness.commit(async (tx) => {
		const topics = (await tx.doc(StrayTopics)).topics;
		const found = topics[key];
		if (found === undefined) return undefined;
		delete topics[key];
		return JSON.parse(JSON.stringify(found)) as StrayTopic;
	}, BG);
	if (topic === undefined) return;
	const messages = topic.messages.map((each) => ({ updateId: each.updateId, message: each.message as unknown as Message }));
	if (target > 0 && (await moveTo(rt, chatId, threadId, target, messages, route))) {
		await removeTopic(rt, chatId, threadId, target, prompt.message_id);
		return;
	}
	await rt.port.deleteMessage?.(chatId, prompt.message_id).catch((error: unknown) => {
		rt.log.debug("stray_prompt_delete_failed", telegramErrorSummary(error));
	});
	rt.log.info("stray_topic_kept", { chat: chatId, thread: threadId, messages: messages.length });
	for (const { updateId, message } of messages) await route(rt, message, updateId);
}

/** Forward each message to the target topic and handle the copy there. False when the first forward fails. */
async function moveTo(
	rt: ChannelRuntime,
	chatId: number,
	threadId: number,
	target: number,
	messages: readonly { updateId: number; message: Message }[],
	route: RouteMessage,
): Promise<boolean> {
	const forward = rt.port.forwardMessage?.bind(rt.port);
	if (forward === undefined || (await rt.harness.snapshot(ChatMap, BG))?.chats[chatKey(chatId, target)] === undefined)
		return false;
	let moved = 0;
	for (const { updateId, message } of messages) {
		let copyId: number;
		try {
			copyId = await forward(chatId, chatId, message.message_id, target);
		} catch (error) {
			rt.log.warn("stray_forward_failed", { chat: chatId, thread: threadId, target, ...telegramErrorSummary(error) });
			if (moved === 0) return false;
			continue;
		}
		// The forward is the message in the target topic now; it answers to nothing there.
		const { reply_to_message: _reply, ...rest } = message;
		await route(rt, { ...rest, message_id: copyId, message_thread_id: target, is_topic_message: true }, updateId);
		moved += 1;
	}
	rt.log.info("stray_topic_moved", { chat: chatId, thread: threadId, target, messages: moved });
	return true;
}

/** Delete the new topic and forget its name; if Telegram refuses, the prompt says where the messages went. */
async function removeTopic(
	rt: ChannelRuntime,
	chatId: number,
	threadId: number,
	target: number,
	promptId: number,
): Promise<void> {
	try {
		if (rt.port.deleteTopic === undefined) throw new Error("this transport cannot delete topics");
		await rt.port.deleteTopic(chatId, threadId);
		await rt.harness.commit(async (tx) => {
			delete (await tx.doc(TopicNames)).topics[chatKey(chatId, threadId)];
		}, BG);
	} catch (error) {
		rt.log.warn("stray_topic_delete_failed", { chat: chatId, thread: threadId, ...telegramErrorSummary(error) });
		const name = (await rt.harness.snapshot(TopicNames, BG))?.topics[chatKey(chatId, target)]?.name;
		await rt.port
			.editMessageText(chatId, promptId, `Moved to ${name ?? `topic ${target}`}.`, {})
			.catch((edit: unknown) => rt.log.debug("stray_prompt_edit_failed", telegramErrorSummary(edit)));
	}
}

/**
 * The prompt's buttons: the CHOICES most recently used topics, one in each row, and "More topics…" when there are
 * more; or, with `all`, every topic, ALL_PER_ROW in each row. "New topic" is last.
 */
function promptButtons(threadId: number, targets: readonly Target[], all: boolean): InlineButton[][] {
	const button = (target: Target) => ({ text: label(target.name), data: `${STRAY_DATA}${threadId}:${target.threadId}` });
	const rows: InlineButton[][] = [];
	if (all) {
		for (let at = 0; at < targets.length; at += ALL_PER_ROW)
			rows.push(targets.slice(at, at + ALL_PER_ROW).map(button));
	} else {
		rows.push(...targets.slice(0, CHOICES).map((target) => [button(target)]));
		if (targets.length > CHOICES) rows.push([{ text: MORE_LABEL, data: `${STRAY_DATA}${threadId}:${MORE}` }]);
	}
	rows.push([{ text: STAY_LABEL, data: `${STRAY_DATA}${threadId}:0` }]);
	return rows;
}

/** The chat's other topics that have a conversation, the most recently used first. */
async function recentTopics(rt: ChannelRuntime, chatId: number, except: number): Promise<Target[]> {
	const map = (await rt.harness.snapshot(ChatMap, BG))?.chats ?? {};
	const names = (await rt.harness.snapshot(TopicNames, BG))?.topics ?? {};
	const prefix = `${chatId}:`;
	const found: (Target & { last: number })[] = [];
	for (const [key, id] of Object.entries(map)) {
		if (!key.startsWith(prefix)) continue;
		const threadId = Number(key.slice(prefix.length));
		if (!(threadId > 0) || threadId === except) continue;
		const conversation = await rt.harness.conversation(id as ConversationId, BG);
		const last = (await conversation?.entries({ order: "descending" }, 1, undefined, BG))?.items[0];
		if (last === undefined) continue;
		found.push({ threadId, name: names[key]?.name ?? `Topic ${threadId}`, last: Number(last.id) });
	}
	return found.sort((a, b) => b.last - a.last).map(({ threadId, name }) => ({ threadId, name }));
}

function label(name: string): string {
	const chars = Array.from(name);
	return chars.length <= LABEL_CHARS ? name : `${chars.slice(0, LABEL_CHARS - 1).join("")}…`;
}
