import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Conversation, ConversationId } from "@earendil-works/pi-durable";
import { cancelPendingReminder, pendingReminders, type Reminder } from "../../plugins/reminders/task.ts";
import { TELEGRAM_TEXT_LIMIT } from "../../format/chunk.ts";
import { formatLocal } from "../../plugins/reminders/time.ts";
import { TelegramApiError, telegramErrorSummary } from "../../telegram/errors.ts";
import type { InlineButton } from "../../telegram/port.ts";
import { ChatInfo, ChatMap, chatKey } from "../docs.ts";
import { recordKey } from "../intake.ts";
import { type ChannelRuntime, type MessageScope, reply } from "../scope.ts";

/** A reminder's Cancel button: this prefix, then the id the list shows. */
export const REMIND_CANCEL_DATA = "rmd:c:";
/** How much of a reminder's text the list shows. */
const TEXT_CHARS = 80;
/** Buttons beyond this many would crowd the message; the list shows more reminders than buttons. */
const MAX_BUTTONS = 20;

/** The list `/reminders` shows, and one Cancel button per reminder. */
export type ReminderView = { readonly text: string; readonly buttons: InlineButton[][] };

/** One line of text, at most `TEXT_CHARS` characters. */
function clip(text: string): string {
	const line = text.replace(/\s+/g, " ").trim();
	return line.length > TEXT_CHARS ? `${line.slice(0, TEXT_CHARS - 1)}…` : line;
}

/** `daily` or `every 15 min` for a repeat, nothing for a one-shot. */
function repeat(every: Reminder["every"]): string {
	if (every === undefined) return "";
	return typeof every === "number" ? `  every ${every} min` : `  ${every}`;
}

/** The lines that fit in one Telegram message with the header, then `… and N more` for the rest. */
function fitLines(header: string, lines: readonly string[]): string {
	let text = header;
	for (const [i, line] of lines.entries()) {
		const more = `\n… and ${lines.length - i} more`;
		if (text.length + 1 + line.length + more.length > TELEGRAM_TEXT_LIMIT) return text + more;
		text += `\n${line}`;
	}
	return text;
}

/** `<id>  <local time>  [repeat]  <text>`, one line each, in the order given (soonest first). */
export function renderReminders(items: readonly (readonly [string, Reminder])[]): ReminderView {
	if (items.length === 0)
		return { text: 'No reminders. Ask me to set one: "remind me in 10 minutes".', buttons: [] };
	const lines = items.map(
		([id, entry]) => `${id}  ${formatLocal(entry.next, entry.tz)}${repeat(entry.every)}  ${clip(entry.text)}`,
	);
	const buttons = items.slice(0, MAX_BUTTONS).map(([id]) => [{ text: `Cancel ${id}`, data: REMIND_CANCEL_DATA + id }]);
	return { text: fitLines(`Reminders (${items.length}):`, lines), buttons };
}

/** Where a topic's reminders live: its main conversation, also when a helper set them. */
async function rootOf(rt: ChannelRuntime, conversationId: ConversationId): Promise<ConversationId> {
	const info = await rt.harness.snapshot(ChatInfo, conversationId, BG);
	const chats = (await rt.harness.snapshot(ChatMap, BG))?.chats ?? {};
	return (chats[chatKey(info?.chatId ?? 0, info?.threadId)] ?? conversationId) as ConversationId;
}

/** `/reminders`: the pending reminders of this topic, each with a button that cancels it. */
export async function runReminders(scope: MessageScope): Promise<void> {
	if (!(await recordKey(scope.conversation, scope.key, BG, scope.updateId))) return;
	const { rt } = scope;
	const root = await rootOf(rt, scope.conversation.id);
	const view = renderReminders(await pendingReminders(rt.harness, root, BG));
	try {
		await rt.port.sendMessage(scope.chatId, view.text, {
			replyTo: scope.messageId,
			silent: true,
			...(scope.threadId === undefined ? {} : { threadId: scope.threadId }),
			...(view.buttons.length === 0 ? {} : { buttons: view.buttons }),
		});
	} catch (error) {
		rt.log.warn("reminders_send_failed", { chat: scope.chatId, ...telegramErrorSummary(error) });
	}
}

export type ReminderTap = {
	readonly chatId: number;
	readonly messageId: number;
	readonly queryId: string;
	readonly data: string;
	/** Private-chat topic of the tapped message. */
	readonly threadId?: number;
};

/** Show the list as it is now in the tapped message; an unchanged list is not an error. */
async function editList(rt: ChannelRuntime, root: ConversationId, tap: ReminderTap): Promise<void> {
	const view = renderReminders(await pendingReminders(rt.harness, root, BG));
	try {
		await rt.port.editMessageText(
			tap.chatId,
			tap.messageId,
			view.text,
			view.buttons.length === 0 ? {} : { buttons: view.buttons },
		);
	} catch (error) {
		// A tap on a button of a reminder that is already gone leaves the list as it is.
		if (error instanceof TelegramApiError && /not modified/i.test(error.description)) return;
		rt.log.warn("reminders_edit_failed", { chat: tap.chatId, message: tap.messageId, ...telegramErrorSummary(error) });
	}
}

/**
 * A tap on a Cancel button: end that reminder once per callback query, say which one it was, and show the remaining
 * list in the same message. A button of a reminder that is already gone cancels nothing.
 */
export async function handleReminderTap(
	rt: ChannelRuntime,
	conversation: Conversation,
	tap: ReminderTap,
): Promise<void> {
	if (!(await recordKey(conversation, `tg:${tap.chatId}:cq:${tap.queryId}`, BG))) return;
	const id = tap.data.slice(REMIND_CANCEL_DATA.length).trim();
	const root = await rootOf(rt, conversation.id);
	const entry = await cancelPendingReminder(rt.harness, root, id, BG);
	const fields = { chat: tap.chatId, message: tap.messageId, id };
	if (entry === undefined) {
		rt.log.info("reminder_cancel_unknown", fields);
	} else {
		rt.log.info("reminder_cancelled", fields);
		const { chatId, messageId, threadId } = tap;
		const scope = { rt, conversation, chatId, messageId, key: tap.data };
		await reply(threadId === undefined ? scope : { ...scope, threadId }, `Cancelled ${id}: ${clip(entry.text)}`);
	}
	await editList(rt, root, tap);
}
