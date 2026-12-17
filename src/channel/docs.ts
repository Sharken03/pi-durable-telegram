import type { JsonValue } from "@earendil-works/chord/json";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { DirectTurn } from "./direct-carry.ts";
import { defineDoc } from "@earendil-works/pi-durable";

/** Telegram chat/topic key → durable conversation id; old chat-only keys keep their original history. */
export const ChatMap = defineDoc<{ chats: Record<string, number> }>({
	kind: "tg.chats",
	version: 1,
	checkpointWhen: () => false,
	scope: "session",
	initial: () => ({ chats: {} }),
});

/** The Telegram chat a conversation belongs to, so tools and tasks find it from `conversationId`. */
export const ChatInfo = defineDoc<{ chatId: number; threadId?: number }>({
	kind: "tg.chat",
	version: 1,
	checkpointWhen: () => false,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ chatId: 0 }),
});

/** General chat keeps its existing key; every positive topic id gets an independent conversation. */
export function chatKey(chatId: number, threadId?: number): string {
	return threadId !== undefined && threadId > 0 ? `${chatId}:${threadId}` : String(chatId);
}

export type TopicName = { name: string; implicit: boolean; attempted?: boolean };

/** Observed topic names survive context resets and are shared with helpers through the chat/topic key. */
export const TopicNames = defineDoc<{ topics: Record<string, TopicName> }>({
	kind: "tg.topic-names",
	version: 1,
	checkpointWhen: () => false,
	scope: "session",
	initial: () => ({ topics: {} }),
});

/**
 * Ring of recently admitted Telegram message keys (`tg:<chat>:<message>:<date>`) and update markers (`u:<update>`):
 * redelivered updates are dropped. Keys of earlier versions (`tg:<chat>:<message>`) stay until they age out; no new
 * key matches them.
 */
export const Intake = defineDoc<{ keys: string[] }>({
	kind: "tg.intake",
	version: 1,
	checkpointWhen: () => false,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ keys: [] }),
});

export const INTAKE_RING_SIZE = 2000;

export type DeliveryState = "sending" | "sent" | "unknown";

/** Which answer entries were claimed for delivery, by which task: an answer is sent to Telegram once. */
export const Delivered = defineDoc<{
	answers: Record<string, { taskId: number; state: DeliveryState }>;
	order: number[];
}>({
	kind: "tg.delivered",
	version: 1,
	checkpointWhen: () => false,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ answers: {}, order: [] }),
});

export const DELIVERED_RING_SIZE = 500;

/** The exact Markdown of recently sent messages with callback buttons, by message id: a tap marks its choice there. */
export const Buttons = defineDoc<{ messages: Record<string, string>; order: number[] }>({
	kind: "tg.buttons",
	version: 1,
	checkpointWhen: () => false,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ messages: {}, order: [] }),
});

export const BUTTONS_RING_SIZE = 50;

/** Keep `markdown` as the text of `messageId`, dropping the oldest messages beyond `BUTTONS_RING_SIZE`. */
export function rememberButtons(
	doc: { messages: Record<string, string>; order: number[] },
	messageId: number,
	markdown: string,
): void {
	if (!Object.hasOwn(doc.messages, String(messageId))) doc.order.push(messageId);
	doc.messages[String(messageId)] = markdown;
	while (doc.order.length > BUTTONS_RING_SIZE) delete doc.messages[String(doc.order.shift())];
}

/** The answer behind each Telegram message of the topic's recent answers: the entry that holds its text. */
export const AnswerMessages = defineDoc<{ refs: Record<string, number>; order: number[] }>({
	kind: "tg.answer-messages",
	version: 1,
	checkpointWhen: () => false,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ refs: {}, order: [] }),
});

/** Messages kept per topic: an answer of several messages takes one place per message. */
export const ANSWER_RING_SIZE = 300;

/**
 * Keep `entry` as the answer of `messageIds`: an assistant entry (an answer of the bot's model) or a turn entry (a
 * direct answer). The oldest messages beyond ANSWER_RING_SIZE are dropped.
 */
export function rememberAnswer(doc: { refs: Record<string, number>; order: number[] }, messageIds: readonly number[], entry: number): void {
	for (const id of messageIds) {
		if (!Object.hasOwn(doc.refs, String(id))) doc.order.push(id);
		doc.refs[String(id)] = entry;
	}
	while (doc.order.length > ANSWER_RING_SIZE) delete doc.refs[String(doc.order.shift())];
}

