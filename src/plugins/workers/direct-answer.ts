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
			return "⚠️ The worker stopped answering; the session is kept. Write again to go on, or /new for a new session.";
		default:
			return `⚠️ The worker ended with status ${status}.`;
	}
}

/** What a direct topic says when the phone lost `jobs` background jobs: no turn of the worker will tell it. */
export function lostJobs(jobs: number): string {
	const what = jobs === 1 ? "a background job was" : `${jobs} background jobs were`;
	return `⚠️ The session on the phone ended while ${what} still running, so the work did not finish. Write again to go on.`;
}

/** The answer's last Telegram message as sent: a price that comes later is put into its footer. */
export type LastSent = { id: number; text: string; rich?: true; html?: true };

/**
 * Send Markdown to the chat as the bot's answers are sent: rich messages when the chat uses them, else Telegram HTML;
 * a chunk Telegram refuses goes again as plain text. The ids of the sent messages go into `sent`, which is also
 * returned: a caller that catches a failed send still has the ids of the messages before it. `last.sent` gets the
 * last message as sent.
 */
export async function postAnswer(
	port: TelegramPort,
	rich: boolean,
	chat: { chatId: number; threadId?: number },
	markdown: string,
	sent: number[] = [],
	last: { sent?: LastSent } = {},
): Promise<number[]> {
	const where = chat.threadId === undefined ? {} : { threadId: chat.threadId };
	if (rich) {
		for (const part of splitRich(markdown)) {
			try {
				sent.push(await port.sendMessage(chat.chatId, part, { rich: true, ...where }));
				last.sent = { id: sent.at(-1) ?? 0, text: part, rich: true };
			} catch {
				await sendHtml(port, chat.chatId, flattenFolds(part), where, sent, last);
			}
		}
	} else await sendHtml(port, chat.chatId, markdown, where, sent, last);
	return sent;
}

async function sendHtml(
	port: TelegramPort,
	chatId: number,
	markdown: string,
	where: { threadId?: number },
	sent: number[],
	last: { sent?: LastSent },
): Promise<void> {
	for (const chunk of splitForTelegram(markdown)) {
		try {
			sent.push(await port.sendMessage(chatId, chunk.html, { html: true, ...where }));
			last.sent = { id: sent.at(-1) ?? 0, text: chunk.html, html: true };
		} catch {
			sent.push(await port.sendMessage(chatId, chunk.plain, where));
			last.sent = { id: sent.at(-1) ?? 0, text: chunk.plain };
		}
	}
}
