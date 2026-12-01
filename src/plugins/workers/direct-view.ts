import type { ChatView, Verbose } from "../../channel/docs.ts";
import { draftMarkdown } from "../../format/rich.ts";
import {
	draftStatus,
	longAnswer,
	loneStep,
	type OutDocument,
	reasoningFold,
	stepsFold,
} from "../../delivery/run-view.ts";
import type { Step, Trace, TraceItem } from "../../delivery/trace.ts";

/** The phone's prefixes for a worker's thought and its short text; every other line is a tool call. */
const THINKS = "tænker: ";
const SAYS = "siger: ";

/** Claude Code's tool names as the bot's own, so the lines group and read as in the bot's runs. */
const NAMES: Record<string, { name: string; key?: string }> = {
	read: { name: "read", key: "path" },
	write: { name: "write", key: "path" },
	edit: { name: "edit", key: "path" },
	multiedit: { name: "edit", key: "path" },
	notebookedit: { name: "edit", key: "path" },
	grep: { name: "grep", key: "pattern" },
	glob: { name: "glob", key: "pattern" },
	bash: { name: "bash", key: "command" },
	webfetch: { name: "fetch_content", key: "url" },
	websearch: { name: "web_search" },
};

/** Claude Code's own bookkeeping calls: not steps the user needs to see. */
const HIDDEN = new Set(["toolsearch", "todowrite", "exitplanmode"]);

/** One phone line (`Read: src/a.ts`) as a settled call. */
function stepOf(line: string, index: number): Step {
	const cut = line.indexOf(":");
	const raw = cut < 0 ? line.trim() : line.slice(0, cut).trim();
	const target = cut < 0 ? "" : line.slice(cut + 1).trim();
	const known = NAMES[raw.toLowerCase()];
	const name = known?.name ?? raw.replace(/^mcp__.+?__/, "");
	const key = known === undefined ? (target === "" ? undefined : "input") : known.key;
	return { id: `p${index}`, name, args: key === undefined || target === "" ? {} : { [key]: target }, status: "ok" };
}

/**
 * The phone's progress lines of one turn as a trace: tool calls and the texts between them in order, thoughts as
 * reasoning. The phone cuts a thought or a text to 240 characters.
 */
export function traceOfLines(lines: readonly string[]): Trace {
	const items: TraceItem[] = [];
	const reasoning: string[] = [];
	lines.forEach((line, index) => {
		if (line.startsWith(THINKS)) reasoning.push(line.slice(THINKS.length));
		else if (line.startsWith(SAYS)) items.push({ kind: "text", text: line.slice(SAYS.length) });
		else if (!HIDDEN.has((line.split(":", 1)[0] ?? "").trim().toLowerCase())) items.push({ kind: "call", step: stepOf(line, index) });
	});
	return { items, reasoning };
}

/** The live draft of a turn: its steps so far as the bot's runs show them, then the text being written now. */
export function directDraft(lines: readonly string[], partial: string, verbose: Verbose): string {
	const trace = traceOfLines(lines);
	// The text being written is shown under the steps; its finished copy is the last text line, so it is not repeated.
	if (partial.trim() === "" && trace.items.at(-1)?.kind === "text") trace.items.pop();
	const status = draftStatus(trace, undefined, verbose, true);
	const text = partial.trim();
	return draftMarkdown([status, text].filter((part) => part !== "").join("\n\n"));
}

export type DirectTurn = {
	answer: string;
	lines: readonly string[];
	/** A line said above the answer when the turn did not end normally. */
	problem?: string | undefined;
	model?: string | undefined;
	effort?: string | null | undefined;
	ms?: number | undefined;
	/** Context in use after the turn, in tokens. */
	context?: number | undefined;
};

/** `claude/opus · high · 34s · 45k context · tool`, with what is known; `tool` as in footerLine. */
export function directFooter(turn: DirectTurn, tool?: string): string | undefined {
	const seconds = turn.ms === undefined ? undefined : Math.round(turn.ms / 1000);
	const time = seconds === undefined ? undefined : seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
	const parts = [
		turn.model,
		turn.effort ?? undefined,
		time,
		// The phone gives 0 while it has no reading yet: then nothing is said.
		turn.context === undefined || turn.context <= 0 ? undefined : `${Math.max(1, Math.round(turn.context / 1000))}k context`,
		tool,
	].filter((part): part is string => part !== undefined && part !== "");
	return parts.length === 0 ? undefined : `_${parts.join(" · ")}_`;
}

/**
 * The final message of a direct turn, as the bot's own answers: the reasoning fold (with /reasoning on), the answer,
 * the footer and the steps fold; a long answer is cut and goes out whole as answer.md. HTML gets the answer and the
 * footer only: it has no folds.
 */
export function directFinal(turn: DirectTurn, view: ChatView, rich: boolean): { markdown: string; document?: OutDocument } {
	const trace = traceOfLines(turn.lines);
	// Texts after the last call are the answer itself; the steps fold keeps the texts between calls.
	while (trace.items.at(-1)?.kind === "text") trace.items.pop();
	const body = turn.answer.trim() === "" && turn.problem === undefined ? "(empty answer)" : turn.answer.trim();
	const long = rich ? longAnswer(body) : { text: body };
	const parts = [
		turn.problem,
		rich && view.reasoning ? reasoningFold(trace) : undefined,
		long.text,
		directFooter(turn, rich ? loneStep(trace, view.verbose) : undefined),
		// Last, so an open list ends the message and needs no scroll back past it.
		rich ? stepsFold(trace, view.verbose) : undefined,
	];
	const markdown = parts.filter((part): part is string => part !== undefined && part.trim() !== "").join("\n\n");
	return { markdown, ...(long.document === undefined ? {} : { document: long.document }) };
}
