import type { Context } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import {
	AssistantEntry,
	CompactionEntry,
	CompactionTask,
	type ConversationId,
	type Cursor,
	type DocumentReader,
	defineTask,
	type EntryId,
	type EntryQuery,
	type EntryRecord,
	GenerationTask,
	type HookRegistration,
	hook,
	hookTask,
	type Page,
	UserEntry,
} from "@earendil-works/pi-durable";
import { EMPTY_NUDGE } from "../agent/empty-answer.ts";
import { finalReplyText } from "../delivery/final-text.ts";
import { originOf } from "../plugins/history/project.ts";
import type { Logger } from "../runtime/log.ts";
import { ChatInfo, ChatMap, chatKey } from "./docs.ts";
import { chapterLines, Memory, type MemoryDoc, type MemoryTask, memoryLines, queueMemory } from "./memory.ts";
import { turnText } from "./seed.ts";
import { withoutTimeStamp } from "./time-stamp.ts";
import { recordTurn, type TurnData, TurnEntry, toolLines } from "./turns.ts";

/**
 * The bot's own turns in a Telegram topic: after each run its messages, answer and tool calls become one `tg.turn`
 * entry, as a direct turn does, so the topic's memory, its seed and its history cover all of the talk. When the bot's
 * context is compacted, the memory and the turns it has not read yet stand in for the model's summary.
 */
export const BOT_TURN_TASK = "tg.bot-turn";
/** The start of a summary the memory wrote; a later compaction knows its own summary by it. */
export const SUMMARY_HEAD = "[The bot's memory of this topic stands in for the compacted turns.";
/** The summary a compaction before the memory wrote, carried on under this line. */
export const OLDER_HEAD = "[Older summary, from before the memory:]";
/** Compacted turns the memory has not read yet, word for word, at most about 11k tokens; above it the model summarizes. */
export const UNREAD_CHARS = 40_000;
const CHAPTERS = 3;
const PAGE = 50;
const SUMMARY_OPEN = "<summary>\n";
const SUMMARY_CLOSE = "\n</summary>";

type Input = { first: number; last: number };
type Reader = {
	entries(
		query: Omit<EntryQuery, "conversationId">,
		limit: number,
		cursor: Cursor | undefined,
		context: Context,
	): Promise<Page<EntryRecord, Cursor>>;
};
/** A bot turn's entry id and data. */
export type BotTurn = { id: number; turn: TurnData };
/** Who writes a compaction's summary: the memory, with the count of unread turns in it, or the model, and why. */
export type CompactionSummary =
	| { by: "memory"; summary: string; unread: number }
	| { by: "model"; why: "no memory" | "unrecorded" | "too many unread"; entry?: number };

/** Records the turn of one finished run, a child of its generation: one commit, so a crash records it once. */
export function createBotTurnTask(memory: MemoryTask) {
	return defineTask<Input, { phase: "record" }, null>({
		name: BOT_TURN_TASK,
		version: 1,
		initial: () => ({ phase: "record" }),
		phases: {
			record: async (task, runtime, context) => {
				const { first, last } = task.input;
				const turn = botTurn(await read(runtime, first, last, context), first, last, runtime.now());
				await runtime.commit(async (tx) => {
					if (turn !== undefined) {
						await recordTurn(tx, runtime.conversationId, turn);
						await queueMemory(tx, memory, runtime.conversationId, runtime.now(), turn);
					}
					return { status: "terminal", outcome: { status: "completed", result: null } };
				}, context);
			},
		},
		abort: (_task, runtime, context) =>
			runtime.commit(async () => ({ status: "terminal", outcome: { status: "aborted" } }), context),
	});
}
export type BotTurnTask = ReturnType<typeof createBotTurnTask>;

/**
 * The hooks: a run in a Telegram topic records its turn, and a compaction there takes the memory when it can. The log
 * tells for each compaction in a topic whether the memory or the model writes the summary, and why.
 */
