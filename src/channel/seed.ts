import { posix } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { Cursor, EntryQuery, EntryRecord, Page } from "@earendil-works/pi-durable";
import type { WorkerClient } from "../plugins/workers/rpc.ts";
import { codePointCut, tail as endOf } from "../format/escape.ts";
import { errorSummary, type Logger } from "../runtime/log.ts";
import { chapterLines, leftOutFactLines, type MemoryDoc, memoryLines } from "./memory.ts";
import { type TurnData, TurnEntry } from "./turns.ts";

/**
 * The seed: what a new session of a direct topic starts from, built from what the bot keeps: the topic's memory and
 * its whole turns. The phone takes a task of at most 20,000 characters, so the newest turns go into a file on the
 * phone that the session reads first, and the memory goes in front of the user's message. Every model that answers in
 * the topic gets the same seed.
 */
export const SEED_START = "[New session for this topic.";
export const SEED_END = "[End of the seed. The user's message:]";
/** Every direct turn starts with this: the project's own files override what the bot knows. */
export const PROJECT_RULES =
	"Before you run a project's commands or change its files on the phone, read that project's AGENTS.md and " +
	"CLAUDE.md and follow them.";
/** At most about 22k tokens of the newest turns at FILE_CHARS_PER_TOKEN. */
export const SEED_TALK_CHARS = 40_000;
/**
 * At most this many turns. Measured 13/12 on 111 new sessions: the first answer opened a turn older than the 16th in
 * the file only when it searched the history anyway, and the chapters cover the older turns.
 */
export const SEED_TURNS = 16;
/**
 * The file drops its oldest turns until it is below this, so one Read takes it in (Read stops near 25k tokens). The
 * newest turn and a memory that does not fit in front of the message always stay, so a rare file is larger.
 */
export const SEED_FILE_CHARS = 40_000;
/**
 * How much of an answer the file shows, by the turn's place from the newest (0 = the newest): the newest FULL_TOOLS
 * word for word, then the start and the end (where an answer asks its question), then only the start. Measured 8/12 on
 * 40 new sessions: most of what the first answer used came from the 3 newest turns; older answers' later parts were
 * seldom used, and `pd open` gets them. Answers start with their result, so the start is the part to keep.
 */
const MIDDLE_TURNS = 6;
const MIDDLE_HEAD = 800;
const MIDDLE_TAIL = 300;
const OLDER_HEAD = 300;
/** An older turn's message: enough to recognise the question; `pd open` gets the rest. */
const OLDER_QUESTION = 400;
/** Claude Code's Read takes at most 2,000 lines at once. */
const SEED_LINES = 1_800;
/** One message or answer in the file; a longer one is cut and names its entry for `pd open`. */
const TURN_CHARS = 8_000;
/** The memory in front of the message when it fits; the phone's limit leaves the rest for the user's message. */
const INLINE_CHARS = 16_000;
/**
 * The facts' characters in front of the message: the newest and the important ones. The seed file holds the others.
 * Measured 20/12 on 172 new sessions: the first answer needed one of those others in 28 of them, and they cost about
 * 1,500 tokens. The best choice of facts by the user's message, at half the characters, kept only 42 of 73 needed ones.
 */
export const SEED_FACT_CHARS = 4_000;
/**
 * Claude Code's own start in a direct session (system prompt, tools, the folder's CLAUDE.md), measured 8/12 on 26 new
 * sessions: 21k in a folder with a short CLAUDE.md, 25k with a long one.
 */
export const START_TOKENS = 23_000;
/** The memory in front of the message: Danish markdown, measured 7/12. */
export const INLINE_CHARS_PER_TOKEN = 2;
/** The seed file as Read shows it: its line numbers make it cost more, measured 8/12 on 40 new sessions. */
export const FILE_CHARS_PER_TOKEN = 1.85;
const CHAPTERS = 3;
/** The newest turns show each tool call; older turns show one line that counts them and names the changed files. */
const FULL_TOOLS = 3;
/** The phone takes a task of at most 20,000 characters; the seed's own lines need some of it. */
const TASK_ROOM = 18_500;

/** Claude Code has no Telegram tools; the bot acts on these tags in its answer and takes them out. */
export const TELEGRAM_TAGS =
	'To send a file from the phone to this chat (an image, a PDF), put <tg-send-file path="/absolute/path">caption' +
	"</tg-send-file> on its own line in your answer; the file must be under ~/projekter or ~/repos and at most 20 MB. " +
	"To rename the topic, put <tg-rename-topic>Title</tg-rename-topic> in your answer.";

