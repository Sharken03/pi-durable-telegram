import { Api, GrammyError, HttpError, InputFile } from "grammy";
import { TelegramApiError, TelegramUnavailable, TelegramUnknown } from "./errors.ts";
import type { BotCommandSpec, ChatAction, DocumentOptions, SendOptions, TelegramPort } from "./port.ts";
import { createRetryTransformer } from "./retry.ts";

export type GrammyPortOptions = {
	readonly token: string;
	readonly apiRoot: string;
	/** The bot's API instance (with retries); a separate instance without retries serves `fast` calls. */
	readonly api?: Api;
};

/** Create the retrying Bot API client the bot and the port share. */
export function createRetryingApi(token: string, apiRoot: string): Api {
	const api = new Api(token, { apiRoot, timeoutSeconds: 75 });
	api.config.use(createRetryTransformer());
	return api;
}

/** `TelegramPort` over grammY's `Api`. Errors are translated to token-free `TelegramApiError` and friends. */
export function createGrammyPort(options: GrammyPortOptions): TelegramPort {
	const api = options.api ?? createRetryingApi(options.token, options.apiRoot);
	const fast = new Api(options.token, { apiRoot: options.apiRoot, timeoutSeconds: 30 });
	fast.config.use(createRetryTransformer({ fast: true }));
	const pick = (o: SendOptions) => (o.fast === true ? fast : api);
	return {
		sendMessage: (chatId, text, o, signal) =>
			o.rich === true
				? guard("sendRichMessage", async () => {
						const extra = { ...messageExtra(o), ...silentExtra(o), ...markupExtra(o) };
						const sent = await pick(o).sendRichMessage(chatId, { markdown: text }, extra, gs(signal));
						return sent.message_id;
					})
				: guard(
						"sendMessage",
						async () => (await pick(o).sendMessage(chatId, text, sendExtra(o), gs(signal))).message_id,
					),
		editMessageText: (chatId, messageId, text, o, signal) =>
			guard("editMessageText", async () => {
				const content = o.rich === true ? { markdown: text } : text;
				const extra = { ...(o.html === true ? { parse_mode: "HTML" as const } : {}), ...markupExtra(o) };
				await pick(o).editMessageText(chatId, messageId, content, extra, gs(signal));
			}),
		removeButtons: (chatId, messageId, signal) =>
			guard("editMessageReplyMarkup", async () => {
				await fast.editMessageReplyMarkup(chatId, messageId, { reply_markup: { inline_keyboard: [] } }, gs(signal));
			}),
		deleteMessage: (chatId, messageId, signal) =>
			guard("deleteMessage", async () => {
				await api.deleteMessage(chatId, messageId, gs(signal));
			}),
		renameTopic: (chatId, threadId, name, signal) =>
			guard("editForumTopic", async () => {
				await api.editForumTopic(chatId, threadId, { name }, gs(signal));
			}).catch((error: unknown) => {
				if (
					error instanceof TelegramApiError &&
					error.code === 400 &&
					/^(?:Bad Request:\s*)?TOPIC_NOT_MODIFIED$/i.test(error.description)
				)
					return;
				throw error;
			}),
		deleteTopic: (chatId, threadId, signal) =>
			guard("deleteForumTopic", async () => {
				await api.deleteForumTopic(chatId, threadId, gs(signal));
			}),
		forwardMessage: (chatId, fromChatId, messageId, threadId, signal) =>
			guard(
				"forwardMessage",
				async () =>
					(await api.forwardMessage(chatId, fromChatId, messageId, threadExtra(threadId), gs(signal))).message_id,
			),
		sendDraft: (chatId, draftId, markdown, signal, threadId) =>
			guard("sendRichMessageDraft", async () => {
				// No stop button: the Telegram app kept showing it in place of the send button long after the answer came.
				await fast.sendRichMessageDraft(
					chatId,
					draftId,
					{ markdown },
					{ can_stop: false, ...threadExtra(threadId) },
					gs(signal),
				);
			}),
		answerCallbackQuery: (queryId) =>
			guard("answerCallbackQuery", async () => {
				await fast.answerCallbackQuery(queryId);
			}),
		sendChatAction: (chatId, action: ChatAction, signal, threadId) =>
			guard("sendChatAction", async () => {
				await fast.sendChatAction(chatId, action, threadExtra(threadId), gs(signal));
			}),
		sendPhoto: (chatId, path, caption, signal, threadId) =>
			guard(
				"sendPhoto",
				async () =>
					(await api.sendPhoto(chatId, new InputFile(path), captionExtra(caption, threadId), gs(signal))).message_id,
			),
		sendDocument: (chatId, path, caption, signal, threadId) =>
			guard(
				"sendDocument",
				async () =>
					(await api.sendDocument(chatId, new InputFile(path), captionExtra(caption, threadId), gs(signal))).message_id,
			),
		sendVideo: (chatId, path, caption, signal, threadId) =>
			guard(
				"sendVideo",
				async () =>
					(
						await api.sendVideo(
							chatId,
							new InputFile(path),
							{ ...captionExtra(caption, threadId), supports_streaming: true },
							gs(signal),
						)
					).message_id,
			),
		sendAnimation: (chatId, path, caption, signal, threadId) =>
			guard(
				"sendAnimation",
				async () =>
					(await api.sendAnimation(chatId, new InputFile(path), captionExtra(caption, threadId), gs(signal)))
						.message_id,
			),
		sendTextDocument: (chatId, fileName, text, o: DocumentOptions, signal) =>
			guard("sendDocument", async () => {
				const file = new InputFile(Buffer.from(text, "utf8"), fileName);
				const extra = { ...threadExtra(o.threadId), ...replyExtra(o), ...silentExtra(o) };
				return (await api.sendDocument(chatId, file, extra, gs(signal))).message_id;
			}),
		getFile: (fileId, signal) =>
			guard("getFile", async () => {
				const file = await api.getFile(fileId, gs(signal));
				if (file.file_path === undefined) throw new TelegramApiError("getFile", 400, "file has no download path");
				return file.file_size === undefined ? { path: file.file_path } : { path: file.file_path, size: file.file_size };
			}),
		downloadFile: (filePath, signal) => fetch(`${options.apiRoot}/file/bot${options.token}/${filePath}`, { signal }),
		setMyCommands: (commands: readonly BotCommandSpec[]) =>
			guard("setMyCommands", async () => {
				await api.setMyCommands(commands.map((each) => ({ command: each.command, description: each.description })));
			}),
		getMyName: () => guard("getMyName", async () => (await api.getMyName()).name),
		setMyName: (name: string) =>
			guard("setMyName", async () => {
				await api.setMyName(name);
			}),
	};
}

