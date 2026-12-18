import { escapeHtml, tail } from "../../format/escape.ts";

/** A worker as home-agent's `agent_status` and `worker_progress` describe it; every field after `status` may be absent. */
export type WorkerView = {
	id?: string;
	status?: string;
	model?: string;
	cwd?: string;
	turns?: number;
	seconds?: number;
	exit?: number;
	transport?: string;
	effort?: string | null;
	session?: string | null;
	turn_active?: boolean;
	/** Background jobs the agent still runs, and the turns it started itself when one ended. */
	background?: number;
	wakes?: number;
	/** Background jobs that ended with the worker's process (Android killed it, the phone's server restarted). */
	background_lost?: number;
	/** The last move to the other Claude account, "claude2/opus → claude/opus: <why>", and when (seconds). */
	switched?: string | null;
	switched_at?: number | null;
	usage?: { used?: number; size?: number | null } | null;
	/**
	 * The ended turn's price in USD: pi's own with its tools' model calls, or what a Claude turn's tools paid
	 * OpenRouter and DeepSeek (Claude itself is on the plan). Null while the turn runs or when nothing was paid.
	 */
	turn_cost?: number | null;
	/** True while the phone still reads the ended turn's price: ask again in a moment. */
	turn_cost_pending?: boolean;
};

/** The longest progress message; Telegram allows 4096, and the phone caps each line at 80 characters. */
export const PROGRESS_MAX_CHARS = 3500;
/**
 * Progress lines asked from the phone per /verbose level; `off` shows no progress message. `on` shows thoughts
 * and texts, so it asks more lines than `full`: the tool calls between them must not push them out.
 */
export const PROGRESS_LINES = { on: 100, full: 25 } as const;
/** `on` shows at most this many of the newest thoughts and texts, and no more than this many characters of them. */
export const NOTES_MAX = 5;
export const NOTES_MAX_CHARS = 400;

const ICON: Record<string, string> = { done: "✅", idle: "✅", running: "✅", stopped: "⏹", failed: "❌", stalled: "⚠️" };

/** The last directory name of the worker's cwd: enough to tell two workers apart, without the phone's full path. */
function place(cwd: string | undefined): string | undefined {
	const name = cwd?.replace(/\/+$/, "").split("/").at(-1);
	return name === undefined || name === "" ? undefined : name;
}

/**
 * Whether a turn runs now. The phone's `turn_active` decides when it is there: just after a turn the status stays
 * `running` until the phone's next sweep (up to 15 s) sets `idle`. An older phone without the field gives the status only.
 */
export function turnActive(view: WorkerView | undefined): boolean {
	if (typeof view?.turn_active === "boolean") return view.turn_active;
	return view?.status === "running" || view?.status === "starting";
}

/** The head line: id, model, effort, place and state. Time and context are in the answer's footer. */
function head(worker: string, view: WorkerView): string {
	const status = view.status ?? "unknown";
	const active = turnActive(view);
	const parts = [
		`${active ? "⏳" : (ICON[status] ?? "•")} ${worker}`,
		view.model,
		view.effort ?? undefined,
		place(view.cwd),
		// A live worker that finished its turn is idle on the phone; for the reader its turn is done.
		active ? "working" : status === "idle" || status === "running" ? "done" : status,
	];
	return parts.filter((part): part is string => part !== undefined && part !== "").join(" · ");
}

/** The phone's prefixes for a worker's thought and for its short text; the other lines are tool calls. */
const THINKS = "tænker: ";
const SAYS = "siger: ";

/**
 * A thought without markdown bold: Codex sends its thoughts as `**Heading**`, and the thought is shown as plain
 * italics. Only stars around whole words go, so a file pattern with stars stays. The phone's cut can leave a
 * heading open at the end; its stars go too.
 */
export function plainThought(text: string): string {
	return text
		.replace(/(^|\s)\*\*(?=[^\s*/])(.+?)(?<=[^\s*/])\*\*(?=$|[\s.,:;!?)])/g, "$1$2")
		.replace(/(^|\s)\*\*(?=[^\s*/])([^*]*…)$/, "$1$2");
}

function noteOf(line: string): string | undefined {
	if (line.startsWith(THINKS)) return `💭 <i>${escapeHtml(plainThought(line.slice(THINKS.length)))}</i>`;
	if (line.startsWith(SAYS)) return `💬 ${escapeHtml(line.slice(SAYS.length))}`;
	return undefined;
}

/**
 * The one Telegram message that shows a worker's progress, as Telegram HTML: a head line and under it the worker's
 * newest thoughts and short texts, so the user can steer it in time, and its newest tool call. All tool calls show with `full`: then every
 * thought and text shows in order, and each run of tool lines between them is a code block, which clients show with
 * a copy button. The phone writes the lines (a tool line at most 80 characters, a thought at most
 * 240), so the bot only escapes and cuts them.
 */