/** What a `/files` or `/git` message shows: the root it stays in, the directory, its entries, an open file, a repo. */
export type FileView = {
	root: string;
	dir: string;
	page: number;
	/** Name and whether it is a directory; a button's data holds the index. */
	entries: { n: string; d: boolean }[];
	file?: string;
	git?: boolean;
	repo?: string;
};

/** The views of recent `/files` and `/git` messages by message id, so a tap after a restart still works. */
export const FileViews = defineDoc<{ views: Record<string, FileView>; order: number[] }>({
	kind: "tg.file-views",
	version: 1,
	checkpointWhen: () => false,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ views: {}, order: [] }),
});

export const FILE_VIEWS_RING_SIZE = 20;

/** Keep `view` for `messageId`, dropping the oldest views beyond `FILE_VIEWS_RING_SIZE`. */
export function rememberFileView(
	doc: { views: Record<string, FileView>; order: number[] },
	messageId: number,
	view: FileView,
): void {
	if (!Object.hasOwn(doc.views, String(messageId))) doc.order.push(messageId);
	doc.views[String(messageId)] = view;
	while (doc.order.length > FILE_VIEWS_RING_SIZE) delete doc.views[String(doc.order.shift())];
}

/**
 * `tg:<chatId>:<messageId>:<date>`: the intake key and the durable request id of the message's submission. Message ids
 * start again when the bot (its token) changes; the send date keeps a new message apart from an old one with the same
 * id, and a redelivered update carries the same date.
 */
export function messageKey(chatId: number, messageId: number, date: number): string {
	return `tg:${chatId}:${messageId}:${date}`;
}

/** `u:<updateId>`: kept next to a key, so a duplicate can be told apart as a redelivery of the same update. */
export function updateMarker(updateId: number): string {
	return `u:${updateId}`;
}

/** Add `key` to a ring, dropping the oldest beyond `size`; false when it was already present. */
export function pushRing(keys: string[], key: string, size: number): boolean {
	if (keys.includes(key)) return false;
	keys.push(key);
	if (keys.length > size) keys.splice(0, keys.length - size);
	return true;
}

/** How much of a run the chat shows: `off` only text, `on` call lines and a steps fold, `full` also arguments. */
export type Verbose = "off" | "on" | "full";
export const VERBOSE_LEVELS: readonly Verbose[] = ["off", "on", "full"];
/** The language of voice messages (`/voice`): Danish, Danish or English (detected), or English. */
export type VoiceLanguage = "da" | "da-en" | "en";
export const VOICE_LANGUAGES: readonly VoiceLanguage[] = ["da", "da-en", "en"];
export const DEFAULT_VOICE: VoiceLanguage = "da";
/**
 * Models a direct topic can talk to (`/direct`), as the phone names them: Claude Code's, and Codex (GPT-6.3 Astra on
 * the ChatGPT plan, run by pi; see direct-codex.ts).
 */
export const DIRECT_MODELS = { opus: "claude/opus", sonnet: "claude/sonnet", codex: "openai-codex/gpt-6.3-astra" } as const;
/** Claude Code's effort levels, lowest first. */
export const DIRECT_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type DirectEffort = (typeof DIRECT_EFFORTS)[number];

export function isDirectEffort(word: string): word is DirectEffort {
	return (DIRECT_EFFORTS as readonly string[]).includes(word);
}
/**
 * A topic in direct mode (`/direct`): its messages go to one Claude Code session on the phone instead of the bot's
 * model. `worker` is that session's worker id once started; `effort` absent: the phone's default.
 */
