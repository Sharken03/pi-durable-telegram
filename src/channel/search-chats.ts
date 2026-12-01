import type { Context } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import {
	type ConversationId,
	defineTool,
	type Harness,
	type ToolExecutionApi,
	type ToolExecutionResult,
	type ToolRegistration,
} from "@earendil-works/pi-durable";
import { num, obj, opt, str } from "@earendil-works/pi-schema";
import { ChatInfo, ChatMap, chatKey, TopicNames } from "./docs.ts";
import { withoutTimeStamp } from "./time-stamp.ts";

/** The most entries read from one conversation per search, newest first. */
export const SEARCH_SCAN_LIMIT = 4000;
const DEFAULT_RESULTS = 8;
const MAX_RESULTS = 20;
const SNIPPET_CHARS = 320;

type Args = { query: string; limit?: number };
type Hit = { place: string; at: number; role: string; text: string; score: number };

const parameters = obj({
	query: str({ description: "Words to find, for example: keyboard k65 link. Every word is matched without case." }),
	limit: opt(num({ description: `At most this many results, newest first (default ${DEFAULT_RESULTS}, at most ${MAX_RESULTS}).` })),
});

/**
 * `search_chats` finds earlier messages in this Telegram chat's other conversations: its other topics, and the chat as it
 * was before topics. Each topic is its own conversation, so a new topic does not see what was said in another one; this
 * tool lets the agent look it up when the user refers to it.
 */
export function createSearchChatsTool(deps: { harness: () => Harness }): ToolRegistration {
	return defineTool({
		name: "search_chats",
		description:
			"Search the user's earlier messages and your answers in this chat's other topics, in the chat from before topics, " +
			"and in the part of this topic that a compaction or /new took out of your context. " +
			"Use it when the user refers to something that is not in this conversation, for example 'the product that worked best'.",
		parameters,
		replay: "safe",
		execute: (args, api, context) => searchChats(args, api, context, deps.harness()),
	}) as unknown as ToolRegistration;
}

async function searchChats(args: Args, api: ToolExecutionApi, context: Context, harness: Harness): Promise<ToolExecutionResult> {
	const terms = args.query.toLowerCase().split(/\s+/).filter((term) => term.length > 1);
	if (terms.length === 0) return { output: [{ type: "text", text: "Give at least one word of two or more characters." }], isError: true };
	const limit = Math.min(Math.max(1, Math.floor(args.limit ?? DEFAULT_RESULTS)), MAX_RESULTS);
	const places = await otherConversations(api, context, harness);
	const hits: Hit[] = [];
	for (const [id, place] of places) hits.push(...(await searchOne(harness, id, place, terms, context)));
	const older = await beforeActiveContext(harness, api.conversationId, context);
	if (older !== undefined)
		hits.push(...(await searchOne(harness, api.conversationId, "this topic, earlier", terms, context, older)));
	// Every word first; when no message has all of them, the messages with the most words.
	const best = Math.max(0, ...hits.map((hit) => hit.score));
	const shown = hits
		.filter((hit) => hit.score === best && best > 0)
		.sort((a, b) => b.at - a.at)
		.slice(0, limit);
	if (shown.length === 0)
		return { output: [{ type: "text", text: `No message in ${places.length} other conversations matches "${args.query}".` }] };
	const note = best < terms.length ? `No message has all the words; these have ${best} of ${terms.length}.\n` : "";
	const lines = shown.map((hit) => `[${hit.place} · ${clock(hit.at)} · ${hit.role}] ${hit.text}`);
	return { output: [{ type: "text", text: note + lines.join("\n\n") }] };
}