/** Why a stand-in answers: the reason in its seed. */
export const STAND_IN =
	"No Claude account has room now, so you answer in Claude Code's place in this Telegram topic. Claude Code's " +
	"session stays on the phone and goes on when an account has room again. Work on the phone with your own tools.";

export type Seed = {
	/** The file: the facts left out of `inline`, or the whole memory when it does not fit there; then the newest turns, oldest first. */
	file: string;
	/** The memory and the newest chapters, when they fit in front of the message. */
	inline?: string;
	/** Turns in the file, and the time the oldest of them ended. */
	turns: number;
	from?: number;
	/** About how many tokens a new session holds once it has read the seed. */
	tokens: number;
};

/** The conversation's entries, as a task runtime reads them. */
type Reader = {
	entries(
		query: Omit<EntryQuery, "conversationId">,
		limit: number,
		cursor: Cursor | undefined,
		context: Context,
	): Promise<Page<EntryRecord, Cursor>>;
};

/** What a seed is built from, and where its file goes. */
export type SeedSource = {
	reader: Reader;
	/** The topic's memory, and the old notebook's lines for a topic whose memory has had no update yet. */
	memory: () => Promise<{ doc?: MemoryDoc | undefined; fallback?: string | undefined }>;
	/** The topic's conversation: the seed file's name and the `pd --topic` of the lookup line. */
	topic: number;
	phone: WorkerClient;
	phoneProjects: string;
	log: Logger;
	/** The chat, for the log lines. */
	chat: number;
	context: Context;
};

/** The seed for a message of `text`: the memory goes in front of it only when both fit in the phone's limit. */
export async function seedFor(
	source: Pick<SeedSource, "reader" | "memory" | "context">,
	text: string,
): Promise<Seed | undefined> {
	return buildSeed(await source.memory(), await newestTurns(source.reader, source.context), TASK_ROOM - text.length);
}

/** Put the seed's file on the phone: its path, or undefined when the seed has no file or the put failed (logged). */
export async function writeSeed(source: SeedSource, seed: Seed): Promise<string | undefined> {
	const sizes = { turns: seed.turns, file: seed.file.length, inline: seed.inline?.length ?? 0, tokens: seed.tokens };
	source.log.info("direct_seed", { chat: source.chat, ...sizes });
	if (seed.file === "") return undefined;
	try {
		const put = await source.phone.json<{ path: string }>("put_project_file", {
			path: seedPath(source.phoneProjects, source.topic),
			content_base64: Buffer.from(seed.file).toString("base64"),
			overwrite: true,
		});
		return put.path;
	} catch (error) {
		source.log.warn("direct_seed_failed", { chat: source.chat, error: errorSummary(error) });
		return undefined;
	}
}

/**
 * `text` behind the topic's seed, with its file on the phone; undefined when the topic has no memory and no turns, or
 * `pays` says the seed costs more than it saves.
 */
export async function seeded(
	source: SeedSource,
	why: string,
	text: string,
	pays?: (seed: Seed) => boolean,
): Promise<string | undefined> {
	const seed = await seedFor(source, text);
	if (seed === undefined || (pays !== undefined && !pays(seed))) return undefined;
	return withSeed(seed, why, await writeSeed(source, seed), source.topic, text);
}

/** Where the topic's seed file is on the phone: one file per topic, written again at each new session. */
export function seedPath(phoneProjects: string, conversation: number): string {
	return posix.join(phoneProjects, "chats", ".seeds", `${conversation}.md`);
}

/**
 * The newest turns, at most SEED_TURNS, that fit in SEED_TALK_CHARS and SEED_LINES as the file shows them, oldest
 * first, with their entry ids. Imported turns have newer ids than their time: the turns are sorted by the time they ended.
 */
export async function newestTurns(reader: Reader, context: Context): Promise<{ id: number; turn: TurnData }[]> {
	const out: { id: number; turn: TurnData }[] = [];
	let chars = 0;
	let lines = 0;
	let cursor: Cursor | undefined;
	for (;;) {
		const page = await reader.entries({ order: "descending" }, 50, cursor, context);
		for (const entry of page.items) {
			if (!TurnEntry.is(entry)) continue;
			const turn = entry.data as TurnData;
			const text = seedTurnText(Number(entry.id), turn, out.length);
			const count = text.split("\n").length + 1;
			if (out.length >= SEED_TURNS) return out.sort((a, b) => a.turn.at - b.turn.at);
			if (out.length > 0 && (chars + text.length > SEED_TALK_CHARS || lines + count > SEED_LINES))
				return out.sort((a, b) => a.turn.at - b.turn.at);
			out.push({ id: Number(entry.id), turn });
			chars += text.length;
			lines += count;
		}
		if (page.next === undefined) return out.sort((a, b) => a.turn.at - b.turn.at);
		cursor = page.next;
	}
}

