import { readdir, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { type ConversationId, defineDoc, type EntryId, type Harness } from "@earendil-works/pi-durable";
import { errorSummary, type Logger } from "../runtime/log.ts";
import { Memory, type MemoryTask, queueMemory, rereadMemory } from "./memory.ts";
import { recordTurn, type TurnData, toolLines } from "./turns.ts";

/** The import directory, in the bot's data directory: one `<name>.json` per topic. */
export const TURNS_IMPORT_DIR = "turns-import";
/** Turns per commit: one commit stays small, and a crash repeats nothing (the count moves in the same commit). */
const BATCH = 50;

/** How many turns of each import file are in the store already, by file name. */
export const TurnsImported = defineDoc<{ files: Record<string, number> }>({
	kind: "tg.turns-import",
	version: 1,
	checkpointWhen: () => false,
	scope: "session",
	initial: () => ({ files: {} }),
});

type ImportFile = { conversation: number; turns: TurnData[] };

/**
 * Keep old direct turns whole, read back from Claude Code's transcripts: a file `<dataDir>/turns-import/<name>.json`
 * holds `{ conversation, turns: [TurnData] }`, oldest first, made by `ops/turns-export.py`. Each batch of turns goes
 * into the topic's conversation as `tg.turn` entries in one commit with the count of turns done, so a restart goes on
 * where it stopped and adds no turn twice. The file is deleted when all its turns are in. Errors are logged; the file
 * stays for the next start. The topic's memory reads the turns once the import has been quiet for its wait.
 * A file `{ conversation, reread: <turn id> }` holds no turns: the topic's memory goes back to its state when that turn
 * was stored and reads the turns from there again.
 */
export async function importTurns(
	harness: Harness,
	dataDir: string,
	log: Logger,
	context: Context,
	memory?: MemoryTask,
): Promise<void> {
	const dir = join(dataDir, TURNS_IMPORT_DIR);
	const names = await readdir(dir).catch(() => [] as string[]);
	for (const name of names.filter((each) => each.endsWith(".json")).sort()) {
		const path = join(dir, name);
		try {
			const text = await readFile(path, "utf8");
			const again = parseReread(text);
			if (again !== undefined) {
				if (memory === undefined) continue;
				const id = again.conversation as ConversationId;
				const before = await harness.snapshotAsOf(Memory, id, again.reread as EntryId, context);
				if (before === undefined || before.cursor >= again.reread) {
					log.warn("memory_reread_failed", { file: name, error: "no memory from before that turn" });
					continue;
				}
				await harness.commit((tx) => rereadMemory(tx, memory, id, before, Date.now()), context);
				await unlink(path);
				log.info("memory_reread", { conversation: id, turn: again.reread, cursor: before.cursor });
				continue;
			}
			const file = parseTurns(text);
			if (file === undefined) {
				log.warn("turns_import_failed", { file: name, error: "not { conversation, turns: [{ at, q, a, model }] }" });
				continue;
			}
			const conversation = file.conversation as ConversationId;
			let done = (await harness.snapshot(TurnsImported, context))?.files[name] ?? 0;
			log.info("turns_import", { file: name, conversation, turns: file.turns.length, done });
			while (done < file.turns.length) {
				const batch = file.turns.slice(done, done + BATCH);
				const next = done + batch.length;
				await harness.commit(async (tx) => {
					for (const turn of batch) await recordTurn(tx, conversation, turn);
					(await tx.doc(TurnsImported)).files[name] = next;
					if (memory !== undefined) await queueMemory(tx, memory, conversation, Date.now());
				}, context);
				done = next;
				if (context.abortSignal?.aborted === true) return;
			}
			await unlink(path);
			log.info("turns_imported", { file: name, conversation, turns: done });
		} catch (error) {
			if (context.abortSignal?.aborted === true) return;
			log.warn("turns_import_failed", { file: name, error: errorSummary(error) });
		}
	}
}

/** The topic and the turn of a reread file; undefined for a file with turns. */
function parseReread(text: string): { conversation: number; reread: number } | undefined {
	const raw = JSON.parse(text) as { conversation?: unknown; reread?: unknown };
	if (!Number.isInteger(raw.conversation) || !Number.isInteger(raw.reread)) return undefined;
	return { conversation: raw.conversation as number, reread: raw.reread as number };
}

/** The file's valid turns, with the fields the bot keeps; undefined when it is not an import file. */
export function parseTurns(text: string): ImportFile | undefined {
	const raw = JSON.parse(text) as { conversation?: unknown; turns?: unknown };
	if (!Number.isInteger(raw.conversation) || !Array.isArray(raw.turns)) return undefined;
	const turns = raw.turns.flatMap((turn): TurnData[] => {
		const t = (turn ?? {}) as Record<string, unknown>;
		if (typeof t.at !== "number" || typeof t.q !== "string" || typeof t.a !== "string" || typeof t.model !== "string")
			return [];
		const text = (key: string) => (typeof t[key] === "string" && t[key] !== "" ? { [key]: t[key] as string } : {});
		const tools = Array.isArray(t.tools) ? t.tools.filter((line): line is string => typeof line === "string") : [];
		return [
			{
				at: t.at,
				q: t.q,
				a: t.a,
				model: t.model,
				...text("account"),
				...text("effort"),
				...text("session"),
				...(typeof t.context === "number" ? { context: t.context } : {}),
				...(tools.length === 0 ? {} : { tools: toolLines(tools) }),
				source: "import",
			},
		];
	});
	return { conversation: raw.conversation as number, turns };
}