export function formatProgress(worker: string, view: WorkerView, lines: readonly string[], full = false): string {
	const top = `<b>${escapeHtml(head(worker, view))}</b>`;
	if (full) {
		let kept = [...lines];
		let body = fullBody(kept);
		// Whole lines are dropped, never cut, so no HTML tag is left open.
		while (kept.length > 1 && top.length + body.length + 1 > PROGRESS_MAX_CHARS) body = fullBody((kept = kept.slice(1)));
		return body === "" ? top : `${top}\n${body}`;
	}
	return [top, ...newestNotes(lines), ...newestTool(lines)].join("\n");
}

/** Claude Code's own bookkeeping calls: not steps the user needs to see. */
export const HIDDEN_TOOLS: ReadonlySet<string> = new Set(["toolsearch", "todowrite", "exitplanmode"]);
/** The phone's lines that are neither notes nor tool calls: a steer, a title, an approval and a queued message. */
const NOT_TOOLS: ReadonlySet<string> = new Set(["steer", "titel", "godkendt", "næste besked"]);
const TOOL_TARGET_CHARS = 40;

/**
 * The newest tool call as one line, so the message moves between two thoughts. It says "Senest" (latest), because the
 * phone does not report when a call ends.
 */
function newestTool(lines: readonly string[]): string[] {
	for (const line of lines.toReversed()) {
		if (line.startsWith(THINKS) || line.startsWith(SAYS)) continue;
		const [raw = "", ...rest] = line.split(":");
		const name = raw.trim().replace(/^mcp__.+?__/, "");
		if (name === "" || NOT_TOOLS.has(name.toLowerCase()) || HIDDEN_TOOLS.has(name.toLowerCase())) continue;
		const target = shortTarget(name.toLowerCase(), rest.join(":").trim());
		return [`🔧 Senest: ${escapeHtml(target === "" ? name.toLowerCase() : `${name.toLowerCase()} · ${target}`)}`];
	}
	return [];
}

/** What a tool works on, in a few words: a file's name, a command's program, or the start of anything else. */
function shortTarget(name: string, target: string): string {
	if (name === "bash") return programOf(target);
	const short = /^(read|write|edit|multiedit|notebookedit)$/.test(name) ? (target.split("/").at(-1) ?? target) : target;
	return short.length > TOOL_TARGET_CHARS ? `${short.slice(0, TOOL_TARGET_CHARS - 1)}…` : short;
}

/** `cd a && X=1 rg foo | head` → `rg`: the first program, after directory changes and variables. The arguments stay out. */
function programOf(command: string): string {
	for (const part of command.split(/&&|\|\||[;|\n]/)) {
		const word = part.trim().split(/\s+/).find((each) => !/^\w+=/.test(each)) ?? "";
		if (word !== "cd" && /^[\w./~-]+$/.test(word)) return word.split("/").at(-1) ?? "";
	}
	return "";
}

/**
 * The newest thoughts and texts, oldest first: whole notes within NOTES_MAX and NOTES_MAX_CHARS, so Codex's short
 * headings show as a list and Claude's long thoughts do not fill the screen. The newest one always shows.
 */
function newestNotes(lines: readonly string[]): string[] {
	const notes: string[] = [];
	let chars = 0;
	for (const line of lines.toReversed()) {
		const note = noteOf(line);
		if (note === undefined) continue;
		chars += line.length;
		if (notes.length === NOTES_MAX || (notes.length > 0 && chars > NOTES_MAX_CHARS)) break;
		notes.unshift(note);
	}
	return notes;
}

/** `full` lines: notes as they are, and each run of tool lines between them as one code block. */
function fullBody(lines: readonly string[]): string {
	const parts: string[] = [];
	let run: string[] = [];
	const flush = () => {
		if (run.length > 0) parts.push(`<pre>${run.join("\n")}</pre>`);
		run = [];
	};
	for (const line of lines) {
		const note = noteOf(line);
		if (note === undefined) run.push(escapeHtml(line));
		else {
			flush();
			parts.push(note);
		}
	}
	flush();
	return parts.join("\n");
}

/** The answer text in a progress message: the end of what is being written, so the reader sees it before the turn ends. */
export const ANSWER_SO_FAR_CHARS = 1_500;

/**
 * `text` with the end of the answer being written under it, as plain text: at most ANSWER_SO_FAR_CHARS, and never past
 * PROGRESS_MAX_CHARS. A cut start shows "…". Nothing is added for empty text.
 */
export function withAnswerSoFar(text: string, partial: string): string {
	const said = partial.trim();
	if (said === "") return text;
	// "\n\n" and "…" also take room.
	const room = Math.min(ANSWER_SO_FAR_CHARS, PROGRESS_MAX_CHARS - text.length - 3);
	if (room < 100) return text;
	// Escaping makes the text longer, so the end is cut until its escaped form fits.
	let take = Math.min(said.length, room);
	let shown = escapeHtml(tail(said, take));
	while (shown.length > room && take > 50) shown = escapeHtml(tail(said, (take -= 50)));
	if (shown.length > room) return text;
	return `${text}\n\n${take < said.length ? "…" : ""}${shown}`;
}
