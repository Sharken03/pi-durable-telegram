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

/**
 * Add a turn to a stored log in place, keeping the newest LOG_TURNS: a push and a splice, so the document's delta
 * holds the new turn only, not the whole log again.
 */
export function appendTurn(holder: { log?: DirectTurn[] }, q: string, a: string): void {
	const turn = { q: cut(withoutCarry(q)), a: cut(a) };
	if (holder.log === undefined) {
		holder.log = [turn];
		return;
	}
	holder.log.push(turn);
	if (holder.log.length > LOG_TURNS) holder.log.splice(0, holder.log.length - LOG_TURNS);
}

/** A message for Claude Code without the carried-over blocks (the reset block, the bot's talk) in front of it. */
export function withoutCarry(text: string): string {
	let rest = text;
	for (const [start, end] of [
		[FALLBACK_START, FALLBACK_END],
		[BACK_START, BACK_END],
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

const FALLBACK_START = "[No Claude account has room now, so you answer in Claude Code's place in this Telegram topic.";
const FALLBACK_END = "[End of the topic so far. The user's message:]";
const BACK_START = "[While no Claude account had room,";
const BACK_END = "[End of those turns. The user's message:]";

/** The phone takes a task of at most 20,000 characters; the blocks leave room for the user's message. */
const TASK_CHARS = 18_000;

/** The block with as many of the newest turns as fit in TASK_CHARS. */
function fitTurns(turns: readonly string[], build: (turns: readonly string[]) => string): string {
	let from = 0;
	let text = build(turns);
	while (text.length > TASK_CHARS && from < turns.length) text = build(turns.slice(++from));
	return text;
}

/**
 * The first message to the next free model when no Claude account has room: the topic's notebook and last turns,
 * then the user's message. A message that already carries the notebook does not get it twice.
 */
export function withFallback(items: string | undefined, log: readonly DirectTurn[] | undefined, text: string): string {
	const turns = (log ?? []).slice(-RESET_TURNS).map((turn) => `User: ${turn.q}\nAnswer: ${turn.a}`);
	const notes = items === undefined || text.startsWith(NOTES_START) ? [] : ["The topic's notebook:", items];
	return fitTurns(turns, (kept) =>
		[
			`${FALLBACK_START} Claude Code's session stays on the phone and goes on when an account has room again. ` +
				"What you need from before is below; work on the phone with your own tools.]",
			...notes,
			...(kept.length === 0 ? [] : ["The last turns, oldest first:", ...kept]),
			FALLBACK_END,
			text,
		].join("\n"),
	);
}

/** Claude Code's message when it is back: the turns the other model answered meanwhile, then the user's message. */
export function withBack(model: string, log: readonly DirectTurn[] | undefined, count: number, text: string): string {
	const turns = count <= 0 ? [] : (log ?? []).slice(-count).map((turn) => `User: ${turn.q}\n${model}: ${turn.a}`);
	if (turns.length === 0) return text;
	return fitTurns(turns, (kept) =>
		kept.length === 0
			? text
			: [`${BACK_START} ${model} answered these turns in this topic, oldest first:]`, ...kept, BACK_END, text].join("\n"),
	);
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
 * user said long ago is still known. `items` is the notebook as lines. `session`: the topic's Claude Code transcript,
 * where the details the notebook leaves out can be looked up (a recall test found 23 of 24 old facts this way, 18
 * with the notebook alone).
 */
export function withNotes(items: string, text: string, session?: string): string {
	const command = `turns read ${session?.slice(0, 8)} --n 0 | grep -i -C2 '<word>'`;
	const lookup =
		session === undefined
			? []
			: [
					"Details that are not in the notebook are in this topic's transcript on the phone. " +
						`Before you answer that you do not know, look them up: \`${command}\`.`,
				];
	return [
		`${NOTES_START} rules, decisions, facts and open items from earlier turns, written by the bot's model while ` +
			"the topic was quiet. Rules quote the user: follow them. When it differs from what this session shows, the " +
			"session wins.]",
		items,
		...lookup,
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
