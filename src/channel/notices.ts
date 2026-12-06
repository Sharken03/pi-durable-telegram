import type { TelegramPort } from "../telegram/port.ts";
import { chatKey } from "./docs.ts";

/** At most this many notices are kept per topic; older ones stay in the chat. */
const MAX_PER_TOPIC = 20;

/**
 * Passing notices of direct topics (account moves, steer) per bot connection and chat key: the message ids the topic's
 * next answer deletes with /tidy notes on. Kept in memory only, so a notice sent before a restart stays in the chat.
 */
const passing = new WeakMap<TelegramPort, Map<string, number[]>>();

/** Remember a passing notice the bot sent with `port` to the topic. */
export function keepNotice(port: TelegramPort, chatId: number, threadId: number | undefined, messageId: number): void {
	const topics = passing.get(port) ?? new Map<string, number[]>();
	passing.set(port, topics);
	const key = chatKey(chatId, threadId);
	topics.set(key, [...(topics.get(key) ?? []), messageId].slice(-MAX_PER_TOPIC));
}

/** The topic's passing notices, which are forgotten by this call. */
export function takeNotices(port: TelegramPort, chatId: number, threadId: number | undefined): number[] {
	const topics = passing.get(port);
	const key = chatKey(chatId, threadId);
	const ids = topics?.get(key) ?? [];
	topics?.delete(key);
	return ids;
}
