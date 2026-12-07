import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { AssistantEntry, type Conversation, type ConversationId, type EntryId } from "@earendil-works/pi-durable";
import type { Message } from "@earendil-works/pi-ai";
import type { MessageReactionUpdated, ReactionType } from "grammy/types";
import { finalReplyText } from "../delivery/final-text.ts";
import { markdownToTelegraph, telegraphText } from "../format/telegraph.ts";
import { errorSummary } from "../runtime/log.ts";
import { telegramErrorSummary } from "../telegram/errors.ts";
import { Telegraph, TelegraphError } from "../telegram/telegraph.ts";
import { AnswerMessages, ChatInfo, ChatMap, chatKey, TopicNames } from "./docs.ts";
import { recordKey } from "./intake.ts";
import { type ChannelRuntime, type MessageScope, reply } from "./scope.ts";
import { type TurnData, TurnEntry } from "./turns.ts";

/**
 * Share an answer as a Telegraph page: `/share` shares the topic's last answer, or the answer it replies to, and the
 * ✍️ reaction on an answer shares that answer. The bot replies with the page's link, which works in a text message or
 * a mail. The page holds the answer's text; tables become cards, since Telegraph has none.
 */

/** The reaction that shares an answer. Telegram sends it without the variation selector. */
export const SHARE_REACTION = "✍";

/** The text of an answer entry; undefined when the entry is gone or holds no answer. */
async function answerText(conversation: Conversation, entry: number): Promise<string | undefined> {
	const id = entry as EntryId;
	const found = (await conversation.entries({ minEntryId: id, maxEntryId: id }, 1, undefined, BG)).items[0];
	if (found === undefined) return undefined;
	if (TurnEntry.is(found)) return (found.data as TurnData).a;
	if (AssistantEntry.is(found)) return finalReplyText(found.model?.[0] as Message | undefined);
	return undefined;
}

export type ShareResult = { url: string } | { problem: string };

/**
 * Publish the answer of `entry` as a page titled after the topic; the link or what went wrong. The bot's own HTML page
 * keeps the answer's tables; without it (not set up, or its server did not start) the page goes to Telegraph.
 */
export async function shareAnswer(
	rt: ChannelRuntime,
	conversation: Conversation,
	entry: number,
	where: { chatId: number; threadId?: number },
): Promise<ShareResult> {
	const text = await answerText(conversation, entry);
	if (text === undefined || text.trim() === "") return { problem: "That answer has no text to share." };
	const pages = rt.pages?.ready === true ? rt.pages : undefined;
	const content = markdownToTelegraph(text, { tables: pages === undefined ? "cards" : "table" });
	if (telegraphText(content).trim() === "") return { problem: "That answer has no text to share." };
	const topic = (await rt.harness.snapshot(TopicNames, BG))?.topics[chatKey(where.chatId, where.threadId)]?.name;
	const heading = /^ {0,3}#{1,6}\s+(.+?)\s*#*\s*$/m.exec(text)?.[1];
	const title = topic ?? heading ?? "Answer";
	try {
		const url =
			pages === undefined
				? await (rt.telegraph ?? defaultTelegraph()).publish(title, content)
				: await pages.publish(title, sharedLine(rt.now()), content);
		rt.log.info("answer_shared", { chat: where.chatId, entry });
		return { url };
	} catch (error) {
		rt.log.warn("share_failed", { chat: where.chatId, entry, error: errorSummary(error) });
		const reason = pages === undefined ? "Telegraph did not answer" : "it could not be saved";
		const why = error instanceof TelegraphError ? error.message : reason;
		return { problem: `⚠️ The page could not be made: ${why}.` };
	}
}

/** The page's date line, as `7/12-2026 09:30`. */
function sharedLine(now: Date): string {
	const two = (n: number) => String(n).padStart(2, "0");
	return `${now.getDate()}/${now.getMonth() + 1}-${now.getFullYear()} ${two(now.getHours())}:${two(now.getMinutes())}`;
}

let fallback: Telegraph | undefined;

/** One account for the process when the runtime brings no Telegraph client. */
function defaultTelegraph(): Telegraph {
	fallback ??= new Telegraph();
	return fallback;
}

/**
 * `/share`: the answer the command replies to, or the topic's last answer. A reply to a message that is no answer of
 * the bot's (a status line, an old answer beyond the ring) says so instead of sharing another answer.
 */
