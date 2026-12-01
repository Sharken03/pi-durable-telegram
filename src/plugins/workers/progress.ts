import { escapeHtml } from "../../format/escape.ts";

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
	/** The last move to the other Claude account, "claude2/opus → claude/opus: <why>", and when (seconds). */
	switched?: string | null;
	switched_at?: number | null;
	usage?: { used?: number; size?: number | null } | null;
};

/** The longest progress message; Telegram allows 4096, and the phone caps each line at 80 characters. */
export const PROGRESS_MAX_CHARS = 3500;
/** Progress lines asked from the phone and shown, per /verbose level; `off` shows no progress message. */
export const PROGRESS_LINES = { on: 8, full: 25 } as const;

const ICON: Record<string, string> = { done: "✅", idle: "✅", running: "✅", stopped: "⏹", failed: "❌", stalled: "⚠️" };

/** `4:12` for 252 seconds. */
function clock(seconds: number): string {
	const whole = Math.max(0, Math.round(seconds));
	return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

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

/** The head line: id, model, state, turns, time and context use, with what is known. */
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
		view.turns === undefined ? undefined : `${view.turns} ${view.turns === 1 ? "turn" : "turns"}`,
		view.seconds === undefined ? undefined : clock(view.seconds),
		view.usage?.used === undefined ? undefined : `${Math.round(view.usage.used / 1000)}k context`,
	];
	return parts.filter((part): part is string => part !== undefined && part !== "").join(" · ");
}

/** The phone's prefixes for a worker's thought and for its short text; the other lines are tool calls. */
const THINKS = "tænker: ";
const SAYS = "siger: ";

function noteOf(line: string): string | undefined {
	if (line.startsWith(THINKS)) return `💭 <i>${escapeHtml(line.slice(THINKS.length))}</i>`;
	if (line.startsWith(SAYS)) return `💬 ${escapeHtml(line.slice(SAYS.length))}`;
	return undefined;
}

/**
 * The one Telegram message that shows a worker's progress, as Telegram HTML: a head line, the phone's last tool lines
 * in a code block, and under it the worker's newest thought or short text, so the user can steer it in time. With
 * `full` every thought and text shows in order between the tool lines. The phone writes the lines (a tool line at most
 * 80 characters, a thought at most 240), so the bot only escapes and cuts them.
 */
export function formatProgress(worker: string, view: WorkerView, lines: readonly string[], full = false): string {
	const top = `<b>${escapeHtml(head(worker, view))}</b>`;
	const tools = lines.filter((line) => noteOf(line) === undefined).map((line) => escapeHtml(line));
	const notes = lines.flatMap((line) => noteOf(line) ?? []);
	if (full) {
		const parts = lines.map((line) => noteOf(line) ?? `<code>${escapeHtml(line)}</code>`);
		while (parts.length > 1 && top.length + parts.join("\n").length + 1 > PROGRESS_MAX_CHARS) parts.shift();
		// Whole lines are dropped, never cut, so no HTML tag is left open.
		return parts.length === 0 ? top : `${top}\n${parts.join("\n")}`;
	}
	const last = notes.at(-1);
	const tail = last === undefined ? "" : `\n${last}`;
	if (tools.length === 0) return `${top}${tail}`;
	let body = tools.join("\n");
	const room = PROGRESS_MAX_CHARS - top.length - tail.length - 12;
	while (body.length > room && body.includes("\n")) body = body.slice(body.indexOf("\n") + 1);
	return `${top}\n<pre>${body.slice(0, room)}</pre>${tail}`;
}
