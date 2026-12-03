import { splitForTelegram } from "../../format/chunk.ts";
import { flattenFolds, splitRich } from "../../format/rich.ts";
import type { TelegramPort } from "../../telegram/port.ts";

/** What the phone's `agent_result` frames the answer with: `<worker_log id=… status=…>` … `</worker_log>`. */
const FRAME = /^\s*<worker_log\b[^>]*>\n?([\s\S]*?)\n?<\/worker_log>\s*$/;

/** The answer inside the phone's frame, with the frame's escaped closing tag put back. */
export function unframe(log: string): string {
	const inner = FRAME.exec(log)?.[1] ?? log;
	return inner.replaceAll("<\\/worker_log>", "</worker_log>").trim();
}

const RENAME = /<tg-rename-topic>([^<]*)<\/tg-rename-topic>[ \t]*\n?/gi;

/**
 * The answer without its `<tg-rename-topic>Title</tg-rename-topic>` tags, and the last tag's title: Claude Code has no
 * Telegram tools, so it renames its topic with this tag.
 */
export function takeRename(answer: string): { answer: string; name?: string } {
	let name: string | undefined;
	const rest = answer
		.replace(RENAME, (_whole, title: string) => {
			name = title;
			return "";
		})
		.trim();
	return name === undefined ? { answer: rest } : { answer: rest, name };
}

/** Why a turn gave no normal answer, by the phone's status; undefined for a turn that ended normally. */
export function trouble(status: string | undefined): string | undefined {
	switch (status) {
		case undefined:
		case "idle":
		case "done":
		case "running":
			return undefined;
		case "stopped":
		case "interrupted":
			return "⏹ stopped";
		case "stalled":
			return "⚠️ Claude Code stopped answering; the session is kept. Write again to go on, or /new for a new session.";
		default:
			return `⚠️ Claude Code ended with status ${status}.`;
	}
}

/**
 * Send Markdown to the chat as the bot's answers are sent: rich messages when the chat uses them, else Telegram HTML;
 * a chunk Telegram refuses goes again as plain text.
 */
export async function postAnswer(
	port: TelegramPort,
	rich: boolean,
	chat: { chatId: number; threadId?: number },
	markdown: string,
	document?: { readonly name: string; readonly text: string },
): Promise<void> {
	const where = chat.threadId === undefined ? {} : { threadId: chat.threadId };
	if (rich) {
		for (const part of splitRich(markdown)) {
			try {
				await port.sendMessage(chat.chatId, part, { rich: true, ...where });
			} catch {
				await sendHtml(port, chat.chatId, flattenFolds(part), where);
			}
		}
	} else await sendHtml(port, chat.chatId, markdown, where);
	if (document !== undefined) await port.sendTextDocument(chat.chatId, document.name, document.text, where);
}

async function sendHtml(port: TelegramPort, chatId: number, markdown: string, where: { threadId?: number }): Promise<void> {
	for (const chunk of splitForTelegram(markdown)) {
		try {
			await port.sendMessage(chatId, chunk.html, { html: true, ...where });
		} catch {
			await port.sendMessage(chatId, chunk.plain, where);
		}
	}
}
