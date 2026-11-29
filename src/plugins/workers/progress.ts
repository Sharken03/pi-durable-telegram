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
	turn_active?: boolean;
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

/**
 * The one Telegram message that shows a worker's progress, as Telegram HTML: a head line, then the phone's last tool
 * lines in a code block. The phone writes the lines (tool and project-relative target, at most 80 characters), so the bot
 * only escapes and cuts them.
 */
export function formatProgress(worker: string, view: WorkerView, lines: readonly string[]): string {
	const top = `<b>${escapeHtml(head(worker, view))}</b>`;
	const shown = lines.map((line) => escapeHtml(line));
	if (shown.length === 0) return top;
	let body = shown.join("\n");
	while (top.length + body.length + 12 > PROGRESS_MAX_CHARS && body.includes("\n")) body = body.slice(body.indexOf("\n") + 1);
	return `${top}\n<pre>${body.slice(0, PROGRESS_MAX_CHARS - top.length - 12)}</pre>`;
}
