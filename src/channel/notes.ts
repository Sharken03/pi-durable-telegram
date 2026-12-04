import type { Context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import {
	type ConversationId,
	defineDoc,
	defineTask,
	type ModelRef,
	type NextTaskState,
	type TaskRuntime,
	type Tx,
} from "@earendil-works/pi-durable";
import { errorSummary, type Logger } from "../runtime/log.ts";
import { TelegramApiError } from "../telegram/errors.ts";
import type { TelegramPort } from "../telegram/port.ts";
import { ChatInfo } from "./docs.ts";

/**
 * A direct topic's notebook: the rules, decisions, facts and open items worth keeping from its turns, written by the
 * bot's own model while the topic is quiet. It has a fixed size, so it never grows with the chat's age: rules have
 * their own budget inside it, and over the budget the oldest items go.
 */
export type NoteKind = "rule" | "decision" | "fact" | "open";
export type NoteItem = { id: number; kind: NoteKind; text: string; date: string };
/** A finished turn the notebook has not read yet: the user's message and the answer, cut to TURN_CHARS each. */
export type NoteTurn = { q: string; a: string; at: number };
export type NotesDoc = {
	items: NoteItem[];
	nextId: number;
	pending: NoteTurn[];
	/** The last items the notebook removed, newest last: what a wrong removal can be taken back from. */
	removed: NoteItem[];
	/** When the next update may run: QUIET_MS after the last turn, or RETRY_MS after a failed update. */
	due?: number;
	/** The notes task that owns the notebook; an older task that wakes ends without a change. */
	taskId?: number;
	/** When the owner checks that the topic still exists; set while nothing is pending. */
	checkAt?: number;
	failures?: number;
	/** Why the last update failed, until one succeeds. */
	lastError?: string;
	updatedAt?: number;
};

export const Notes = defineDoc<NotesDoc>({
	kind: "tg.notes",
	version: 1,
	checkpointWhen: () => false,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ items: [], nextId: 1, pending: [], removed: [] }),
});

export const NOTES_TASK = "tg.notes";
/** The update runs once the topic has been quiet this long: well before the prompt cache's hour runs out. */
export const QUIET_MS = 10 * 60_000;
const RETRY_MS = 30 * 60_000;
const MAX_FAILURES = 3;
/** About 3,000 tokens: the notebook's fixed size. */
export const BUDGET_CHARS = 12_000;
/** The rules' share of the budget: the other kinds always keep room, and the rules can never fill it alone. */
export const RULE_CHARS = 4_000;
const ITEM_CHARS = 400;
export const TURN_CHARS = 4_000;
const PENDING_MAX = 40;
const REMOVED_KEEP = 20;
/** Room for a whole notebook of new items (the budget is about 3,000 tokens) and the model's thinking. */
const MAX_OUTPUT_TOKENS = 8_000;
const TIMEOUT_MS = 300_000;
const KINDS: readonly NoteKind[] = ["rule", "decision", "fact", "open"];

const PROMPT = [
	"You keep the notebook of one long chat between a user and an assistant (Claude Code).",
	"The input is JSON: the notebook's items with their dates, its budget in characters, and the turns since the last",
	"update, oldest first, each with the time it ended.",
	'Answer ONLY a JSON object: {"add":[{"kind":"rule|decision|fact|open","text":"..."}],"remove":[id,...]}.',
	"- Add what will still matter later: the user's rules for how to work (quote the user's own words exactly),",
	"  decisions with their reason, lasting facts (names, numbers, places, versions, commit ids), and open items.",
	"- A rule is only what the user asked for, in the user's own words in quotes. The assistant's advice, findings",
	"  and conclusions are decisions or facts, never rules; a question from the user is not a rule.",
	"- Read all new turns first and write the state at their end: when a later turn changes, finishes or answers",
	"  something, add only the result. An open item that a later turn closes is not added.",
	"- Do not add passing status: test runs, what runs or is deployed right now, the assistant's working steps or",
	"  plans, greetings, small talk, or what the notebook already says in other words.",
	"- Write in the language of the turns. One item is one fact, at most 300 characters, numbers and names exactly",
	"  as the turns give them.",
	"- Never reword or merge existing items. To change one, remove its id and add the new text.",
	"- Remove duplicates, items a new turn replaces or shows wrong, and open items the turns have closed. A turn",
	"  older than an item's date does not replace it.",
	"- Stay within the budget: when it would be exceeded, remove the least useful facts first. Never remove a rule",
	"  the user has not replaced.",
	'- When nothing needs to change, answer {"add":[],"remove":[]}.',
].join("\n");

