import type { Context } from "@earendil-works/chord/context";
import { type ConversationId, defineDoc, type Harness, type TaskId, type Tx } from "@earendil-works/pi-durable";
import { errorSummary, type Logger } from "../runtime/log.ts";

/**
 * A direct topic's old notebook, read-only now: the topic's memory (memory.ts) took its items over once and reads the
 * whole turns since. /notes shows the notebook while the memory is empty, and a seed uses its lines then.
 */
export type NoteKind = "rule" | "decision" | "fact" | "open";
export type NoteItem = { id: number; kind: NoteKind; text: string; date: string };
/** A turn the old notes task had not read yet. */
export type NoteTurn = { q: string; a: string; at: number };
export type NotesDoc = {
	items: NoteItem[];
	nextId: number;
	pending: NoteTurn[];
	/** The last items the notebook removed, newest last. */
	removed: NoteItem[];
	/** Fields of the old notes task, kept in stored notebooks. */
	due?: number;
	taskId?: number;
	checkAt?: number;
	failures?: number;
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

/** The kind of the old notes task, which no longer has a definition. */
export const NOTES_TASK = "tg.notes";
/** The old notebook's size, as /notes shows it. */
export const BUDGET_CHARS = 12_000;
const KINDS: readonly NoteKind[] = ["rule", "decision", "fact", "open"];
const TITLES: Record<NoteKind, string> = { rule: "Rules", decision: "Decisions", fact: "Facts", open: "Open" };
const SCAN = 100;

/** Empty the notebook: `/notes clear`. */
export async function clearNotes(tx: Tx, conversationId: ConversationId): Promise<void> {
	const doc = await tx.doc(Notes, conversationId);
	doc.items = [];
	doc.pending = [];
	doc.removed = [];
	delete doc.due;
	delete doc.failures;
}

/**
 * End the stored tasks of the old notes task, at start. With no definition they would block the start; an abort ends
 * a task that no definition takes at once. With none left this is one scan.
 */
export async function endNotesTasks(harness: Harness, log: Logger, context: Context): Promise<void> {
	try {
		const open: TaskId[] = [];
		let cursor: Parameters<Tx["scanTasks"]>[2];
		do {
			const page = await harness.commit((tx) => tx.scanTasks({ kind: NOTES_TASK }, SCAN, cursor), context);
			for (const task of page.items) if (task.state.status !== "terminal") open.push(task.id);
			cursor = page.next;
		} while (cursor !== undefined);
		for (const id of open) await harness.abortTask(id, context);
		if (open.length > 0) log.info("notes_tasks_ended", { tasks: open.length });
	} catch (error) {
		log.warn("notes_tasks_end_failed", { error: errorSummary(error) });
	}
}

/** The items by kind with their dates, or undefined for an empty notebook: what /notes and a seed read. */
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
	const items = notesLines(doc);
	if (doc === undefined || items === undefined)
		return (
			"The notebook is empty. It fills from Claude Code's turns in direct mode, " +
			"10 minutes after the topic goes quiet."
		);
	const used = doc.items.reduce((sum, item) => sum + item.text.length, 0);
	return [`Notebook: ${doc.items.length} items, ${used} of ${BUDGET_CHARS} characters.`, "", items].join("\n");
}
