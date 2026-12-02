import { readdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, Harness } from "@earendil-works/pi-durable";
import { errorSummary, type Logger } from "../runtime/log.ts";
import { clearNotes, Notes, type NoteTurn, type NotesTask, queueNoteTurns, TURN_CHARS } from "./notes.ts";

/** The import directory, in the bot's data directory: one `<name>.json` per topic. */
export const IMPORT_DIR = "notes-import";
/** One batch: about 10k tokens of old turns for one update. */
const BATCH_CHARS = 40_000;
const BATCH_TURNS = 30;
const POLL_MS = 5_000;

/** `replace`: empty the notebook before the first batch, to build it again from all turns. */
type ImportFile = { conversation: number; turns: NoteTurn[]; replace?: boolean };

/**
 * Feed old turns into the notebooks, so a topic's notebook also knows what was said before it existed. A file
 * `<dataDir>/notes-import/<name>.json` holds `{ conversation, turns: [{ q, a, at }], replace? }`, oldest first.
 * One batch at a time goes to the notebook; the next one waits until the notebook has read it. The file keeps only
 * the turns not queued yet, so a restart goes on where it stopped, and it is deleted when all are read. Errors are
 * logged; the file stays for the next start.
 */
export async function importNotes(
	harness: Harness,
	dataDir: string,
	task: NotesTask,
	log: Logger,
	context: Context,
): Promise<void> {
	const dir = join(dataDir, IMPORT_DIR);
	const names = await readdir(dir).catch(() => [] as string[]);
	for (const name of names.filter((each) => each.endsWith(".json")).sort()) {
		const path = join(dir, name);
		try {
			const file = parse(await readFile(path, "utf8"));
			if (file === undefined) {
				log.warn("notes_import_failed", { file: name, error: "not { conversation, turns: [{ q, a, at }] }" });
				continue;
			}
			const conversation = file.conversation as ConversationId;
			let rest = file.turns;
			log.info("notes_import", { file: name, conversation, turns: rest.length, replace: file.replace === true });
			if (file.replace === true) {
				await idle(harness, conversation, context);
				await harness.commit((tx) => clearNotes(tx, conversation), context);
				// Written without `replace`: a restart goes on with the notebook it built so far.
				await writeFile(path, JSON.stringify({ conversation: file.conversation, turns: rest }));
			}
			while (rest.length > 0) {
				await idle(harness, conversation, context);
				const count = batchSize(rest);
				const batch = rest.slice(0, count);
				await harness.commit((tx) => queueNoteTurns(tx, task, conversation, batch, Date.now()), context);
				rest = rest.slice(count);
				await writeFile(path, JSON.stringify({ conversation: file.conversation, turns: rest }));
			}
			await idle(harness, conversation, context);
			await unlink(path);
			log.info("notes_imported", { file: name, conversation });
		} catch (error) {
			if (context.abortSignal?.aborted === true) return;
			log.warn("notes_import_failed", { file: name, error: errorSummary(error) });
		}
	}
}

/** How many of the next turns fit in one batch: at least one. */
export function batchSize(turns: readonly NoteTurn[]): number {
	let chars = 0;
	let count = 0;
	for (const turn of turns.slice(0, BATCH_TURNS)) {
		chars += turn.q.length + turn.a.length;
		if (count > 0 && chars > BATCH_CHARS) break;
		count++;
	}
	return count;
}

/** Wait until the notebook has no turns waiting: the batch before is read. */
async function idle(harness: Harness, conversation: ConversationId, context: Context): Promise<void> {
	for (;;) {
		const doc = await harness.snapshot(Notes, conversation, context);
		if (doc === undefined || doc.pending.length === 0) return;
		await new Promise((resolve) => setTimeout(resolve, POLL_MS));
		if (context.abortSignal?.aborted === true) throw new Error("aborted");
	}
}

function parse(text: string): ImportFile | undefined {
	const raw = JSON.parse(text) as { conversation?: unknown; turns?: unknown };
	if (!Number.isInteger(raw.conversation) || !Array.isArray(raw.turns)) return undefined;
	const turns = raw.turns.flatMap((turn) => {
		const { q, a, at } = (turn ?? {}) as { q?: unknown; a?: unknown; at?: unknown };
		if (typeof q !== "string" || typeof a !== "string" || typeof at !== "number") return [];
		// Cut as the notebook will, so a batch counts what the model reads.
		return [{ q: q.slice(0, TURN_CHARS), a: a.slice(0, TURN_CHARS), at }];
	});
	const replace = (raw as { replace?: unknown }).replace === true;
	return { conversation: raw.conversation as number, turns, ...(replace ? { replace } : {}) };
}
