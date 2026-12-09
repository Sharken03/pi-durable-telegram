import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { truncate } from "../../format/escape.ts";
import type { Logger } from "../../runtime/log.ts";
import { classifyTelegramError, telegramErrorSummary } from "../../telegram/errors.ts";
import type { TelegramPort } from "../../telegram/port.ts";
import { sendKind, sendOnce, uploadFailureText } from "../../telegram/send-file.ts";
import type { WorkerClient } from "./rpc.ts";

/** A file a direct answer asks the bot to send: an absolute path on the phone and an optional caption. */
export type FileAsk = { path: string; caption?: string };

/** Files one answer may send; more are named in the chat instead. */
export const MAX_FILES = 10;
const CAPTION_LIMIT = 1024;

const FILE = /<tg-send-file\s+path="([^"]*)"\s*(?:\/>|>([\s\S]*?)<\/tg-send-file>)[ \t]*\n?/gi;

const ENTITIES: Record<string, string> = { "&amp;": "&", "&quot;": '"', "&lt;": "<", "&gt;": ">", "&#39;": "'" };

function decode(text: string): string {
	return text.replace(/&(?:amp|quot|lt|gt|#39);/g, (entity) => ENTITIES[entity] ?? entity);
}

/**
 * The answer without its `<tg-send-file path="/abs/path">caption</tg-send-file>` tags (or `<tg-send-file path="…"/>`),
 * and the files in their order: Claude Code has no Telegram tools, so it sends a file from the phone with this tag.
 */
export function takeFiles(answer: string): { answer: string; files: FileAsk[] } {
	const files: FileAsk[] = [];
	const rest = answer
		.replace(FILE, (_whole, path: string, caption: string | undefined) => {
			const where = decode(path).trim();
			const text = caption === undefined ? "" : decode(caption).trim();
			if (where !== "") files.push(text === "" ? { path: where } : { path: where, caption: text });
			return "";
		})
		.trim();
	return { answer: rest, files };
}

type PhoneFile = { name: string; bytes: number; content_base64: string };

/**
 * Fetch each file from the phone (home-agent's `get_project_file`) and send it to the chat as a photo, an animation,
 * a video or a document, as `telegram_send_file` does. A file that fails gets a short note in the chat. Never throws.
 */
export async function sendPhoneFiles(
	files: readonly FileAsk[],
	deps: { client: WorkerClient; port: TelegramPort; log: Logger },
	chat: { chatId: number; threadId?: number },
): Promise<void> {
	if (files.length === 0) return;
	const where = chat.threadId === undefined ? {} : { threadId: chat.threadId };
	const note = (text: string) => deps.port.sendMessage(chat.chatId, text, { silent: true, ...where }).catch(() => undefined);
	const dir = await mkdtemp(join(tmpdir(), "orkestrator-direct-file-"));
	try {
		for (const file of files.slice(0, MAX_FILES)) {
			const name = basename(file.path) || "file";
			try {
				const got = await deps.client.json<PhoneFile>(
					"get_project_file",
					{ path: file.path },
					undefined,
					{ idempotent: true },
				);
				const local = join(dir, basename(got.name) || name);
				await writeFile(local, Buffer.from(got.content_base64, "base64"));
				const caption = file.caption === undefined ? undefined : truncate(file.caption, CAPTION_LIMIT);
				const as = await sendKind(local, got.bytes);
				await sendOnce(deps.port, { chatId: chat.chatId, ...where, path: local, size: got.bytes, caption, as }, undefined);
				deps.log.info("direct_file_sent", { chat: chat.chatId, bytes: got.bytes, as });
				await rm(local, { force: true });
			} catch (error) {
				deps.log.warn("direct_file_failed", { chat: chat.chatId, ...telegramErrorSummary(error) });
				// A phone error (no such file, outside the projects, a secret) is not a Telegram error.
				const why =
					classifyTelegramError(error).kind === "other"
						? (error instanceof Error ? error.message : String(error)).slice(0, 300)
						: uploadFailureText(error);
				await note(`⚠️ ${name} could not be sent: ${why}`);
			}
		}
		if (files.length > MAX_FILES) {
			const left = files.slice(MAX_FILES).map((file) => basename(file.path));
			await note(`⚠️ At most ${MAX_FILES} files per answer; not sent: ${left.join(", ")}`);
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}
