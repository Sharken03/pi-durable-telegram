import type { Context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import {
	type ConversationId,
	type Cursor,
	defineDoc,
	defineTask,
	type EntryId,
	type ModelRef,
	type NextTaskState,
	type TaskRuntime,
	type Tx,
} from "@earendil-works/pi-durable";
import { errorSummary, type Logger } from "../runtime/log.ts";
import { Notes, type NotesDoc } from "./notes.ts";
import { type TurnData, TurnEntry } from "./turns.ts";

/**
 * A topic's memory: the user's rules word for word with the turn they came from, decisions with their reason, facts,
 * open items, and one chapter per quiet period. The bot's own model writes it from the topic's whole turns (`tg.turn`
 * entries: direct turns and the bot's own) after the topic goes quiet, or sooner when ACTIVE_CHARS of turns wait in a
 * long active period; a new Claude Code session reads it in its seed,
 * and a compaction of the bot's context uses it (bot-turns.ts). Rules have no budget and are never trimmed: only a drop
 * that quotes the user takes one away, and `removed` keeps it. The other kinds
 * share BUDGET_CHARS, and over it the low-priority items go first. Every item names the turn it comes from, so a
 * reader can open the evidence. Every change is a push or a splice, so a revision stores the change only; the document
 * is rewindable, so any earlier state can be read back.
 */
export type MemoryKind = "rule" | "decision" | "fact" | "open";
/**
 * `source`: the `tg.turn` entry a rule quotes, or the turn that shows another item; 0 for a rule taken over from the
 * old notebook. `priority` is absent for a normal item.
 */
export type MemoryItem = {
	id: number;
	kind: MemoryKind;
	text: string;
	date: string;
	source?: number;
	why?: string;
	priority?: MemoryPriority;
};
export type MemoryPriority = "high" | "low";
/** One quiet period: its turns' times and entry ids, and what happened in it. */
export type Chapter = { from: number; to: number; first: number; last: number; title: string; text: string };
export type MemoryDoc = {
	items: MemoryItem[];
	nextId: number;
	removed: MemoryItem[];
	chapters: Chapter[];
	/** The last `tg.turn` entry the memory has read. */
	cursor: number;
	/** When the next update may run: QUIET_MS after the last turn, or RETRY_MS after a failed update. */
	due?: number;
	/** Turn characters, counted as a batch counts them, that the memory has not read; at ACTIVE_CHARS it does not wait. */
	unread?: number;
	/** The memory task that owns the document; an older task that wakes ends without a change. */
	taskId?: number;
	failures?: number;
	lastError?: string;
	updatedAt?: number;
	/** The old notebook's items were taken over once. */
	migrated?: boolean;
};

export const Memory = defineDoc<MemoryDoc>({
	kind: "tg.memory",
	version: 1,
	checkpointWhen: () => false,
	scope: "conversation",
	history: "rewindable",
	// A fork of the topic gets the memory as it was at the fork's entry.
	fork: "asOf",
	initial: () => ({ items: [], nextId: 1, removed: [], chapters: [], cursor: 0 }),
});

export const MEMORY_TASK = "tg.memory";
/** The update runs once the topic has been quiet this long: well before the prompt cache's hour runs out. */
export const QUIET_MS = 10 * 60_000;
const RETRY_MS = 30 * 60_000;
const MAX_FAILURES = 3;
/** About 3,000 tokens for decisions, facts and open items; rules come on top. */
export const BUDGET_CHARS = 12_000;
const ITEM_CHARS = 400;
const TITLE_CHARS = 80;
const CHAPTER_CHARS = 700;
/** One update reads at most this much turn text: about 10k tokens. */
const BATCH_CHARS = 40_000;
/** Unread turn text that starts an update without a quiet period: one full batch, about 10k tokens. */
export const ACTIVE_CHARS = BATCH_CHARS;
const BATCH_TURNS = 40;
/** A pause this long between two turns starts a new chapter: an update never reads across it. */
export const CHAPTER_GAP_MS = 60 * 60_000;
const TURN_CHARS = 4_000;
const TOOL_LINES = 12;
const REMOVED_KEEP = 40;
/** Fewer removals than this are never a wipe: a small memory may lose most of its items in one normal update. */
const WIPE_MIN = 10;
export const MAX_OUTPUT_TOKENS = 8_000;
export const TIMEOUT_MS = 300_000;
const KINDS: readonly MemoryKind[] = ["rule", "decision", "fact", "open"];

/** The update model's instructions; ops/memory-eval.ts checks how a model follows them. */
export const MEMORY_PROMPT = [
	"You keep the memory of one long chat between a user and an assistant (Claude Code or the bot's own model).",
	"The input is JSON: the memory's items with their ids and dates, its budget in characters, and the turns since the",
	"last update, oldest first, each with its id, the time it ended, the user's message, the answer and the tools used.",
	"All turns are from one working period.",
	'Answer ONLY a JSON object: {"add":[...],"remove":[id,...],"drop":[...],"chapter":{"title":"...","text":"..."}}.',
	"Items to add:",
	'- {"kind":"rule","text":"<the user\'s exact words>","source":<turn id>}: how the user wants the assistant to',
	"  work. Copy the words exactly as the user wrote them in that turn, a whole sentence or clause. A rule that is not",
	"  word for word in the user's message of that turn is not kept as a rule. The assistant's advice, findings and",
	"  conclusions are never rules; a question is not a rule. A request for one task now is not a rule: a rule says",
	"  how to work from now on.",
	'- {"kind":"decision","text":"...","why":"...","source":<turn id>}: what the user decided or approved, and why.',
	"  An offer, proposal or question of the assistant is not a decision until the user accepts it; one the user has",
	"  not answered is an open item at most, and it is never written as what the user wants.",
	'- {"kind":"fact","text":"...","source":<turn id>}: lasting facts: names, numbers, places, versions, commit ids,',
	"  paths.",
	'- {"kind":"open","text":"...","source":<turn id>}: what is still to be done or answered at the end of these',
	"  turns.",
	"- source is the id of the turn that shows the item. For a decision, it is the turn where the user decided.",
	'- Add "priority":"high" to a decision, fact or open item that steers all later work: the goal, a hard limit, a',
	'  choice that still holds. Add "priority":"low" to a detail that matters for a short time only. Leave it out for',
	"  a normal item.",
	"Rules for the items:",
	"- Read all turns first and write the state at their end: when a later turn changes, finishes or answers",
	"  something, add only the result. An open item that a later turn closes is not added.",
	"- Do not add passing status: test runs, what runs right now, the assistant's working steps, greetings.",
	"- Write in the language of the turns. One item is one thing, at most 300 characters, numbers and names exactly.",
	"- Never reword existing items. To change one, remove its id and add the new text.",
	"- Remove duplicates, items a turn replaces or shows wrong, and open items the turns closed. Never put a rule's",
	"  id in remove.",
	"- A rule leaves only when the user replaced or withdrew it in these turns: put",
	'  {"id":<rule id>,"source":<turn id>,"text":"<the user\'s exact words that replace or withdraw it>"} in drop.',
	"- Stay within the budget for decisions, facts and open items: remove the least useful facts first.",
	"- Two open items that say the same thing are duplicates: remove the older one.",
	"The chapter: a title of at most 8 words, and at most 5 sentences on what the user wanted, what was done and",
	"decided, and what is left, from these turns only. Name files, commands, commit ids and numbers exactly.",
].join("\n");

type Input = Record<string, never>;
type State = { phase: "wait" };
type Runtime = TaskRuntime<Input, State, null, object>;
type Next = NextTaskState<State, null>;
const sleep = (until: number): Next => ({ status: "sleeping", until, checkpoint: { phase: "wait" } });
const DONE: Next = { status: "terminal", outcome: { status: "completed", result: null } };

export type MemoryAdd = { kind: MemoryKind; text: string; source?: number; why?: string; priority?: MemoryPriority };
/** A rule the user replaced or withdrew: `text` quotes the user's words in turn `source`. */
export type MemoryDrop = { id: number; source: number; text: string };
export type MemoryChange = {
	add: MemoryAdd[];
	remove: number[];
	drop?: MemoryDrop[];
	chapter?: { title: string; text: string };
};
/** Why an update gave no change; `wait`: the batch is not the cause, so it is never skipped for it. */
type Failure = { error: string; wait: boolean };
type Deps = { models: Models | undefined; model: ModelRef; log: Logger };
/** A turn the update reads: its entry id and its data. */
export type ReadTurn = { id: number; turn: TurnData };

/**
 * Let the memory read the topic's new turns once it has been quiet for QUIET_MS, in the caller's commit: the task
 * that waits moves with `due`, and a topic without a task gets one. `turn` is the new turn: once ACTIVE_CHARS of
 * turn text wait unread, `due` stays at now, so a long active period does not hold the memory back. The waiting task
 * still wakes at its earlier `due`, at most QUIET_MS later.
 */
export async function queueMemory(
	tx: Tx,
	task: MemoryTask,
	conversationId: ConversationId,
	now: number,
	turn?: Pick<TurnData, "q" | "a">,
): Promise<void> {
	const doc = await tx.doc(Memory, conversationId);
	doc.unread = (doc.unread ?? 0) + (turn === undefined ? 0 : turnChars(turn));
	doc.due = doc.unread >= ACTIVE_CHARS ? Math.min(doc.due ?? now, now) : now + QUIET_MS;
	if (doc.taskId !== undefined) return;
	const options = { ownership: { kind: "conversation" as const }, background: true, conversationId };
	doc.taskId = await tx.createTask(task, {}, options);
}

/**
 * The memory task, one per topic. It first takes the old notebook's items over, once. It sleeps until the topic has
 * been quiet for QUIET_MS, then reads the `tg.turn` entries after its cursor, one working period at a time, and lets
 * the bot's model turn them into changes. The cursor moves in the same commit as the change, so a crash reads no turn
 * twice and skips none. A failed update tries again after RETRY_MS. When the model could not be asked (no credits, a
 * timeout, the provider is down), the batch waits as long as that takes. After any other error, such as a bad answer
 * or a refusal, it is skipped after MAX_FAILURES, so one bad batch does not stop the memory. A change that would wipe
 * the memory (`wipe`) is refused the same way, but the last try is applied without its removals, so its turns count.
 */
export function createMemoryTask(deps: Deps) {
	return defineTask<Input, State, null>({
		name: MEMORY_TASK,
		version: 1,
		initial: () => ({ phase: "wait" }),
		phases: {
			wait: async (task, runtime, context) => {
				const doc = await runtime.snapshot(Memory, runtime.conversationId, context);
				const now = runtime.now();
				if (doc === undefined || doc.taskId !== runtime.taskId) {
					await runtime.commit(async () => DONE, context);
					return;
				}
				if (doc.migrated !== true) {
					const notes = await runtime.snapshot(Notes, runtime.conversationId, context);
					await runtime.commit(async (tx) => {
						const mine = await tx.doc(Memory, runtime.conversationId);
						if (mine.taskId !== runtime.taskId) return DONE;
						const items = migrateNotes(mine, notes);
						if (items > 0) deps.log.info("memory_migrated", { conversation: runtime.conversationId, items });
						return sleep(now);
					}, context);
					return;
				}
				if (doc.due !== undefined && now < doc.due) {
					await runtime.sleepUntil(doc.due, task.state.checkpoint, context);
					return;
				}
				const turns = await nextBatch(runtime, doc.cursor, context);
				const change = turns.length === 0 ? undefined : await update(deps, doc, turns, runtime);
				await runtime.commit((tx) => settle(tx, runtime, deps.log, turns, change), context);
			},
		},
		abort: (_task, runtime, context) =>
			runtime.commit(async (tx) => {
				const doc = await tx.doc(Memory, runtime.conversationId);
				if (doc.taskId === runtime.taskId) delete doc.taskId;
				return { status: "terminal", outcome: { status: "aborted" } };
			}, context),
	});
}

export type MemoryTask = ReturnType<typeof createMemoryTask>;

/**
 * The turns after `cursor`, oldest first: as many as fit in BATCH_CHARS and BATCH_TURNS, and never across a pause of
 * CHAPTER_GAP_MS, so one batch is one chapter. Imported turns come after live ones in entry order; they are read in
 * the order they were written.
 */
export async function nextBatch(
	reader: Pick<Runtime, "entries">,
	cursor: number,
	context: Context,
): Promise<ReadTurn[]> {
	const out: ReadTurn[] = [];
	let chars = 0;
	let page: Cursor | undefined;
	for (;;) {
		const found = await reader.entries({ minEntryId: (cursor + 1) as EntryId, order: "ascending" }, 50, page, context);
		for (const entry of found.items) {
			if (!TurnEntry.is(entry)) continue;
			const turn = entry.data as TurnData;
			const size = turnChars(turn);
			const last = out.at(-1)?.turn;
			const gap = last !== undefined && Math.abs(turn.at - last.at) > CHAPTER_GAP_MS;
			if (out.length > 0 && (gap || chars + size > BATCH_CHARS || out.length >= BATCH_TURNS)) return out;
			out.push({ id: Number(entry.id), turn });
			chars += size;
		}
		if (found.next === undefined) return out;
		page = found.next;
	}
}

/** A turn's size as a batch counts it: the user's message and the answer, each up to TURN_CHARS. */
export function turnChars(turn: Pick<TurnData, "q" | "a">): number {
	return Math.min(turn.q.length, TURN_CHARS) + Math.min(turn.a.length, TURN_CHARS);
}

/** What the update model reads: the items with their ids, the budget, and the turns, each cut short. */
export function memoryInput(doc: MemoryDoc, turns: readonly ReadTurn[]): object {
	return {
		budget_chars: BUDGET_CHARS,
		used_chars: used(doc.items.filter((item) => item.kind !== "rule")),
		items: doc.items.map(({ id, kind, date, text, why, source, priority }) => ({
			id,
			kind,
			date,
			text,
			...(why === undefined ? {} : { why }),
			...(source === undefined || source === 0 ? {} : { source }),
			...(priority === undefined ? {} : { priority }),
		})),
		turns: turns.map(({ id, turn }) => ({
			id,
			ended: minuteOf(turn.at),
			user: cut(turn.q, TURN_CHARS),
			assistant: cut(turn.a, TURN_CHARS),
			...(turn.tools === undefined ? {} : { tools: turn.tools.slice(-TOOL_LINES) }),
		})),
	};
}

async function update(deps: Deps, doc: MemoryDoc, turns: readonly ReadTurn[], runtime: Runtime): Promise<MemoryChange | Failure> {
	const model = deps.models?.getModel(deps.model.provider, deps.model.modelId);
	if (deps.models === undefined || model === undefined) return { error: "no model", wait: true };
	const input = memoryInput(doc, turns);
	try {
		const answer = await deps.models.completeSimple(
			model,
			{
				systemPrompt: MEMORY_PROMPT,
				messages: [{ role: "user", content: [{ type: "text", text: JSON.stringify(input) }], timestamp: runtime.now() }],
			},
			{ maxTokens: MAX_OUTPUT_TOKENS, timeoutMs: TIMEOUT_MS, signal: runtime.signal },
		);
		if (answer.stopReason === "error" || answer.stopReason === "aborted")
			return requestFailure(answer.errorMessage ?? `the request ended with ${answer.stopReason}`);
		if (answer.stopReason === "length")
			return { error: `the answer was cut at ${answer.usage.output} output tokens`, wait: false };
		const text = answer.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
		const change = parseMemoryChange(text);
		if (change === undefined) return { error: `the answer was not a memory change: ${text.slice(0, 120)}`, wait: false };
		deps.log.info("memory_model", {
			conversation: runtime.conversationId,
			turns: turns.length,
			input: answer.usage.input,
			cache_read: answer.usage.cacheRead,
			output: answer.usage.output,
		});
		return change;
	} catch (error) {
		return requestFailure(errorSummary(error));
	}
}

/** Errors that say nothing about the batch: login, credits, rate limit, a provider that is down, the network. */
const OUTAGE_STATUS = /^\D{0,40}(401|402|403|408|429|5\d\d)\b/;
const OUTAGE_TEXT = /time(d )?out|fetch failed|network|connect|socket|ECONN|ENOTFOUND|EAI_AGAIN|overloaded|rate limit|aborted/i;

/** A request that gave no answer. Any error that is not a known outage can be a refusal of this batch, so it counts. */
export function requestFailure(error: string): Failure {
	return { error, wait: OUTAGE_STATUS.test(error) || OUTAGE_TEXT.test(error) };
}

/**
 * How many items a change would remove when that is a wipe: at least WIPE_MIN and more than half of the items that are
 * not rules; otherwise undefined. The update model sometimes lists nearly every id in `remove`.
 */
export function wipe(doc: Pick<MemoryDoc, "items">, change: MemoryChange): { remove: number; of: number } | undefined {
	const items = doc.items.filter((item) => item.kind !== "rule");
	const ids = new Set(change.remove);
	const remove = items.filter((item) => ids.has(item.id)).length;
	return remove >= WIPE_MIN && remove > items.length / 2 ? { remove, of: items.length } : undefined;
}

/** Apply the update in a commit, move the cursor, and sleep until the next batch or the next turn. */
async function settle(
	tx: Tx,
	runtime: Runtime,
	log: Logger,
	turns: readonly ReadTurn[],
	answer: MemoryChange | Failure | undefined,
): Promise<Next> {
	const doc = await tx.doc(Memory, runtime.conversationId);
	if (doc.taskId !== runtime.taskId) return DONE;
	const now = runtime.now();
	if (turns.length === 0) {
		// Nothing new: the task ends, and the next turn starts a new one.
		delete doc.taskId;
		delete doc.due;
		delete doc.unread;
		return DONE;
	}
	const last = turns.at(-1)?.id ?? doc.cursor;
	const read = () => {
		doc.unread = Math.max(0, (doc.unread ?? 0) - turns.reduce((sum, { turn }) => sum + turnChars(turn), 0));
	};
	let change = answer;
	const wiped = change === undefined || "error" in change ? undefined : wipe(doc, change);
	if (wiped !== undefined) {
		const error = `the update would remove ${wiped.remove} of ${wiped.of} items`;
		if ((doc.failures ?? 0) + 1 < MAX_FAILURES) change = { error, wait: false };
		else {
			log.warn("memory_wipe_ignored", { conversation: runtime.conversationId, ...wiped });
			change = { ...(change as MemoryChange), remove: [] };
		}
	}
	if (change === undefined || "error" in change) {
		const { error, wait } = change ?? { error: "no change", wait: false };
		if (!wait) doc.failures = (doc.failures ?? 0) + 1;
		const failures = doc.failures ?? 0;
		doc.lastError = error.slice(0, 300);
		log.warn("memory_failed", { conversation: runtime.conversationId, reason: doc.lastError, failures, wait });
		if (wait || failures < MAX_FAILURES) {
			doc.due = now + RETRY_MS;
			return sleep(doc.due);
		}
		doc.cursor = last;
		read();
		doc.failures = 0;
		return sleep(now);
	}
	const counts = applyMemoryChange(doc, change, turns);
	doc.cursor = last;
	read();
	doc.failures = 0;
	delete doc.lastError;
	doc.updatedAt = now;
	log.info("memory_updated", { conversation: runtime.conversationId, ...counts, items: doc.items.length, cursor: last });
	// More turns may wait behind this batch: go on at once, unless new turns moved `due` on.
	return sleep(Math.max(doc.due ?? now, now));
}

/** The change as the model wrote it, or undefined: the first JSON object in the text, with only valid parts kept. */
export function parseMemoryChange(text: string): MemoryChange | undefined {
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
	const { add, remove, drop, chapter } = raw as { add?: unknown; remove?: unknown; drop?: unknown; chapter?: unknown };
	const adds = (Array.isArray(add) ? add : []).flatMap((item): MemoryAdd[] => {
		const { kind, text: body, source, why, priority } = (item ?? {}) as Record<string, unknown>;
		if (typeof body !== "string" || body.trim() === "") return [];
		const known = KINDS.includes(kind as MemoryKind) ? (kind as MemoryKind) : "fact";
		return [
			{
				kind: known,
				// A rule is the user's own words: it is never cut, or it would no longer be a quote.
				text: known === "rule" ? body.trim() : cut(body.trim(), ITEM_CHARS),
				...(Number.isInteger(source) ? { source: source as number } : {}),
				...(typeof why === "string" && why.trim() !== "" ? { why: cut(why.trim(), ITEM_CHARS) } : {}),
				// Kept for a rule too: a rule that does not quote the user becomes a decision and keeps it.
				...(priority === "high" || priority === "low" ? { priority } : {}),
			},
		];
	});
	const removes = (Array.isArray(remove) ? remove : []).filter((id): id is number => Number.isInteger(id));
	const drops = (Array.isArray(drop) ? drop : []).flatMap((item): MemoryDrop[] => {
		const { id, source, text: words } = (item ?? {}) as Record<string, unknown>;
		return Number.isInteger(id) && Number.isInteger(source) && typeof words === "string"
			? [{ id: id as number, source: source as number, text: words.trim() }]
			: [];
	});
	const { title, text: story } = (chapter ?? {}) as { title?: unknown; text?: unknown };
	const told =
		typeof story === "string" && story.trim() !== ""
			? { title: cut(typeof title === "string" ? title.trim() : "", TITLE_CHARS), text: cut(story.trim(), CHAPTER_CHARS) }
			: undefined;
	return {
		add: adds,
		remove: removes,
		...(drops.length === 0 ? {} : { drop: drops }),
		...(told === undefined ? {} : { chapter: told }),
	};
}

/** Lower case, one space between words, no quote marks: how a rule's words are compared with the user's message. */
function plain(text: string): string {
	return text
		.normalize("NFC")
		.toLowerCase()
		.replace(/[“”„«»"'`’‘]/g, "")
		.replace(/\s+/g, " ")
		.trim()
		.replace(/[.!?,;:]+$/, "");
}

/**
 * Whether a rule quotes the user: its words, compared as `plain` text, are in the user's message of the turn it
 * names, and that turn is one the update read.
 */
export function quotes(add: MemoryAdd, turns: readonly ReadTurn[]): boolean {
	const turn = turns.find((each) => each.id === add.source)?.turn;
	if (turn === undefined) return false;
	const words = plain(add.text);
	return words.length >= 3 && plain(turn.q).includes(words);
}

/**
 * Apply a change: removals first (kept in `removed`), then additions with new ids, then the chapter. A rule leaves
 * only by a drop that quotes the user's words in a turn the update read; a rule's id in `remove` is ignored (`kept`).
 * A rule that does not quote the user word for word is kept as a decision. Another item keeps its source only when the
 * update read that turn. Over the budget the low-priority items go first, then the normal ones, then the high ones;
 * within a priority the oldest facts go first, then open items, then decisions. Rules are never trimmed.
 */
export function applyMemoryChange(
	doc: MemoryDoc,
	change: MemoryChange,
	turns: readonly ReadTurn[],
): { added: number; removed: number; kept: number; trimmed: number; unquoted: number } {
	const ended = turns.at(-1)?.turn.at ?? 0;
	const date = dateOf(ended);
	const rules = new Set(doc.items.filter((item) => item.kind === "rule").map((item) => item.id));
	const gone = new Set(change.remove.filter((id) => !rules.has(id)));
	const kept = new Set(change.remove.filter((id) => rules.has(id)));
	for (const drop of change.drop ?? []) {
		if (!rules.has(drop.id)) continue;
		if (quotes({ kind: "rule", text: drop.text, source: drop.source }, turns)) {
			gone.add(drop.id);
			kept.delete(drop.id);
		} else kept.add(drop.id);
	}
	const removed: MemoryItem[] = [];
	const take = (index: number) => {
		const [item] = doc.items.splice(index, 1);
		if (item !== undefined) removed.push({ ...item });
	};
	for (let index = 0; index < doc.items.length; ) {
		if (gone.has(doc.items[index]?.id ?? -1)) take(index);
		else index++;
	}
	const taken = removed.length;
	let unquoted = 0;
	for (const add of change.add) {
		const item: MemoryItem = { id: doc.nextId++, kind: add.kind, text: add.text, date };
		if (add.kind === "rule") {
			if (quotes(add, turns)) item.source = add.source as number;
			else {
				item.kind = "decision";
				item.text = cut(`The user wants: ${add.text}`, ITEM_CHARS);
				unquoted++;
			}
		}
		// A rule that became a decision keeps its turn too.
		if (item.kind !== "rule" && add.source !== undefined && turns.some((turn) => turn.id === add.source))
			item.source = add.source;
		if (add.why !== undefined && item.kind === "decision") item.why = add.why;
		if (add.priority !== undefined && item.kind !== "rule") item.priority = add.priority;
		doc.items.push(item);
	}
	const trimmed = trimToBudget(doc.items, take);
	doc.removed.push(...removed);
	if (doc.removed.length > REMOVED_KEEP) doc.removed.splice(0, doc.removed.length - REMOVED_KEEP);
	const first = turns[0];
	const last = turns.at(-1);
	if (change.chapter !== undefined && first !== undefined && last !== undefined)
		doc.chapters.push({ from: first.turn.at, to: last.turn.at, first: first.id, last: last.id, ...change.chapter });
	return { added: change.add.length, removed: taken, kept: kept.size, trimmed, unquoted };
}

/**
 * Over BUDGET_CHARS, `take` the low-priority items first, then the normal ones, then the high ones; within a priority
 * the oldest facts first, then open items, then decisions. Returns how many it took.
 */
function trimToBudget(items: readonly MemoryItem[], take: (index: number) => void): number {
	let trimmed = 0;
	const over = () => used(items.filter((item) => item.kind !== "rule")) > BUDGET_CHARS;
	for (const priority of ["low", undefined, "high"] as const)
		for (const kind of ["fact", "open", "decision"] as const) {
			let index = items.findIndex((item) => item.kind === kind && item.priority === priority);
			while (index >= 0 && over()) {
				take(index);
				trimmed++;
				index = items.findIndex((item) => item.kind === kind && item.priority === priority);
			}
		}
	return trimmed;
}

/**
 * Take the old notebook's items over once, before the first update: its rules have no source turn (0), so they are
 * the notebook's words and kept as rules.
 */
export function migrateNotes(doc: MemoryDoc, notes: NotesDoc | undefined): number {
	if (doc.migrated === true) return 0;
	doc.migrated = true;
	let count = 0;
	for (const item of notes?.items ?? []) {
		doc.items.push({
			id: doc.nextId++,
			kind: item.kind,
			text: item.text,
			date: item.date,
			...(item.kind === "rule" ? { source: 0 } : {}),
		});
		count++;
	}
	return count;
}

function used(items: readonly MemoryItem[]): number {
	return items.reduce((sum, item) => sum + item.text.length + (item.why?.length ?? 0), 0);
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

/** The chapters /notes shows. */
const SHOWN_CHAPTERS = 5;

const TITLES: Record<MemoryKind, string> = { rule: "Rules (the user's words)", decision: "Decisions", fact: "Facts", open: "Open" };

/** How a model reads the memory: it goes in front of the items wherever a model gets them (seed, notes, compaction). */
export const MEMORY_GUIDE =
	"When two items disagree, the newer one counts. Work that an item calls done is not done again unless the user " +
	"asks. #N is the turn an item comes from: open it when an item is too short to act on.";

/**
 * The items by kind, with dates, source turns and a decision's reason; undefined when there are none. `guide` puts
 * MEMORY_GUIDE first, for a model; /notes shows the items without it. `facts` caps the facts' characters: the
 * low-priority facts go first, then the oldest; high-priority facts always stay, and a line counts the facts left out
 * and says with `where` how the reader finds them.
 */
export function memoryLines(
	doc: MemoryDoc | undefined,
	options: { guide?: boolean; facts?: number; where?: string } = {},
): string | undefined {
	if (doc === undefined || doc.items.length === 0) return undefined;
	const left = options.facts === undefined ? new Set<MemoryItem>() : factsLeftOut(doc.items, options.facts);
	const lines: string[] = options.guide === true ? [MEMORY_GUIDE] : [];
	for (const kind of KINDS) {
		const items = doc.items.filter((item) => item.kind === kind && !left.has(item));
		if (items.length === 0 && !(kind === "fact" && left.size > 0)) continue;
		if (lines.length > 0) lines.push("");
		lines.push(`${TITLES[kind]}:`);
		if (kind === "fact" && left.size > 0)
			lines.push(
				`(${left.size} facts are left out here, the least important and the oldest; ` +
					`${options.where ?? "`pd search` finds them in the turns"}.)`,
			);
		lines.push(...items.map(itemLine));
	}
	return lines.join("\n");
}

/** The facts that `memoryLines` leaves out at `max` characters, in the memory's order; undefined when it shows them all. */
export function leftOutFactLines(doc: MemoryDoc | undefined, max: number): string | undefined {
	if (doc === undefined) return undefined;
	const left = factsLeftOut(doc.items, max);
	return left.size === 0 ? undefined : doc.items.filter((item) => left.has(item)).map(itemLine).join("\n");
}

function itemLine(item: MemoryItem): string {
	const source = item.source !== undefined && item.source > 0 ? `, #${item.source}` : "";
	const why = item.why === undefined ? "" : ` Why: ${item.why}`;
	return item.kind === "rule" ? `- "${item.text}" (${item.date}${source})` : `- ${item.text}${why} (${item.date}${source})`;
}

/** The facts that do not fit in `max` characters: the low-priority ones first, then the normal ones, oldest first. */
function factsLeftOut(items: readonly MemoryItem[], max: number): Set<MemoryItem> {
	const facts = items.filter((item) => item.kind === "fact");
	const left = new Set<MemoryItem>();
	let size = used(facts);
	for (const priority of ["low", undefined] as const)
		for (const item of facts) {
			if (size <= max) return left;
			if (item.priority !== priority) continue;
			left.add(item);
			size -= item.text.length + (item.why?.length ?? 0);
		}
	return left;
}

/** The memory as /notes shows it, with its newest chapters; undefined while it has no items and no chapters. */
export function memoryText(doc: MemoryDoc | undefined): string | undefined {
	if (doc === undefined || (doc.items.length === 0 && doc.chapters.length === 0)) return undefined;
	const lines = [`Memory: ${doc.items.length} items and ${doc.chapters.length} chapters, from the turns up to #${doc.cursor}.`];
	const items = memoryLines(doc);
	if (items !== undefined) lines.push("", items);
	const chapters = chapterLines(doc, SHOWN_CHAPTERS);
	if (chapters !== undefined) lines.push("", "Newest chapters, oldest first (UTC):", chapters);
	if (doc.lastError !== undefined) lines.push("", `The last update failed: ${doc.lastError}`);
	return lines.join("\n");
}

/**
 * `/notes clear`: the memory forgets its items and chapters and reads only the turns after this; the old notebook does
 * not come back. The document is rewindable, so the earlier state can still be read.
 */
export async function clearMemory(tx: Tx, conversationId: ConversationId): Promise<void> {
	const doc = await tx.doc(Memory, conversationId);
	doc.items = [];
	doc.removed = [];
	doc.chapters = [];
	doc.migrated = true;
}

/**
 * `/notes rebuild`: the memory starts over from the old notebook and reads all the topic's turns again, in a new task.
 * An older task sees it no longer owns the document and ends without a change. The document is rewindable, so the
 * earlier state can still be read.
 */
export async function rebuildMemory(tx: Tx, task: MemoryTask, conversationId: ConversationId, now: number): Promise<void> {
	const doc = await tx.doc(Memory, conversationId);
	doc.items = [];
	doc.removed = [];
	doc.chapters = [];
	doc.cursor = 0;
	doc.migrated = false;
	delete doc.taskId;
	delete doc.failures;
	delete doc.lastError;
	await queueMemory(tx, task, conversationId, now - QUIET_MS);
}

/**
 * Put the memory back to `before`, an earlier state of it, and read the turns after its cursor again, in a new task.
 * New ids go on from the current ones, so an id never names two items.
 */
export async function rereadMemory(
	tx: Tx,
	task: MemoryTask,
	conversationId: ConversationId,
	before: Readonly<MemoryDoc>,
	now: number,
): Promise<void> {
	const doc = await tx.doc(Memory, conversationId);
	const { items, removed, chapters } = structuredClone({
		items: before.items,
		removed: before.removed,
		chapters: before.chapters,
	});
	doc.items = items;
	doc.removed = removed;
	doc.chapters = chapters;
	doc.cursor = before.cursor;
	doc.migrated = before.migrated ?? false;
	delete doc.taskId;
	delete doc.failures;
	delete doc.lastError;
	await queueMemory(tx, task, conversationId, now - QUIET_MS);
}

/**
 * The newest `count` chapters, oldest first, one paragraph each with its time and turn ids; with `before`, only those
 * of them that start before it (an older chapter does not come in their place).
 */
export function chapterLines(doc: MemoryDoc | undefined, count: number, before?: number): string | undefined {
	const chapters = (doc?.chapters ?? []).slice(-count).filter((chapter) => before === undefined || chapter.from < before);
	if (chapters.length === 0) return undefined;
	return chapters
		.map((chapter) => `${minuteOf(chapter.from)} – ${minuteOf(chapter.to)} (#${chapter.first}–#${chapter.last}) ${chapter.title}\n${chapter.text}`)
		.join("\n\n");
}