/**
 * One turn as the file shows it: its entry id and time, the user's message, the answer, and the tools it used: each
 * call, or with `allTools` false one line from `toolSummary`. A cut text names the command that opens the whole turn:
 * `pd open` on the phone, `history_open` for the bot.
 */
export function turnText(
	id: number,
	turn: TurnData,
	open = "pd open",
	allTools = true,
	answer?: { head: number; tail: number; question?: number },
): string {
	const head = `## #${id} · ${minuteOf(turn.at)} UTC · ${turn.model}`;
	const lines = turn.tools ?? [];
	const tools = lines.length === 0 ? [] : allTools ? ["Tools:", ...lines.map((line) => `- ${line}`)] : [toolSummary(lines)];
	const said = answer === undefined ? cut(turn.a, id, open) : shorten(turn.a, id, open, answer.head, answer.tail);
	const asked = answer?.question === undefined ? cut(turn.q, id, open) : shorten(turn.q, id, open, answer.question, 0);
	return [head, "User:", asked, "", "Answer:", said, ...tools].join("\n");
}

/** A turn as the seed file shows it, by its place from the newest turn (0 = the newest). */
export function seedTurnText(id: number, turn: TurnData, place: number): string {
	const answer =
		place < FULL_TOOLS
			? undefined
			: place < MIDDLE_TURNS
				? { head: MIDDLE_HEAD, tail: MIDDLE_TAIL }
				: { head: OLDER_HEAD, tail: 0, question: OLDER_QUESTION };
	return turnText(id, turn, "pd open", place < FULL_TOOLS, answer);
}

/** The tools that change a file: their tool line names the file. */
const CHANGES = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const EARLIER = /^… (\d+) earlier calls$/;

/** One line for a turn's tool lines: the calls per tool, most first, and the files the turn changed. */
export function toolSummary(lines: readonly string[]): string {
	const counts = new Map<string, number>();
	const changed = new Set<string>();
	let earlier = 0;
	for (const line of lines) {
		const skipped = EARLIER.exec(line);
		if (skipped !== null) {
			earlier += Number(skipped[1]);
			continue;
		}
		const colon = line.indexOf(":");
		const name = (colon < 0 ? line : line.slice(0, colon)).trim();
		counts.set(name, (counts.get(name) ?? 0) + 1);
		const file = colon < 0 ? "" : line.slice(colon + 1).trim();
		if (CHANGES.has(name) && file !== "") changed.add(file);
	}
	const each = [...counts].sort((a, b) => b[1] - a[1]).map(([name, n]) => `${name} ${n}`);
	if (earlier > 0) each.push(`${earlier} earlier`);
	return `Tools: ${each.join(", ")}${changed.size === 0 ? "" : `; changed: ${[...changed].join(", ")}`}`;
}

/**
 * The seed from the topic's memory and newest turns; undefined when the topic has neither. The memory goes in front
 * of the message when it fits in INLINE_CHARS and `room` (what the message leaves of the phone's limit), and the file
 * starts with the facts it leaves out; else the whole memory is at the top of the file.
 */
