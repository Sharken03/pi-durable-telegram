import type { Context } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { AssistantEntry, UserEntry } from "@earendil-works/pi-durable";
import { inputText } from "../delivery/answer-check.ts";
import { finalReplyText } from "../delivery/final-text.ts";
import { type EntryReader, readEntries } from "../delivery/run-entries.ts";

/**
 * What a topic carries over when it goes between direct mode and the bot's own model, so it reads as one talk: the
 * bot's model gets the last direct turns, and Claude Code gets what was said with the bot's model meanwhile.
 */

/** One direct turn: the user's message and Claude Code's answer, both cut to TURN_CHARS. */
export type DirectTurn = { q: string; a: string };

export const LOG_TURNS = 6;
const TURN_CHARS = 1500;
const CARRY_LINES = 12;
const CARRY_START = "[While direct mode was off, the user talked with the bot's own model in this topic:]";
const CARRY_END = "[The user now writes to you again:]";
const HANDBACK_START = "[Direct mode is off.";
const HANDBACK_END = "[End of direct mode. The user's new message follows.]";

function cut(text: string): string {
	const clean = text.trim();
	return clean.length <= TURN_CHARS ? clean : `${clean.slice(0, TURN_CHARS)} …`;
}

/** The log with one more turn, keeping the newest LOG_TURNS. */
export function pushTurn(log: readonly DirectTurn[] | undefined, q: string, a: string): DirectTurn[] {
	return [...(log ?? []), { q: cut(withoutCarry(q)), a: cut(a) }].slice(-LOG_TURNS);
}

/** A message for Claude Code without the carried-over blocks (the reset block, the bot's talk) in front of it. */
export function withoutCarry(text: string): string {
	let rest = text;
	for (const [start, end] of [
		[NOTES_START, NOTES_END],
		[RESET_START, RESET_END],
		[CARRY_START, CARRY_END],
	] as const) {
		if (!rest.startsWith(start)) continue;
		const at = rest.indexOf(end);
		if (at >= 0) rest = rest.slice(at + end.length).trimStart();
	}
	return rest;
}

const NOTES_START = "[The bot's notebook for this topic:";
const NOTES_END = "[End of the notebook. The user's message:]";
/** Claude Code's context fell from at least this many tokens to half or less between turns: it compacted. */
const COMPACTED_FROM = 60_000;

/**
 * Whether the session compacted between two turns: Claude Code's own summary drops older details, so the next
 * message carries the notebook.
 */
export function compacted(before: number | undefined, now: number): boolean {
	return before !== undefined && before >= COMPACTED_FROM && now <= before / 2;
}

/**
 * The message with the topic's notebook in front: once at a new session and once after a compaction, so what the
 * user said long ago is still known. `items` is the notebook as lines.
 */
export function withNotes(items: string, text: string): string {
	return [
		`${NOTES_START} rules, decisions, facts and open items from earlier turns, written by the bot's model while ` +
			"the topic was quiet. Rules quote the user: follow them. When it differs from what this session shows, the " +
			"session wins.]",
		items,
		NOTES_END,
		text,
	].join("\n");
}

const RESET_START = "[New Claude Code session.";
const RESET_END = "[The user's new message:]";
/** The turns a new session after an idle reset reads: about 3k tokens at most. */
const RESET_TURNS = 4;

/**
 * The first message of a session that the idle reset started: who the old session was, how to read it, and its last
 * turns, then the user's message.
 */
export function withReset(
	old: { session: string; idleMin: number; context: number },
	log: readonly DirectTurn[] | undefined,
	text: string,
): string {
	const turns = (log ?? []).slice(-RESET_TURNS).map((turn) => `User: ${turn.q}\nYou: ${turn.a}`);
	return [
		`${RESET_START} This topic's previous session (${old.session}) was idle for ${old.idleMin} min with ` +
			`${Math.round(old.context / 1000)}k tokens of context, so the bot started this one to save tokens. Its full ` +
			`transcript is on the phone: \`turns read ${old.session.slice(0, 8)}\` or \`turns search "<words>"\`. Read it when ` +
			"the user refers to something you do not have here. Its last turns, oldest first:]",
		...turns,
		RESET_END,
		text,
	].join("\n");
}

/** The block the bot's model reads before its next message: the last direct turns, oldest first. */
export function handbackText(model: string, log: readonly DirectTurn[]): string {
	const turns = log.map((turn) => `User: ${turn.q}\nClaude Code: ${turn.a}`).join("\n\n");
	return [
		`${HANDBACK_START} Before, the user talked straight to Claude Code (${model}) in this topic. Its last turns:]`,
		turns,
		HANDBACK_END,
	].join("\n");
}

/** Claude Code's message with what was said with the bot's model before it; the message alone when nothing was. */
export function withCarry(lines: readonly string[], text: string): string {
	if (lines.length === 0) return text;
	return [CARRY_START, ...lines, CARRY_END, text].join("\n");
}

type Scanned = { readonly id: number; readonly kind: string; readonly model?: readonly Message[] };

/** The user's messages and the bot's final answers after entry `after`, newest CARRY_LINES, each cut short. */
export async function talkSince(reader: EntryReader, after: number, context: Context): Promise<string[]> {
	const lines: string[] = [];
	await readEntries(reader, after + 1, undefined, context, (record) => {
		const entry = record as unknown as Scanned;
		const message = entry.model?.[0];
		if (entry.kind === UserEntry.kind && message?.role === "user") {
			// Claude Code wrote the handed-back turns itself: only the user's own words go back to it.
			const text = withoutHandback(inputText(message.content)).trim();
			if (text !== "") lines.push(`User: ${cut(text)}`);
		} else if (entry.kind === AssistantEntry.kind) {
			const text = finalReplyText(message);
			if (text !== undefined) lines.push(`Bot: ${cut(text)}`);
		}
	});
	return lines.slice(-CARRY_LINES);
}

/** A message for the bot's model without the handed-back direct turns in front of it. */
function withoutHandback(text: string): string {
	if (!text.startsWith(HANDBACK_START)) return text;
	const end = text.indexOf(HANDBACK_END);
	return end < 0 ? text : text.slice(end + HANDBACK_END.length).trimStart();
}
