import { splitForTelegram } from "../../format/chunk.ts";
import { splitRich } from "../../format/rich.ts";
import type { TelegramPort } from "../../telegram/port.ts";
import type { WorkerView } from "./progress.ts";

/** What the phone's `agent_result` frames the answer with: `<worker_log id=… status=…>` … `</worker_log>`. */
const FRAME = /^\s*<worker_log\b[^>]*>\n?([\s\S]*?)\n?<\/worker_log>\s*$/;

/** The answer inside the phone's frame, with the frame's escaped closing tag put back. */
export function unframe(log: string): string {
	const inner = FRAME.exec(log)?.[1] ?? log;
	return inner.replaceAll("<\\/worker_log>", "</worker_log>").trim();
}

/** Why a turn gave no normal answer, by the phone's status; undefined for a turn that ended normally. */
function trouble(status: string | undefined): string | undefined {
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
 * A direct topic's answer as Markdown: the worker's last turn as it is, a line when the turn did not end normally, and
 * a short footer with the model and the seconds.
 */
export function directAnswer(log: string, status: Pick<WorkerView, "status" | "model" | "seconds"> | undefined): string {
	const answer = unframe(log);
	const problem = trouble(status?.status);
	const seconds = status?.seconds === undefined ? undefined : `${Math.round(status.seconds)} s`;
	const footer = [status?.model, seconds].filter((part) => part !== undefined && part !== "").join(" · ");
	const body = answer === "" && problem === undefined ? "(empty answer)" : answer;
	return [problem, body, footer === "" ? undefined : `_${footer}_`].filter((part) => part !== undefined && part !== "").join("\n\n");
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
): Promise<void> {
	const where = chat.threadId === undefined ? {} : { threadId: chat.threadId };
	if (rich) {
		for (const part of splitRich(markdown)) {
			try {
				await port.sendMessage(chat.chatId, part, { rich: true, ...where });
			} catch {
				await sendHtml(port, chat.chatId, part, where);
			}
		}
		return;
	}
	await sendHtml(port, chat.chatId, markdown, where);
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
