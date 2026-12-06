import { chatKey } from "./docs.ts";

/** At most this many notices are kept per topic; older ones stay in the chat. */
const MAX_PER_TOPIC = 20;

/**
 * Passing notices of direct topics (account moves, steer) by chat key: the message ids the topic's next answer deletes
 * with /tidy notes on. Kept in memory only, so a notice sent before a restart stays in the chat.
 */
const passing = new Map<string, number[]>();

/** Remember a passing notice of the topic. */
export function keepNotice(chatId: number, threadId: number | undefined, messageId: number): void {
	const key = chatKey(chatId, threadId);
	const ids = [...(passing.get(key) ?? []), messageId].slice(-MAX_PER_TOPIC);
	passing.set(key, ids);
}

/** The topic's passing notices, which are forgotten by this call. */
export function takeNotices(chatId: number, threadId: number | undefined): number[] {
	const key = chatKey(chatId, threadId);
	const ids = passing.get(key) ?? [];
	passing.delete(key);
	return ids;
}
