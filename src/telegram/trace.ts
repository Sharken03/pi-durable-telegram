import type { Logger } from "../runtime/log.ts";
import { telegramErrorSummary } from "./errors.ts";
import type { TelegramPort } from "./port.ts";

/** A "typing" after this much quiet in a chat starts a new burst and is logged; repeats within it are not. */
const TYPING_BURST_GAP_MS = 10_000;
/** The Telegram app hides "typing" this long after the last one; a longer gap within a burst shows as a hole. */
const TYPING_SHOWN_MS = 5_900;
/** Ended drafts are kept this long, so a late tap on a draft's stop button can say how old the draft was. */
const DRAFT_KEEP_MS = 10 * 60_000;

type DraftTrace = {
	readonly chatId: number;
	readonly threadId: number | undefined;
	readonly firstAt: number;
	lastAt: number;
	count: number;
	/** Time of the first message the bot sent to the same chat and topic after this draft. */
	followedAt?: number;
};

const drafts = new Map<number, DraftTrace>();

/** Age of draft `draftId` for a stop tap: since its last update and since the message that followed it. */
export function draftAge(draftId: number, now = Date.now()): Record<string, number> {
	const draft = drafts.get(draftId);
	if (draft === undefined) return {};
	return {
		last_draft_ago_ms: now - draft.lastAt,
		...(draft.followedAt === undefined ? {} : { followed_ago_ms: now - draft.followedAt }),
	};
}

/**
 * Wrap `port` so the log shows when "typing" and drafts reach Telegram: the first "typing" of a burst, a gap within a
 * burst long enough for the app to hide "typing", each message the
 * bot sends with the time since the last "typing", the first "typing" after that message (Telegram clears "typing" when
 * a message arrives), the first update of each draft, the message that follows a draft, and every refused call. Other
 * methods pass through unchanged.
 */
export function tracePort(port: TelegramPort, log: Logger, now: () => number = Date.now): TelegramPort {
	const typingAt = new Map<string, number>();
	/** Messages sent per chat and topic since which no "typing" went out yet. */
	const messageAt = new Map<string, number>();
	const overrides: Partial<TelegramPort> = {
		async sendChatAction(chatId, action, signal, threadId) {
			const key = `${chatId}:${threadId ?? 0}`;
			const start = now();
			try {
				await port.sendChatAction(chatId, action, signal, threadId);
			} catch (error) {
				log.warn("chat_action_failed", { chat: chatId, thread: threadId, action, ...telegramErrorSummary(error) });
				throw error;
			}
			const last = typingAt.get(key);
			typingAt.set(key, start);
			const sentAt = messageAt.get(key);
			messageAt.delete(key);
			if (last === undefined || start - last > TYPING_BURST_GAP_MS)
				log.info("chat_action_sent", { chat: chatId, thread: threadId, action, took_ms: now() - start });
			else if (start - last > TYPING_SHOWN_MS)
				log.info("chat_action_gap", { chat: chatId, thread: threadId, action, gap_ms: start - last });
			else if (sentAt !== undefined)
				log.info("chat_action_after_message", { chat: chatId, thread: threadId, action, after_ms: start - sentAt });
		},
		async sendDraft(chatId, draftId, markdown, signal, threadId) {
			try {
				await port.sendDraft(chatId, draftId, markdown, signal, threadId);
			} catch (error) {
				log.warn("draft_failed", { chat: chatId, thread: threadId, draft: draftId, ...telegramErrorSummary(error) });
				throw error;
			}
			const at = now();
			const known = drafts.get(draftId);
			if (known !== undefined && known.followedAt === undefined) {
				known.lastAt = at;
				known.count++;
				return;
			}
			prune(at);
			drafts.set(draftId, { chatId, threadId, firstAt: at, lastAt: at, count: 1 });
			log.info("draft_started", { chat: chatId, thread: threadId, draft: draftId });
		},
		async sendMessage(chatId, text, options, signal) {
			const id = await port.sendMessage(chatId, text, options, signal);
			const at = now();
			const key = `${chatId}:${options.threadId ?? 0}`;
			const typed = typingAt.get(key);
			messageAt.set(key, at);
			log.info("message_sent", {
				chat: chatId,
				thread: options.threadId,
				silent: options.silent === true,
				...(typed === undefined ? {} : { last_typing_ago_ms: at - typed }),
			});
			for (const [draftId, draft] of drafts) {
				if (draft.chatId !== chatId || draft.threadId !== options.threadId || draft.followedAt !== undefined) continue;
				draft.followedAt = at;
				log.info("draft_followed", {
					chat: chatId,
					thread: options.threadId,
					draft: draftId,
					updates: draft.count,
					open_ms: at - draft.firstAt,
					last_draft_ago_ms: at - draft.lastAt,
				});
			}
			return id;
		},
	};
	return new Proxy(port, {
		get(target, prop, receiver) {
			if (typeof prop === "string" && Object.hasOwn(overrides, prop)) return overrides[prop as keyof TelegramPort];
			const value: unknown = Reflect.get(target, prop, receiver);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

function prune(at: number): void {
	for (const [id, draft] of drafts) if (at - (draft.followedAt ?? draft.lastAt) > DRAFT_KEEP_MS) drafts.delete(id);
}

/** How long ago the user sent `message`, by Telegram's whole-second send time: up to 1 s too high. */
export function sendLag(message: { readonly date: number }, now = Date.now()): { sent_ago_ms: number } {
	return { sent_ago_ms: now - message.date * 1000 };
}