export function botTurnHooks(task: BotTurnTask, log: Logger): HookRegistration[] {
	return [
		hook(GenerationTask, {
			afterRun: async (run, api, context) => {
				if (!(await isTopic(api, api.conversationId, context))) return undefined;
				return { tasks: [hookTask(task, { first: Number(run.first), last: Number(run.last) })] };
			},
		}),
		hook(CompactionTask, {
			beforeCompact: async (compaction, api, context) => {
				if (!(await isTopic(api, api.conversationId, context))) return undefined;
				const doc = await api.snapshot(Memory, api.conversationId, context);
				let result: CompactionSummary = { by: "model", why: "no memory" };
				if (memoryLines(doc) !== undefined) {
					// A run's turn is recorded after its last entry, so the turns of the range can lie after `firstKept`.
					const start = Number(compaction.entries[0]?.id ?? compaction.firstKept);
					const turns: BotTurn[] = [];
					for (const entry of await read(api, start, undefined, context))
						if (TurnEntry.is(entry)) turns.push({ id: Number(entry.id), turn: entry.data as TurnData });
					result = memorySummary(compaction.entries, Number(compaction.firstKept), turns, doc);
				}
				const fields =
					result.by === "memory" ? { by: result.by, unread: result.unread, chars: result.summary.length } : result;
				log.info("compaction_summary", {
					conversation: Number(api.conversationId),
					entries: compaction.entries.length,
					firstKept: Number(compaction.firstKept),
					...fields,
				});
				return result.by === "memory" ? { kind: "summary", summary: result.summary } : undefined;
			},
		}),
	];
}

/**
 * One run's turn from its entries: the user's messages without their time stamp lines, the final answer, the model
 * that wrote it and one line per tool call. A worker's report or a reminder is not the user's words: only its
 * head is in the turn, so the memory cannot quote it as a rule. Undefined for a run with neither a message nor an
 * answer.
 */
export function botTurn(entries: readonly EntryRecord[], first: number, last: number, now: number): TurnData | undefined {
	const asks: string[] = [];
	const calls: string[] = [];
	let started: number | undefined;
	let answer: Extract<Message, { role: "assistant" }> | undefined;
	for (const entry of entries) {
		const message = entry.model?.[0] as Message | undefined;
		if (message === undefined) continue;
		if (UserEntry.is(entry) && message.role === "user") {
			started ??= message.timestamp;
			const text = withoutTimeStamp(textOf(message.content)).trim();
			if (text !== "" && text !== EMPTY_NUDGE) asks.push(ownWords(text));
		} else if (AssistantEntry.is(entry) && message.role === "assistant") {
			for (const part of message.content) if (part.type === "toolCall") calls.push(callLine(part.name, part.arguments));
			answer = message;
		}
	}
	const a = finalReplyText(answer) ?? "";
	if (asks.length === 0 && a === "") return undefined;
	const tools = toolLines(calls);
	return {
		at: now,
		...(started === undefined ? {} : { started }),
		q: asks.join("\n\n"),
		a,
		model: answer === undefined ? "" : `${answer.provider}/${answer.model}`,
		...(tools.length === 0 ? {} : { tools }),
		source: "bot",
		from: first,
		to: last,
	};
}

/**
 * The summary for a compaction of `entries` (the head marker first) up to `firstKept`: the memory, the compacted turns
 * it has not read yet word for word, and the summary of a compaction from before the memory. The model summarizes
 * instead when the memory is empty, when a compacted message is in no recorded turn (a run before the bot recorded
 * turns, or one still running; `entry` is the first such message), or when the unread turns are more than UNREAD_CHARS.
 */