type Input = Record<string, never>;
type State = { phase: "wait" };
type Runtime = TaskRuntime<Input, State, null, object>;
type Next = NextTaskState<State, null>;
/** Sleep until `until` in the same commit: a running state with the same checkpoint is no progress. */
const sleep = (until: number): Next => ({ status: "sleeping", until, checkpoint: { phase: "wait" } });
const DONE: Next = { status: "terminal", outcome: { status: "completed", result: null } };
/** How often a quiet notebook checks that its topic still exists. */
const CHECK_MS = 7 * 24 * 60 * 60_000;
/** What Telegram answers for a topic that is deleted; any other error keeps the notebook. */
const TOPIC_GONE = /message thread not found|thread_id_invalid|topic_id_invalid|topic_deleted|topic not found/i;

export type NoteChange = { add: { kind: NoteKind; text: string }[]; remove: number[] };
type Deps = { models: Models | undefined; model: ModelRef; port: () => TelegramPort; log: Logger };

/**
 * Queue a finished direct turn for the notebook, in the caller's commit: the update waits until the topic has been
 * quiet for QUIET_MS. The task that waits for the update moves with `due`; a task that only checks the topic is
 * replaced by a new one, and ends when it wakes and finds it no longer owns the notebook.
 */
export async function queueNoteTurn(
	tx: Tx,
	task: NotesTask,
	conversationId: ConversationId,
	turn: { q: string; a: string },
	now: number,
): Promise<void> {
	await queueNoteTurns(tx, task, conversationId, [{ ...turn, at: now }], now + QUIET_MS);
}

/** Queue turns that ended at their own `at` and let the update run at `due`: a live turn, or a batch of old ones. */
export async function queueNoteTurns(
	tx: Tx,
	task: NotesTask,
	conversationId: ConversationId,
	turns: readonly NoteTurn[],
	due: number,
): Promise<void> {
	const doc = await tx.doc(Notes, conversationId);
	for (const turn of turns) doc.pending.push({ q: cut(turn.q, TURN_CHARS), a: cut(turn.a, TURN_CHARS), at: turn.at });
	// A bound on what waits: the oldest turns go first when updates keep failing.
	if (doc.pending.length > PENDING_MAX) doc.pending.splice(0, doc.pending.length - PENDING_MAX);
	doc.due = due;
	if (doc.taskId !== undefined && doc.checkAt === undefined) return;
	delete doc.checkAt;
	const options = { ownership: { kind: "conversation" as const }, background: true, conversationId };
	doc.taskId = await tx.createTask(task, {}, options);
}

/** Empty the notebook: `/notes clear`, and a deleted topic. The task that owns it keeps running and finds nothing. */
export async function clearNotes(tx: Tx, conversationId: ConversationId): Promise<void> {
	const doc = await tx.doc(Notes, conversationId);
	doc.items = [];
	doc.pending = [];
	doc.removed = [];
	delete doc.due;
	delete doc.failures;
}

/**
 * The notes task, one per notebook. It sleeps until the topic has been quiet for QUIET_MS, then lets the bot's model
 * turn the pending turns into notebook changes. A failed update keeps the turns and tries again after RETRY_MS, at most
 * MAX_FAILURES times. With nothing pending it checks once a week that the topic still exists: Telegram does not tell
 * the bot when a topic is deleted. A deleted topic's notebook is emptied and the task ends.
 */
export function createNotesTask(deps: Deps) {
	return defineTask<Input, State, null>({
		name: NOTES_TASK,
		version: 1,
		initial: () => ({ phase: "wait" }),
		phases: {
			wait: async (task, runtime, context) => {
				const doc = await runtime.snapshot(Notes, runtime.conversationId, context);
				const now = runtime.now();
				const owner = doc !== undefined && doc.taskId === runtime.taskId;
				const wake = !owner ? undefined : doc.pending.length > 0 ? doc.due : doc.checkAt;
				if (wake !== undefined && now < wake) {
					await runtime.sleepUntil(wake, task.state.checkpoint, context);
					return;
				}
				let step: Step = { kind: "end" };
				if (owner && doc.pending.length > 0) {
					const read = doc.pending.length;
					const last = doc.pending.at(-1)?.at ?? now;
					step = { kind: "update", read, last, change: await update(deps, doc, runtime) };
				} else if (owner) step = { kind: "check", gone: await topicGone(deps, runtime, context) };
				await runtime.commit((tx) => settle(tx, runtime, deps.log, step), context);
			},
		},
		abort: (_task, runtime, context) =>
			runtime.commit(async (tx) => {
				const doc = await tx.doc(Notes, runtime.conversationId);
				if (doc.taskId === runtime.taskId) delete doc.taskId;
				return { status: "terminal", outcome: { status: "aborted" } };
			}, context),
	});
}

export type NotesTask = ReturnType<typeof createNotesTask>;
type Step =
	| { kind: "end" }
	| { kind: "update"; read: number; last: number; change: NoteChange | string }
	| { kind: "check"; gone: boolean | undefined | "no topic" };

