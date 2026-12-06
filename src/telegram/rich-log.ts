import { appendFile, readFile, stat, writeFile } from "node:fs/promises";
import type { Logger } from "../runtime/log.ts";
import { TelegramApiError } from "./errors.ts";
import type { SendOptions, TelegramPort } from "./port.ts";

/** The file in the data directory that holds refused rich messages. */
export const RICH_REJECTED_FILE = "rich-rejected.jsonl";
/** The file stays under this size: when a line would pass it, the older half of the lines goes. */
const MAX_BYTES = 512 * 1024;
/** A rich text longer than this is cut in the file; Telegram's error rarely needs more to explain. */
const TEXT_MAX = 40_000;

/**
 * Wrap `port` so every rich message Telegram refuses (a 400 to a send or an edit with `rich`) is written to `file` as
 * one JSON line: when, which call, the chat, Telegram's code and description, and the rich text. The bot then sends
 * the message as HTML; the file says why it had to. A write that fails is logged and the call's error goes on as it
 * was.
 */
export function richRejectLog(port: TelegramPort, file: string, log: Logger, now: () => number = Date.now): TelegramPort {
	const note = async (method: string, chatId: number, text: string, error: unknown) => {
		if (!(error instanceof TelegramApiError) || error.code !== 400) return;
		const line = `${JSON.stringify({
			at: new Date(now()).toISOString(),
			method,
			chat: chatId,
			code: error.code,
			description: error.description,
			chars: text.length,
			text: text.slice(0, TEXT_MAX),
		})}\n`;
		try {
			await keepSmall(file, line.length);
			await appendFile(file, line, { mode: 0o600 });
		} catch (writeError) {
			log.warn("rich_log_failed", { error: writeError instanceof Error ? writeError.message.slice(0, 200) : String(writeError) });
		}
	};
	const overrides: Partial<TelegramPort> = {
		async sendMessage(chatId: number, text: string, options: SendOptions, signal?: AbortSignal) {
			try {
				return await port.sendMessage(chatId, text, options, signal);
			} catch (error) {
				if (options.rich === true) await note("sendMessage", chatId, text, error);
				throw error;
			}
		},
		async editMessageText(chatId: number, messageId: number, text: string, options: SendOptions, signal?: AbortSignal) {
			try {
				await port.editMessageText(chatId, messageId, text, options, signal);
			} catch (error) {
				if (options.rich === true) await note("editMessageText", chatId, text, error);
				throw error;
			}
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

/** Drop the older half of the file's lines when `adding` more bytes would pass `MAX_BYTES`. */
async function keepSmall(file: string, adding: number): Promise<void> {
	const size = await stat(file).then(
		(info) => info.size,
		() => 0,
	);
	if (size + adding <= MAX_BYTES) return;
	const lines = (await readFile(file, "utf8")).split("\n").filter((line) => line !== "");
	await writeFile(file, lines.slice(Math.ceil(lines.length / 2)).map((line) => `${line}\n`).join(""), { mode: 0o600 });
}