type GrammySignal = Parameters<Api["getFile"]>[1];

/** grammY types signals with the abort-controller polyfill; native signals work at runtime. */
function gs(signal: AbortSignal | undefined): GrammySignal {
	return signal as unknown as GrammySignal;
}

function sendExtra(options: SendOptions) {
	return {
		...(options.html === true ? { parse_mode: "HTML" as const } : {}),
		...messageExtra(options),
		...silentExtra(options),
		...markupExtra(options),
		link_preview_options: { is_disabled: true },
	};
}

function silentExtra(options: { readonly silent?: boolean }) {
	return options.silent === true ? { disable_notification: true } : {};
}

function markupExtra(options: SendOptions) {
	if (options.buttons === undefined || options.buttons.length === 0) return {};
	const rows = options.buttons.map((row) => row.map((each) => ({ text: each.text, callback_data: each.data })));
	return { reply_markup: { inline_keyboard: rows } };
}

function replyExtra(options: { readonly replyTo?: number }) {
	return options.replyTo === undefined
		? {}
		: { reply_parameters: { message_id: options.replyTo, allow_sending_without_reply: true } };
}

function threadExtra(threadId: number | undefined) {
	return threadId === undefined ? {} : { message_thread_id: threadId };
}

function messageExtra(options: SendOptions) {
	return { ...replyExtra(options), ...threadExtra(options.threadId) };
}

function captionExtra(caption: string | undefined, threadId: number | undefined) {
	return { ...(caption === undefined || caption === "" ? {} : { caption }), ...threadExtra(threadId) };
}

async function guard<T>(method: string, call: () => Promise<T>): Promise<T> {
	try {
		return await call();
	} catch (error) {
		throw translate(method, error);
	}
}

/** Rebuild grammY errors without payloads, URLs or causes, which may carry the token or user text. */
export function translate(method: string, error: unknown): unknown {
	if (error instanceof TelegramUnknown || error instanceof TelegramUnavailable || error instanceof TelegramApiError)
		return error;
	if (error instanceof GrammyError) {
		if (error.error_code >= 500) return new TelegramUnavailable(method, `HTTP ${error.error_code}`);
		return new TelegramApiError(method, error.error_code, error.description, error.parameters.retry_after);
	}
	if (error instanceof HttpError) return new TelegramUnavailable(method, "network error");
	return error;
}
