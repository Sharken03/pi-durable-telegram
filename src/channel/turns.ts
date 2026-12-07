import type { ConversationId, Tx } from "@earendil-works/pi-durable";
import { defineEntry } from "@earendil-works/pi-durable";

/**
 * One finished turn, kept whole in the topic's conversation: the user's message, the answer and what the turn ran.
 * The entry has no `model` messages, so the bot's own model never reads it; the topic's memory, the history index and
 * the seed of a new Claude Code session read it. `source` "live": a direct turn; "import": a turn read back from an old
 * Claude Code transcript; "bot": a run of the bot's own model (bot-turns.ts).
 */
export type TurnData = {
	/** When the turn ended, ms. */
	at: number;
	/** When the bot sent the message, ms; absent for an imported turn. */
	started?: number;
	q: string;
	a: string;
	model: string;
	account?: string;
	effort?: string;
	session?: string;
	worker?: string;
	/** Claude Code's context after the turn, in tokens. */
	context?: number;
	/** One short line per tool call, as the phone shows them: `Read: src/a.ts`. */
	tools?: string[];
	source?: "live" | "import" | "bot";
	/** A bot turn's run: its first and last entry, whose messages the turn holds. */
	from?: number;
	to?: number;
};

export const TurnEntry = defineEntry<TurnData>("tg.turn");

/** A turn keeps at most this many tool lines, each at most TOOL_CHARS: about 2,000 tokens at most. */
export const TOOL_LINES = 60;
export const TOOL_CHARS = 160;

/** The phone's prefixes for a worker's thought and its short text; every other progress line is a tool call. */
const NOT_TOOLS = ["tænker: ", "siger: "];
/** Claude Code's own bookkeeping calls. */
const HIDDEN = new Set(["toolsearch", "todowrite", "exitplanmode"]);

/** The tool lines of a turn's progress lines: calls only, each cut short, the newest TOOL_LINES. */
export function toolLines(lines: readonly string[]): string[] {
	const calls = lines.filter((line) => {
		if (NOT_TOOLS.some((prefix) => line.startsWith(prefix))) return false;
		return !HIDDEN.has((line.split(":", 1)[0] ?? "").trim().toLowerCase());
	});
	const kept = calls.length <= TOOL_LINES ? calls : [`… ${calls.length - TOOL_LINES} earlier calls`, ...calls.slice(-TOOL_LINES)];
	return kept.map((line) => {
		const one = line.replace(/\s+/g, " ").trim();
		return one.length <= TOOL_CHARS ? one : `${one.slice(0, TOOL_CHARS - 1)}…`;
	});
}

/** Append a finished turn to the topic's conversation, in the caller's commit; the entry's id. */
export async function recordTurn(tx: Tx, conversationId: ConversationId, data: TurnData): Promise<number> {
	return Number((await tx.appendEntry(TurnEntry, conversationId, { data })).id);
}