async function update(deps: Deps, doc: NotesDoc, runtime: Runtime): Promise<NoteChange | string> {
	const model = deps.models?.getModel(deps.model.provider, deps.model.modelId);
	if (deps.models === undefined || model === undefined) return "no model";
	const input = {
		budget_chars: BUDGET_CHARS,
		used_chars: used(doc.items),
		items: doc.items.map(({ id, kind, date, text }) => ({ id, kind, date, text })),
		new_turns: doc.pending.map(({ q, a, at }) => ({ ended: minuteOf(at), user: q, assistant: a })),
	};
	try {
		const answer = await deps.models.completeSimple(
			model,
			{
				systemPrompt: PROMPT,
				messages: [
					{ role: "user", content: [{ type: "text", text: JSON.stringify(input) }], timestamp: runtime.now() },
				],
			},
			{ maxTokens: MAX_OUTPUT_TOKENS, timeoutMs: TIMEOUT_MS, signal: runtime.signal },
		);
		if (answer.stopReason === "error" || answer.stopReason === "aborted")
			return answer.errorMessage ?? `the request ended with ${answer.stopReason}`;
		const text = answer.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
		if (answer.stopReason === "length")
			return (
				`the answer was cut at ${answer.usage.output} output tokens ` +
				`(${doc.pending.length} turns, ${doc.items.length} items)`
			);
		const change = parseChange(text);
		if (change === undefined) return `the answer was not a notebook change: ${text.slice(0, 120)}`;
		deps.log.info("notes_model", {
			conversation: runtime.conversationId,
			input: answer.usage.input,
			cache_read: answer.usage.cacheRead,
			output: answer.usage.output,
		});
		return change;
	} catch (error) {
		return errorSummary(error);
	}
}

/**
 * Whether the notebook's topic is deleted: an edit that changes nothing answers TOPIC_NOT_MODIFIED for a topic that
 * exists, and the user sees nothing. Undefined when Telegram's answer does not say (the next check asks again).
 */
async function topicGone(deps: Deps, runtime: Runtime, context: Context): Promise<boolean | undefined | "no topic"> {
	const info = await runtime.snapshot(ChatInfo, runtime.conversationId, context);
	const port = deps.port();
	if (info === undefined || info.threadId === undefined || info.threadId <= 0) return "no topic";
	if (port.renameTopic === undefined) return undefined;
	try {
		await port.renameTopic(info.chatId, info.threadId, "", runtime.signal);
		return false;
	} catch (error) {
		const gone = error instanceof TelegramApiError && error.code === 400 && TOPIC_GONE.test(error.description);
		deps.log.info("notes_topic_check", { conversation: runtime.conversationId, gone, error: errorSummary(error) });
		return gone ? true : undefined;
	}
}

/** Apply the step in a commit; a task that no longer owns the notebook ends without changing it. */
async function settle(tx: Tx, runtime: Runtime, log: Logger, step: Step): Promise<Next> {
	const doc = await tx.doc(Notes, runtime.conversationId);
	if (step.kind === "end" || doc.taskId !== runtime.taskId) return DONE;
	const now = runtime.now();
	if (step.kind === "check") {
		if (step.gone === true) {
			await clearNotes(tx, runtime.conversationId);
			delete doc.taskId;
			delete doc.checkAt;
			log.info("notes_cleared", { conversation: runtime.conversationId, reason: "topic deleted" });
			return DONE;
		}
		if (step.gone === "no topic") {
			// A chat without topics is not deleted this way: no checks; the next turn starts a new task.
			delete doc.taskId;
			delete doc.checkAt;
			return DONE;
		}
		doc.checkAt = now + CHECK_MS;
		return sleep(doc.pending.length > 0 && doc.due !== undefined ? doc.due : doc.checkAt);
	}
	const { change, read, last } = step;
	if (typeof change === "string") {
		doc.failures = (doc.failures ?? 0) + 1;
		doc.lastError = change.slice(0, 300);
		log.warn("notes_failed", { conversation: runtime.conversationId, reason: change, failures: doc.failures });
		if (doc.failures >= MAX_FAILURES) {
			doc.pending.splice(0, read);
			doc.failures = 0;
		} else doc.due = now + RETRY_MS;
	} else {
		// The date of the turns: an imported old turn keeps its own day.
		const counts = applyChange(doc, change, dateOf(last));
		doc.pending.splice(0, read);
		doc.failures = 0;
		delete doc.lastError;
		doc.updatedAt = now;
		log.info("notes_updated", { conversation: runtime.conversationId, ...counts, items: doc.items.length });
	}
	if (doc.pending.length === 0) {
		delete doc.due;
		doc.checkAt = now + CHECK_MS;
		return sleep(doc.checkAt);
	}
	// Turns that came in during the update keep their own due time.
	doc.due ??= now + QUIET_MS;
	return sleep(Math.max(doc.due, now));
}