export type DirectMode = {
	model: (typeof DIRECT_MODELS)[keyof typeof DIRECT_MODELS];
	effort?: DirectEffort;
	worker?: string;
	/** The Claude session the worker runs; a worker on the other account resumes it when one account is used up. */
	session?: string;
	/** The Claude account the worker runs on: `claude` or `claude2`. */
	account?: string;
	/** `/direct … rc`: after each answer the session moves to the Claude app (Remote Control) until the next message. */
	rc?: boolean;
	/** The session runs in the Claude app now; the next message here closes it there and goes on here. */
	app?: boolean;
	/** The app link last told in the topic, so it is told once per session. */
	appUrl?: string;
	/** The last turns, newest last: the bot's model reads them after `/direct off`. */
	log?: DirectTurn[];
	/** The bot's entry id at `/direct off`: the first message after `/direct` again carries the talk after it. */
	carryFrom?: number;
	/** When the session's last turn ended (ms since epoch), and its context then (tokens): the idle reset reads both. */
	lastTurnAt?: number;
	context?: number;
	/**
	 * No Claude account had room, so the next free model answers (the phone's priority order); `turns` it answered.
	 * `session` stays Claude's: each new message tries Claude first.
	 */
	fallback?: { model: string; turns: number };
	/** The session compacted in its last turn: the next message carries the topic's notebook. */
	notes?: boolean;
	/** `/direct keep on`: the session keeps its context; it never starts over from the seed. */
	keep?: boolean;
	/** From `/direct keep off` before a new session was the default; it changes nothing now. */
	reset?: boolean;
	/** The prompt cache is cold for the next message although the pause was short: the effort changed. */
	cold?: boolean;
	/** The session the idle reset or `/new` left: `/direct back` goes on with it. */
	previous?: { session: string; account?: string };
};
/** Direct mode that `/direct off` paused: `/direct` again goes on with its session; the panel reuses its choices. */
export type PausedDirect = DirectMode & {
	/** The bot's last entry id when direct mode went off. */
	afterEntry?: number;
	/** The bot's model has read the last direct turns. */
	handedBack?: boolean;
};
/**
 * What `/tidy` keeps out of a long topic: `status` deletes a direct turn's progress message once its answer is there
 * (the answer's footer holds the same facts); `fold` shows a long answer's start and folds the rest; `notes` deletes
 * the direct topic's passing notices (account moves, steer) when the next answer comes.
 */
export type Tidy = { status: boolean; fold: boolean; notes: boolean };
export const TIDY_KEYS: readonly (keyof Tidy)[] = ["status", "fold", "notes"];
export type ChatView = { verbose: Verbose; reasoning: boolean; tidy: Tidy };
export const DEFAULT_VIEW: ChatView = { verbose: "on", reasoning: false, tidy: { status: true, fold: true, notes: true } };

/**
 * Per-chat settings: output (/verbose, /reasoning, /tidy; absent fields take `DEFAULT_VIEW`) and the model and effort level
 * the user chose (/model, /think, a preset; absent: the configured default).
 */
export type StoredSettings = {
	verbose?: Verbose;
	reasoning?: boolean;
	/** `/tidy`; an absent key takes `DEFAULT_VIEW.tidy`. */
	tidy?: Partial<Tidy>;
	model?: string;
	effort?: ModelThinkingLevel;
	/** The directory this chat works in on the phone (`/project`): a path inside the phone's projects root. */
	project?: string;
	/** The language of voice messages (`/voice`); absent: DEFAULT_VOICE. */
	voice?: VoiceLanguage;
	/** Direct mode (`/direct`); absent: the bot's own model answers. */
	direct?: DirectMode;
	/** Direct mode that `/direct off` paused; `/new` drops it. */
	pausedDirect?: PausedDirect;
	/** USD of all priced direct turns in this chat: pi turns, and the paid calls of Claude turns' tools. */
	directCost?: number;
};

export const ChatSettings = defineDoc<StoredSettings>({
	kind: "tg.settings",
	version: 1,
	checkpointWhen: () => false,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({}),
});

/** The settings of a chat with the defaults filled in. */
export function viewOf(settings: StoredSettings | null | undefined): ChatView {
	return {
		verbose: settings?.verbose ?? DEFAULT_VIEW.verbose,
		reasoning: settings?.reasoning ?? DEFAULT_VIEW.reasoning,
		tidy: { ...DEFAULT_VIEW.tidy, ...settings?.tidy },
	};
}

/**
 * The bot's /tidy settings: the last change of any chat. A new chat takes them when it is made (a new topic takes its
 * chat's); every chat that exists then has them already.
 */
export const TidyDefault = defineDoc<{ tidy?: Partial<Tidy> }>({
	kind: "tg.tidy-default",
	version: 1,
	checkpointWhen: () => false,
	scope: "session",
	initial: () => ({}),
});

/**
 * The model a new chat or topic starts with (`/model default`): the bot's model and effort, and direct mode's Claude
 * Code model, effort and rc, or no direct mode. It takes the place of the chat's own choice that a new topic takes.
 */
export type ModelStart = {
	model: string;
	effort: ModelThinkingLevel;
	direct?: Pick<DirectMode, "model" | "effort" | "rc">;
};
export const ModelDefault = defineDoc<{ start?: ModelStart }>({
	kind: "tg.model-default",
	version: 1,
	checkpointWhen: () => false,
	scope: "session",
	initial: () => ({}),
});

/**
 * How often each model (`m:<provider/model>`) and preset (`p:<name>`) was chosen, in all chats: the model panel and
 * the command menu list the most used first.
 */
