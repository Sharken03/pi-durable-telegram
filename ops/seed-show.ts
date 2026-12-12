import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { apply, type Op } from "@earendil-works/chord/delta";
import type { Cursor, EntryRecord } from "@earendil-works/pi-durable";
import type { MemoryDoc } from "../src/channel/memory.ts";
import { type NotesDoc, notesLines } from "../src/channel/notes.ts";
import { seedFor, withSeed } from "../src/channel/seed.ts";
import { dataDirFromEnv } from "../src/config/schema.ts";

/**
 * seed-show: the first message a new session of a direct topic gets, built by the bot's own seed code from its store,
 * read-only, on the bot host. For checks such as the recall probe; it changes nothing.
 *
 *   node ops/seed-show.ts <conversation> <seed file path> < message
 *
 * prints JSON { text, file, turns, tokens }: `text` is the message behind the seed, `file` what goes in the seed file.
 */
const PAGE = 50;

/** A document's current value: its last base with the deltas after it. */
function docOf<T>(db: DatabaseSync, kind: string, conversation: number): T | undefined {
	const doc = db
		// pi-durable 1.8.0 and later (schema v3) stores the kind as plain text; older files hold it as a JSON string literal.
		.prepare("select id from documents where kind in (?, ?) and owner_id = ? and retired_at is null order by id desc")
		.get(kind, JSON.stringify(kind), conversation) as { id: number } | undefined;
	if (doc === undefined) return undefined;
	const rows = db
		.prepare("select kind, content from document_revisions where document_id = ? order by seq")
		.all(doc.id) as { kind: "base" | "delta"; content: string }[];
	let value: unknown;
	for (const row of rows) {
		const content: unknown = JSON.parse(row.content);
		value = row.kind === "base" ? content : apply(value, content as Op[]);
	}
	return value as T | undefined;
}

async function main(argv: readonly string[]): Promise<string> {
	const conversation = Number(argv[0]);
	const path = argv[1];
	if (!Number.isInteger(conversation) || path === undefined) throw new Error("usage: seed-show <conversation> <path> < message");
	const message = readFileSync(0, "utf8");
	const db = new DatabaseSync(join(dataDirFromEnv(process.env), "durable.sqlite"), { readOnly: true });
	const newest = db.prepare("select id, record from entries where conversation_id = ? and id < ? order by id desc limit ?");
	const reader = {
		// Pages of the conversation's entries, newest first, as the task runtime gives them with order descending.
		entries: async (_query: unknown, _limit: number, cursor: Cursor | undefined) => {
			const before = cursor === undefined ? Number.MAX_SAFE_INTEGER : Number(cursor);
			const rows = newest.all(conversation, before, PAGE) as { id: number; record: string }[];
			const items = rows.map((row) => ({ ...JSON.parse(row.record), id: row.id }) as EntryRecord);
			const last = rows.at(-1);
			return { items, ...(rows.length === PAGE && last !== undefined ? { next: last.id as unknown as Cursor } : {}) };
		},
	};
	const memory = async () => ({
		doc: docOf<MemoryDoc>(db, "tg.memory", conversation),
		fallback: notesLines(docOf<NotesDoc>(db, "tg.notes", conversation)),
	});
	const seed = await seedFor({ reader, memory, context: BACKGROUND_CONTEXT }, message);
	if (seed === undefined) return JSON.stringify({ text: message, file: "", turns: 0, tokens: 0 });
	const text = withSeed(seed, "", seed.file === "" ? undefined : path, conversation, message);
	return JSON.stringify({ text, file: seed.file, turns: seed.turns, tokens: seed.tokens });
}

main(process.argv.slice(2)).then(
	(out) => process.stdout.write(`${out}\n`),
	(error: unknown) => {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
		process.exitCode = 1;
	},
);