export function memorySummary(
	entries: readonly EntryRecord[],
	firstKept: number,
	turns: readonly BotTurn[],
	doc: MemoryDoc | undefined,
): CompactionSummary {
	const items = memoryLines(doc, { guide: true });
	if (doc === undefined || items === undefined) return { by: "model", why: "no memory" };
	const spans = turns.flatMap(({ turn }) => (turn.from === undefined || turn.to === undefined ? [] : [[turn.from, turn.to]]));
	let older: string | undefined;
	for (const [index, entry] of entries.entries()) {
		if (index === 0 && CompactionEntry.is(entry)) {
			older = olderSummary(entry);
			continue;
		}
		const id = Number(entry.id);
		// The system prompt is the bot's own; it comes back without a summary.
		if (!(entry.model ?? []).some((message) => message.role !== "system")) continue;
		if (!spans.some(([from = 0, to = 0]) => from <= id && id <= to)) return { by: "model", why: "unrecorded", entry: id };
	}
	const unread = turns.filter(({ id, turn }) => id > doc.cursor && turn.from !== undefined && turn.from < firstKept);
	const talk = unread.map(({ id, turn }) => turnText(id, turn, "history_open")).join("\n\n");
	if (talk.length > UNREAD_CHARS) return { by: "model", why: "too many unread" };
	const chapters = chapterLines(doc, CHAPTERS);
	const summary = [
		`${SUMMARY_HEAD} Its rules quote the user: follow them. For details that are not here, use history_search, ` +
			"then history_open <id>.]",
		"Memory:",
		items,
		...(chapters === undefined ? [] : ["", "Recent chapters, oldest first (UTC):", chapters]),
		...(unread.length === 0
			? []
			: ["", `The last ${unread.length} compacted turns, which the memory has not read yet, word for word:`, talk]),
		...(older === undefined ? [] : ["", OLDER_HEAD, older]),
	].join("\n");
	return { by: "memory", summary, unread: unread.length };
}

/** What a summary entry carries on: a model's whole summary, or the older part of a summary the memory wrote. */
function olderSummary(entry: EntryRecord): string | undefined {
	const message = entry.model?.[0] as Message | undefined;
	const text = message === undefined ? "" : textOf(message.content);
	const open = text.indexOf(SUMMARY_OPEN);
	const close = text.lastIndexOf(SUMMARY_CLOSE);
	const inner = (open < 0 || close < open ? text : text.slice(open + SUMMARY_OPEN.length, close)).trim();
	if (!inner.startsWith(SUMMARY_HEAD)) return inner === "" ? undefined : inner;
	const at = inner.indexOf(`\n${OLDER_HEAD}\n`);
	return at < 0 ? undefined : inner.slice(at + OLDER_HEAD.length + 2);
}

/**
 * Whether the conversation is a Telegram chat or topic itself. A helper's conversation has a copy of its chat's
 * ChatInfo, but the chat map points at the chat's own conversation; a helper's talk is its assignment, not the user's.
 */
async function isTopic(reader: DocumentReader, conversationId: ConversationId, context: Context): Promise<boolean> {
	const info = await reader.snapshot(ChatInfo, conversationId, context);
	if (info === undefined) return false;
	const map = await reader.snapshot(ChatMap, context);
	return map?.chats[chatKey(info.chatId, info.threadId)] === Number(conversationId);
}

/** All entries from `first` to `last` (or the newest), oldest first. */
async function read(reader: Reader, first: number, last: number | undefined, context: Context): Promise<EntryRecord[]> {
	const out: EntryRecord[] = [];
	const query = {
		minEntryId: first as EntryId,
		...(last === undefined ? {} : { maxEntryId: last as EntryId }),
		order: "ascending" as const,
	};
	let cursor: Cursor | undefined;
	do {
		const page = await reader.entries(query, PAGE, cursor, context);
		out.push(...page.items);
		cursor = page.next;
	} while (cursor !== undefined);
	return out;
}

/** A worker's report: `[worker <id> <state>, <time>, <directory>]` and then its log. */
const WORKER_REPORT = /^\[worker [^\]\n]*\]/u;

/** The text of a user message, or only the bracketed head of a worker's report or a reminder. */
function ownWords(text: string): string {
	const head = WORKER_REPORT.exec(text)?.[0];
	if (head !== undefined) return head;
	if (originOf(text, false) !== "reminder") return text;
	return /^\[[^\]\n]*\]/u.exec(text)?.[0] ?? text;
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part: { type?: string }) => part.type === "text")
		.map((part: { text?: string }) => part.text ?? "")
		.join("\n");
}

/** A tool call as one line, as the phone shows them: its name and its first text argument. */
function callLine(name: string, args: unknown): string {
	const value =
		args !== null && typeof args === "object" ? Object.values(args).find((each) => typeof each === "string") : args;
	if (value === undefined) return name;
	return `${name}: ${typeof value === "string" ? value : JSON.stringify(value)}`;
}