export const ModelUse = defineDoc<{ counts: Record<string, number> }>({
	kind: "tg.model-use",
	version: 1,
	checkpointWhen: () => false,
	scope: "session",
	initial: () => ({ counts: {} }),
});

/** A failed request, by the message id of its error message: the Retry button sends `content` again. */
export type RetryRecord = { content: JsonValue; replyTo?: number };

export const Retries = defineDoc<{ messages: Record<string, RetryRecord>; order: number[] }>({
	kind: "tg.retries",
	version: 1,
	checkpointWhen: () => false,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ messages: {}, order: [] }),
});

export const RETRIES_RING_SIZE = 20;

/** Keep the request behind error message `messageId`, dropping the oldest beyond `RETRIES_RING_SIZE`. */
export function rememberRetry(
	doc: { messages: Record<string, RetryRecord>; order: number[] },
	messageId: number,
	record: RetryRecord,
): void {
	if (!Object.hasOwn(doc.messages, String(messageId))) doc.order.push(messageId);
	doc.messages[String(messageId)] = record;
	while (doc.order.length > RETRIES_RING_SIZE) delete doc.messages[String(doc.order.shift())];
}

/** A diff file the Full diff button under an answer sends. */
export type DiffFile = { name: string; text: string };

/** The diffs behind the Full diff buttons, by the message id of the answer they are under. */
export const Diffs = defineDoc<{ messages: Record<string, DiffFile[]>; order: number[] }>({
	kind: "tg.diffs",
	version: 1,
	checkpointWhen: () => false,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ messages: {}, order: [] }),
});

export const DIFFS_RING_SIZE = 10;
/** The kept diffs of all answers together stay under this many characters; the oldest go first. */
export const DIFFS_MAX_CHARS = 1_000_000;

/** Keep the diffs under message `messageId`, dropping the oldest messages beyond the ring size or the size cap. */
export function rememberDiffs(
	doc: { messages: Record<string, DiffFile[]>; order: number[] },
	messageId: number,
	files: DiffFile[],
): void {
	if (!Object.hasOwn(doc.messages, String(messageId))) doc.order.push(messageId);
	doc.messages[String(messageId)] = files;
	const size = (id: number) => (doc.messages[String(id)] ?? []).reduce((sum, file) => sum + file.text.length, 0);
	let total = doc.order.reduce((sum, id) => sum + size(id), 0);
	while (doc.order.length > DIFFS_RING_SIZE || (doc.order.length > 1 && total > DIFFS_MAX_CHARS)) {
		const oldest = doc.order.shift() as number;
		total -= size(oldest);
		delete doc.messages[String(oldest)];
	}
}

/**
 * Submissions a /stop caught after they were steered into the run it stopped: the user did not ask to stop them, so
 * their delivery submits them again instead of ending silently. A ring; each id leaves when its delivery takes it.
 */
export const StopResume = defineDoc<{ ids: number[] }>({
	kind: "tg.stop-resume",
	version: 1,
	checkpointWhen: () => false,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ ids: [] }),
});

export const STOP_RESUME_RING_SIZE = 200;

/** One photo or file of an album in a direct topic, with its caption and reply lines. */
export type AlbumPart = { messageId: number; text: string; file: { path: string; kind: string } };
/** `at`: when a part of the album last arrived (ms). `sent`: the message ids of the parts that went to the phone. */
export type Album = { at: number; parts: AlbumPart[]; sent: number[] };

/**
 * The albums of direct topics, by Telegram's `media_group_id`: each photo is admitted as its own message, and the
 * first one's task sends the whole album to the phone as one message. A ring of the last albums.
 */
export const DirectAlbums = defineDoc<{ albums: Record<string, Album>; order: string[] }>({
	kind: "tg.direct-albums",
	version: 1,
	checkpointWhen: () => false,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ albums: {}, order: [] }),
});

export const DIRECT_ALBUMS_RING_SIZE = 20;

/** The album's entry in `doc`, made (and the oldest album dropped) when it is new; `at` is set to `now`. */
export function touchAlbum(doc: { albums: Record<string, Album>; order: string[] }, group: string, now: number): Album {
	let album = doc.albums[group];
	if (album === undefined) {
		album = { at: now, parts: [], sent: [] };
		doc.albums[group] = album;
		doc.order.push(group);
		while (doc.order.length > DIRECT_ALBUMS_RING_SIZE) delete doc.albums[doc.order.shift() as string];
	}
	album.at = now;
	return doc.albums[group] as Album;
}