/** This chat's conversations other than the current one, each with a name the user knows. */
async function otherConversations(
	api: ToolExecutionApi,
	context: Context,
	harness: Harness,
): Promise<[ConversationId, string][]> {
	const info = await harness.snapshot(ChatInfo, api.conversationId, context);
	if (info === undefined || info.chatId === 0) return [];
	const chats = (await harness.snapshot(ChatMap, context))?.chats ?? {};
	const names = (await harness.snapshot(TopicNames, context))?.topics ?? {};
	const root = chatKey(info.chatId);
	const found: [ConversationId, string][] = [];
	for (const [key, id] of Object.entries(chats)) {
		if (id === api.conversationId || (key !== root && !key.startsWith(`${root}:`))) continue;
		const place = key === root ? "chat before topics" : `topic "${names[key]?.name ?? key.slice(root.length + 1)}"`;
		found.push([id as ConversationId, place]);
	}
	return found;
}

/**
 * The newest entry of this conversation that the model no longer sees: a compaction or `/new` left it behind, but it
 * stays in the durable history. Undefined when the whole history is still in context.
 */
async function beforeActiveContext(harness: Harness, id: ConversationId, context: Context): Promise<number | undefined> {
	const conversation = await harness.conversation(id, context);
	const active = (await conversation?.context(context))?.entries ?? [];
	if (active.length === 0) return undefined;
	const first = Math.min(...active.map((entry) => Number(entry.id)));
	return first > 1 ? first - 1 : undefined;
}

async function searchOne(
	harness: Harness,
	id: ConversationId,
	place: string,
	terms: readonly string[],
	context: Context,
	maxEntryId?: number,
): Promise<Hit[]> {
	const conversation = await harness.conversation(id, context);
	if (conversation === undefined) return [];
	const hits: Hit[] = [];
	let cursor: Parameters<typeof conversation.entries>[2];
	let read = 0;
	do {
		const query = maxEntryId === undefined ? {} : { maxEntryId: maxEntryId as never };
		const page = await conversation.entries({ order: "descending", ...query }, 200, cursor, context);
		for (const entry of page.items) {
			for (const message of entry.model ?? []) {
				const hit = match(message, terms);
				if (hit !== undefined) hits.push({ place, ...hit });
			}
		}
		read += page.items.length;
		cursor = page.next;
	} while (cursor !== undefined && read < SEARCH_SCAN_LIMIT);
	return hits;
}

function match(message: Message, terms: readonly string[]): Omit<Hit, "place"> | undefined {
	if (message.role !== "user" && message.role !== "assistant") return undefined;
	const text = textOf(message);
	if (text === "") return undefined;
	const lower = text.toLowerCase();
	const score = terms.filter((term) => lower.includes(term)).length;
	if (score === 0) return undefined;
	return { at: message.timestamp ?? 0, role: message.role === "user" ? "user" : "you", text: snippet(text, terms), score };
}

/** The visible text: a user's words without the time stamp line, an answer's text parts without reasoning or tool calls. */
function textOf(message: Message): string {
	const content = message.content as string | readonly { type: string; text?: string }[];
	const raw =
		typeof content === "string"
			? content
			: content
					.filter((part) => part.type === "text")
					.map((part) => part.text ?? "")
					.join("\n");
	return (message.role === "user" ? withoutTimeStamp(raw) : raw).trim();
}

/** About SNIPPET_CHARS characters around the first matched word. */
function snippet(text: string, terms: readonly string[]): string {
	const flat = text.replace(/\s+/g, " ");
	if (flat.length <= SNIPPET_CHARS) return flat;
	const lower = flat.toLowerCase();
	const at = Math.min(...terms.map((term) => lower.indexOf(term)).filter((index) => index >= 0));
	const start = Math.max(0, Math.min(at - SNIPPET_CHARS / 3, flat.length - SNIPPET_CHARS));
	return `${start > 0 ? "…" : ""}${flat.slice(start, start + SNIPPET_CHARS)}${start + SNIPPET_CHARS < flat.length ? "…" : ""}`;
}

function clock(ms: number): string {
	if (ms === 0) return "unknown time";
	return new Date(ms).toLocaleString("sv-SE", { timeZone: "Europe/Copenhagen" }).slice(0, 16);
}
