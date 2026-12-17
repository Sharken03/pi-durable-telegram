export type ChatAction = "typing" | "upload_photo" | "upload_video" | "upload_document";

/** An inline keyboard button whose tap sends `data` (1-64 bytes) back as a callback query. */
export type InlineButton = { readonly text: string; readonly data: string };

export type SendOptions = {
	/** The topic to send to; absent for the main chat. Ignored for edits, which identify an existing message. */
	readonly threadId?: number;
	/** Parse as Telegram HTML; plain text otherwise. */
	readonly html?: boolean;
	/** The text is rich Markdown sent as a rich message (`sendRichMessage`, `rich_message` edits). */
	readonly rich?: boolean;
	/** Reply to this message of the chat (sent anyway if it is gone). */
	readonly replyTo?: number;
	/** No automatic retries: a 429 or network error is returned to the caller at once (previews, typing). */
	readonly fast?: boolean;
	/** Deliver without a sound (`disable_notification`); new messages only. */
	readonly silent?: boolean;
	/** Inline keyboard rows (`reply_markup`); an edit without them removes the keyboard. */
	readonly buttons?: readonly (readonly InlineButton[])[];
};

export type DocumentOptions = {
	/** The topic to send to; absent for the main chat. */
	readonly threadId?: number;
	readonly replyTo?: number;
	readonly silent?: boolean;
};

export type BotCommandSpec = { readonly command: string; readonly description: string };

/**
 * The Telegram surface the channel uses; the grammY implementation is `createGrammyPort`, tests use fakes. Methods
 * throw `TelegramApiError`, `TelegramUnknown` (non-idempotent call with unknown outcome) or `TelegramUnavailable`.
 */
export interface TelegramPort {
	sendMessage(chatId: number, text: string, options: SendOptions, signal?: AbortSignal): Promise<number>;
	editMessageText(
		chatId: number,
		messageId: number,
		text: string,
		options: SendOptions,
		signal?: AbortSignal,
	): Promise<void>;
	/** Delete a message of the chat; optional for transports that cannot. */
	deleteMessage?(chatId: number, messageId: number, signal?: AbortSignal): Promise<void>;
	/** Remove the inline keyboard of a message; its text stays. */
	removeButtons(chatId: number, messageId: number, signal?: AbortSignal): Promise<void>;
	/** Rename this topic; optional for transports that do not support topic management. */
	renameTopic?(chatId: number, threadId: number, name: string, signal?: AbortSignal): Promise<void>;
	/** Delete a topic of a private chat with all its messages; optional like `renameTopic`. */
	deleteTopic?(chatId: number, threadId: number, signal?: AbortSignal): Promise<void>;
	/** Forward a message of `fromChatId` into a topic of `chatId`; the forward's message id. Optional. */
	forwardMessage?(
		chatId: number,
		fromChatId: number,
		messageId: number,
		threadId?: number,
		signal?: AbortSignal,
	): Promise<number>;
	/** Show or update the ephemeral rich draft `draftId` (private chats), without a stop button. */
	sendDraft(chatId: number, draftId: number, markdown: string, signal?: AbortSignal, threadId?: number): Promise<void>;
	/** Stop the loading state of a tapped inline button. */
	answerCallbackQuery(queryId: string): Promise<void>;
	sendChatAction(chatId: number, action: ChatAction, signal?: AbortSignal, threadId?: number): Promise<void>;
	sendPhoto(
		chatId: number,
		path: string,
		caption: string | undefined,
		signal?: AbortSignal,
		threadId?: number,
	): Promise<number>;
	sendDocument(
		chatId: number,
		path: string,
		caption: string | undefined,
		signal?: AbortSignal,
		threadId?: number,
	): Promise<number>;
	/** An MP4 video, which Telegram plays in the chat with a player that can pause and seek. */
	sendVideo(
		chatId: number,
		path: string,
		caption: string | undefined,
		signal?: AbortSignal,
		threadId?: number,
	): Promise<number>;
	/** An animated GIF, which Telegram plays in the chat. */
	sendAnimation(
		chatId: number,
		path: string,
		caption: string | undefined,
		signal?: AbortSignal,
		threadId?: number,
	): Promise<number>;
	/** Send `text` as a UTF-8 file named `fileName` (a .diff), without writing it to disk. */
	sendTextDocument(
		chatId: number,
		fileName: string,
		text: string,
		options: DocumentOptions,
		signal?: AbortSignal,
	): Promise<number>;
	/** `getFile`: the server path to download, and the size when Telegram reports it. */
	getFile(fileId: string, signal?: AbortSignal): Promise<{ path: string; size?: number }>;
	/** Download a file returned by `getFile`. The URL carries the bot token; implementations must not log it. */
	downloadFile(filePath: string, signal: AbortSignal): Promise<Response>;
	setMyCommands(commands: readonly BotCommandSpec[]): Promise<void>;
	/** The bot's name in the default language: the title of every private chat with it. */
	getMyName(): Promise<string>;
	setMyName(name: string): Promise<void>;
}