export function buildSeed(
	memory: { doc?: MemoryDoc | undefined; fallback?: string | undefined },
	turns: readonly { id: number; turn: TurnData }[],
	room = INLINE_CHARS,
): Seed | undefined {
	// A chapter that starts after the oldest whole answer only retells turns the file has word for word; older chapters
	// cover the turns whose answers the file cuts.
	const whole = newestFirst(turns).slice(0, FULL_TOOLS);
	const wholeFrom = whole.length === 0 ? undefined : Math.min(...whole.map(({ turn }) => turn.at));
	const chapters = chapterLines(memory.doc, CHAPTERS, wholeFrom);
	const knownWith = (items: string | undefined) => {
		const parts = [
			...(items === undefined ? [] : ["Memory:", items]),
			...(chapters === undefined ? [] : ["", "Recent chapters, oldest first (UTC):", chapters]),
		];
		return parts.length === 0 ? undefined : parts.join("\n");
	};
	const short = knownWith(
		memoryLines(memory.doc, { guide: true, facts: SEED_FACT_CHARS, where: "they are at the top of the seed file" }) ??
			memory.fallback,
	);
	if (short === undefined && turns.length === 0) return undefined;
	const inline = short !== undefined && short.length <= Math.min(INLINE_CHARS, room) ? short : undefined;
	const older = leftOutFactLines(memory.doc, SEED_FACT_CHARS);
	const top =
		inline === undefined
			? knownWith(memoryLines(memory.doc, { guide: true }) ?? memory.fallback)
			: older === undefined
				? undefined
				: `# Older facts from the topic's memory\n${older}`;
	// Each turn's place among the kept turns: by id, the newest first, as newestTurns read them.
	const talkOf = (kept: typeof turns) => {
		const places = new Map(newestFirst(kept).map(({ id }, place) => [id, place]));
		return kept.map(({ id, turn }) => seedTurnText(id, turn, places.get(id) ?? 0));
	};
	const fileOf = (from: number) =>
		[
			...(top === undefined ? [] : [top, ""]),
			...(from >= turns.length
				? []
				: [
						`# The topic's last ${turns.length - from} turns, oldest first`,
						"Each turn: its entry id (for `pd open <id>`), when it ended, the model, the user's message, the answer, " +
							`and the tools it used: each call in the newest ${FULL_TOOLS} turns, a count and the changed files before them. ` +
							`The newest ${Math.min(FULL_TOOLS, turns.length - from)} answers are word for word; older ones are cut ` +
							"where `… cut` says, and `pd open <id>` gives the whole turn.",
						"",
						talkOf(turns.slice(from)).join("\n\n"),
					]),
		].join("\n");
	// The oldest turns go until one Read takes the whole file in; the newest turn always stays.
	let from = 0;
	let file = fileOf(from);
	while (file.length > SEED_FILE_CHARS && from < turns.length - 1) file = fileOf(++from);
	const kept = turns.slice(from);
	return {
		file,
		...(inline === undefined ? {} : { inline }),
		turns: kept.length,
		...(kept[0] === undefined ? {} : { from: kept[0].turn.at }),
		tokens:
			START_TOKENS + Math.round(file.length / FILE_CHARS_PER_TOKEN + (inline?.length ?? 0) / INLINE_CHARS_PER_TOKEN),
	};
}

/**
 * The first message of a new session: why it is new (empty: the topic had none, or a new model or /new asked for
 * one), the file to read first, how to search the rest, the memory, and then the user's message. `path` is undefined
 * when the seed has no file.
 */
export function withSeed(seed: Seed, why: string, path: string | undefined, topic: number, text: string): string {
	const read =
		path === undefined
			? []
			: [
					`Before you answer, read ${path} with your Read tool: ` +
						(seed.turns > 0
							? `the topic's last ${seed.turns} turns${seed.from === undefined ? "" : ` (since ${minuteOf(seed.from)} UTC)`}, the newest ${Math.min(seed.turns, FULL_TOOLS)} word for word, with the tools each turn used, so you know what was read and done.`
							: seed.inline === undefined
								? "the topic's memory."
								: "older facts from the topic's memory.") +
						(seed.inline === undefined && seed.turns > 0 ? " The topic's memory is at its top." : ""),
				];
	return [
		`${SEED_START}${why === "" ? "" : ` ${why}`} The bot keeps this topic's memory and all its turns; this session ` +
			"starts from them.",
		...read,
		TELEGRAM_TAGS,
		PROJECT_RULES + " They override this seed.",
		"Rules quote the user: follow them. For anything older or not here, search the topic's history before you say " +
			`you do not know: \`pd search <words> --topic ${topic}\`, then \`pd open <id>\`.]`,
		...(seed.inline === undefined ? [] : [seed.inline]),
		SEED_END,
		text,
	].join("\n");
}

/** The turns by id, the newest first: the order newestTurns reads them in. */
function newestFirst<T extends { id: number }>(turns: readonly T[]): T[] {
	return [...turns].sort((a, b) => b.id - a.id);
}

/** The start and the end of a long text, and a line between them that names what opens the whole of it. */
function shorten(text: string, id: number, open: string, head: number, tail: number): string {
	const gone = text.length - head - tail;
	if (gone <= 0) return text;
	const start = text.slice(0, codePointCut(text, head));
	return `${start}\n… cut: ${gone} characters; ${open} ${id}${tail === 0 ? "" : `\n${endOf(text, tail)}`}`;
}

function cut(text: string, id: number, open: string): string {
	return text.length <= TURN_CHARS ? text : `${text.slice(0, TURN_CHARS)}\n… cut: ${text.length} characters; ${open} ${id}`;
}

function minuteOf(ms: number): string {
	return new Date(ms).toISOString().slice(0, 16).replace("T", " ");
}