export async function runShare(scope: MessageScope): Promise<void> {
	if (!(await recordKey(scope.conversation, scope.key, BG, scope.updateId))) return;
	const doc = await scope.rt.harness.snapshot(AnswerMessages, scope.conversation.id, BG);
	const replied = repliedTo(scope);
	let entry: number | undefined;
	if (replied !== undefined) {
		entry = doc?.refs[String(replied)];
		if (entry === undefined) return reply(scope, "I can only share an answer of mine, and only one of the last ones in this topic.");
	} else {
		const last = doc?.order.at(-1);
		entry = last === undefined ? undefined : doc?.refs[String(last)];
		if (entry === undefined) return reply(scope, "There is no answer to share in this topic yet.");
	}
	const where = { chatId: scope.chatId, ...(scope.threadId === undefined ? {} : { threadId: scope.threadId }) };
	const result = await shareAnswer(scope.rt, scope.conversation, entry, where);
	await reply(scope, "url" in result ? `🔗 ${result.url}` : result.problem);
}

/** The message a command replies to, when it is a real reply: in a topic every message "replies" to the topic's start. */
function repliedTo(scope: MessageScope): number | undefined {
	const original = scope.message.reply_to_message;
	if (original === undefined || original.forum_topic_created !== undefined) return undefined;
	if (scope.threadId !== undefined && original.message_id === scope.threadId) return undefined;
	return original.message_id;
}

/** The share reaction was just added: it is in the new reactions and was not in the old ones. */
export function addsShareReaction(update: Pick<MessageReactionUpdated, "old_reaction" | "new_reaction">): boolean {
	const has = (list: readonly ReactionType[]) =>
		list.some((reaction) => reaction.type === "emoji" && reaction.emoji.replace(/️/g, "") === SHARE_REACTION);
	return has(update.new_reaction) && !has(update.old_reaction);
}

/**
 * The ✍️ reaction on an answer: share it and reply to it with the link. A reaction names the chat and the message but
 * not the topic, so the topic is the conversation of the chat whose recent answers hold the message. A reaction on
 * any other message is ignored. Never throws.
 */
export async function shareFromReaction(rt: ChannelRuntime, update: MessageReactionUpdated): Promise<void> {
	const chatId = update.chat.id;
	const messageId = update.message_id;
	const shares = addsShareReaction(update);
	// Reaction kinds only (emoji, custom_emoji, paid), never message text: shows that Telegram sends reactions.
	rt.log.info("reaction_received", {
		chat: chatId,
		message: messageId,
		kinds: update.new_reaction.map((reaction) => reaction.type).join(","),
		shares,
	});
	if (!shares) return;
	try {
		const found = await findAnswer(rt, chatId, messageId);
		if (found === undefined) {
			rt.log.info("share_reaction_ignored", { chat: chatId, message: messageId });
			return;
		}
		const info = await rt.harness.snapshot(ChatInfo, found.conversation.id, BG);
		const where = { chatId, ...(info?.threadId === undefined ? {} : { threadId: info.threadId }) };
		const result = await shareAnswer(rt, found.conversation, found.entry, where);
		await rt.port
			.sendMessage(chatId, "url" in result ? `🔗 ${result.url}` : result.problem, { ...where, replyTo: messageId, silent: true })
			.catch((error: unknown) => rt.log.warn("reply_failed", { chat: chatId, ...telegramErrorSummary(error) }));
	} catch (error) {
		rt.log.error("share_reaction_failed", { chat: chatId, message: messageId, error: errorSummary(error) });
	}
}

/** The conversation of `chatId` whose recent answers hold `messageId`, and the answer's entry. */
async function findAnswer(
	rt: ChannelRuntime,
	chatId: number,
	messageId: number,
): Promise<{ conversation: Conversation; entry: number } | undefined> {
	const chats = (await rt.harness.snapshot(ChatMap, BG))?.chats ?? {};
	for (const [key, id] of Object.entries(chats)) {
		if (key !== String(chatId) && !key.startsWith(`${chatId}:`)) continue;
		const entry = (await rt.harness.snapshot(AnswerMessages, id as ConversationId, BG))?.refs[String(messageId)];
		if (entry === undefined) continue;
		const conversation = await rt.harness.conversation(id as ConversationId, BG);
		if (conversation !== undefined) return { conversation, entry };
	}
	return undefined;
}