/** The change as the model wrote it, or undefined: the first JSON object in the text, with only valid parts kept. */
export function parseChange(text: string): NoteChange | undefined {
	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	if (start < 0 || end <= start) return undefined;
	let raw: unknown;
	try {
		raw = JSON.parse(text.slice(start, end + 1));
	} catch {
		return undefined;
	}
	if (typeof raw !== "object" || raw === null) return undefined;
	const { add, remove } = raw as { add?: unknown; remove?: unknown };
	const adds = (Array.isArray(add) ? add : []).flatMap((item) => {
		const { kind, text: body } = (item ?? {}) as { kind?: unknown; text?: unknown };
		if (typeof body !== "string" || body.trim() === "") return [];
		const known = KINDS.includes(kind as NoteKind) ? (kind as NoteKind) : "fact";
		return [{ kind: known, text: cut(body.trim(), ITEM_CHARS) }];
	});
	const removes = (Array.isArray(remove) ? remove : []).filter((id): id is number => Number.isInteger(id));
	return { add: adds, remove: removes };
}

/**
 * Apply a change to the notebook: removals first (kept in `removed`), then additions with new ids. Rules over
 * RULE_CHARS lose their oldest; then, over the budget, the oldest facts go first, then open items, then decisions.
 */
export function applyChange(
	doc: NotesDoc,
	change: NoteChange,
	date: string,
): { added: number; removed: number; trimmed: number } {
	// Every change is a splice or a push on the stored arrays: the document's delta then holds only the items that
	// changed, not the whole notebook.
	const gone = new Set(change.remove);
	const removed: NoteItem[] = [];
	const take = (index: number) => {
		const [item] = doc.items.splice(index, 1);
		if (item !== undefined) removed.push({ ...item });
	};
	for (let index = 0; index < doc.items.length; ) {
		if (gone.has(doc.items[index]?.id ?? -1)) take(index);
		else index++;
	}
	for (const add of change.add) doc.items.push({ id: doc.nextId++, kind: add.kind, text: add.text, date });
	let trimmed = 0;
	while (used(doc.items.filter((item) => item.kind === "rule")) > RULE_CHARS) {
		take(doc.items.findIndex((item) => item.kind === "rule"));
		trimmed++;
	}
	for (const kind of ["fact", "open", "decision"] as const) {
		while (used(doc.items) > BUDGET_CHARS) {
			const index = doc.items.findIndex((item) => item.kind === kind);
			if (index < 0) break;
			take(index);
			trimmed++;
		}
	}
	doc.removed.push(...removed);
	if (doc.removed.length > REMOVED_KEEP) doc.removed.splice(0, doc.removed.length - REMOVED_KEEP);
	return { added: change.add.length, removed: change.remove.length, trimmed };
}

function used(items: readonly NoteItem[]): number {
	return items.reduce((sum, item) => sum + item.text.length, 0);
}

function cut(text: string, max: number): string {
	return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function minuteOf(ms: number): string {
	return new Date(ms).toISOString().slice(0, 16).replace("T", " ");
}

function dateOf(ms: number): string {
	return new Date(ms).toISOString().slice(0, 10);
}

const TITLES: Record<NoteKind, string> = { rule: "Rules", decision: "Decisions", fact: "Facts", open: "Open" };

/** The items by kind with their dates, or undefined for an empty notebook: what /notes and Claude Code read. */
export function notesLines(doc: NotesDoc | undefined): string | undefined {
	if (doc === undefined || doc.items.length === 0) return undefined;
	const lines: string[] = [];
	for (const kind of KINDS) {
		const items = doc.items.filter((item) => item.kind === kind);
		if (items.length === 0) continue;
		if (lines.length > 0) lines.push("");
		lines.push(`${TITLES[kind]}:`, ...items.map((item) => `- ${item.text} (${item.date})`));
	}
	return lines.join("\n");
}

/** The notebook as plain text for /notes: items by kind, with their dates. */
export function notesText(doc: NotesDoc | undefined): string {
	if (doc === undefined || (doc.items.length === 0 && doc.pending.length === 0))
		return (
			"The notebook is empty. It fills from Claude Code's turns in direct mode, " +
			"10 minutes after the topic goes quiet."
		);
	const lines = [`Notebook: ${doc.items.length} items, ${used(doc.items)} of ${BUDGET_CHARS} characters.`];
	const items = notesLines(doc);
	if (items !== undefined) lines.push("", items);
	if (doc.pending.length > 0) lines.push("", `${doc.pending.length} turn(s) wait for the next update.`);
	if (doc.lastError !== undefined) lines.push(`The last update failed (${doc.failures ?? 0} time(s)): ${doc.lastError}`);
	return lines.join("\n");
}
