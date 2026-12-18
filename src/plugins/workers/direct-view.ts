import type { ChatView } from "../../channel/docs.ts";
import {
	longAnswer,
	loneStep,
	reasoningFold,
	stepsFold,
} from "../../delivery/run-view.ts";
import type { Step, Trace, TraceItem } from "../../delivery/trace.ts";
import { plainThought } from "./progress.ts";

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
		if (line.startsWith(THINKS)) reasoning.push(plainThought(line.slice(THINKS.length)));
		else if (line.startsWith(SAYS)) items.push({ kind: "text", text: line.slice(SAYS.length) });
		else if (!HIDDEN.has((line.split(":", 1)[0] ?? "").trim().toLowerCase())) items.push({ kind: "call", step: stepOf(line, index) });
	});
	return { items, reasoning };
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
	/** What the turn paid, as directSpend wrote it: the turn's and the chat's price. */
	spend?: string | undefined;
};

/** `$0,21`: two decimals, three below a cent, with a decimal comma as the user reads it; nothing is `$0`. */
function usd(amount: number): string {
	if (amount <= 0) return "$0";
	const digits = amount > 0 && amount < 0.01 ? 3 : 2;
	return `$${amount.toFixed(digits).replace(".", ",")}`;
}

/**
 * The footer's spend part, `$0,004 / $0,31`: the turn's price, then the whole chat's. A pi turn's price is its own; a
 * Claude turn's is what its tools paid per call (OpenRouter, DeepSeek), as Claude itself runs on the plan. A turn
 * that paid nothing, or whose price comes later, says `$0`, so the chat's spend is always in the footer.
 */
export function directSpend(turn: number | undefined, chat: number): string {
	// Spaces around the slash: rich Markdown reads `$0/$` as LaTeX math and drops the dollar signs.
	return `${usd(turn ?? 0)} / ${usd(chat)}`;
}

/**
 * The footer's model name: a Claude model without the provider, with the account's number after it (`claude/opus`
 * as `opus`, `claude2/opus` as `opus2`), so the footer fits one line on a phone. Other models keep their provider.
 */
export function footerModel(model: string | undefined): string | undefined {
	const claude = model === undefined ? null : /^claude(\d*)\/(.+)$/.exec(model);
	return claude === null ? model : `${claude[2]}${claude[1]}`;
}

/** The footer's parts before the spend: `opus2`, `high`, `3m21s`, `45k`, with what is known. */
function headParts(turn: DirectTurn): string[] {
	const seconds = turn.ms === undefined ? undefined : Math.round(turn.ms / 1000);
	const time = seconds === undefined ? undefined : seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m${seconds % 60}s`;
	return [
		footerModel(turn.model),
		turn.effort ?? undefined,
		time,
		// The phone gives 0 while it has no reading yet: then nothing is said.
		turn.context === undefined || turn.context <= 0 ? undefined : `${Math.max(1, Math.round(turn.context / 1000))}k`,
	].filter((part): part is string => part !== undefined && part !== "");
}

/**
 * `opus · high · 34s · 45k`: the footer up to the spend, as the sent message has it. A price that comes after
 * the answer goes in right after it.
 */
export function footerHead(turn: DirectTurn): string {
	return headParts(turn).join(" · ");
}

/** `opus · high · 34s · 45k · $0,04 / $0,31 · tool`, with what is known; `tool` as in footerLine. */
export function directFooter(turn: DirectTurn, tool?: string): string | undefined {
	const parts = [...headParts(turn), turn.spend, tool].filter((part): part is string => part !== undefined && part !== "");
	return parts.length === 0 ? undefined : `_${parts.join(" · ")}_`;
}

/**
 * The final message of a direct turn, as the bot's own answers: the reasoning fold (with /reasoning on), the answer,
 * the footer and, with /verbose full only, the steps fold; with /tidy fold on, a long answer folds its rest. HTML gets
 * the answer and the footer only: it has no folds.
 */
export function directFinal(turn: DirectTurn, view: ChatView, rich: boolean): { markdown: string } {
	const trace = traceOfLines(turn.lines);
	// Claude Code runs many calls a turn: below `full` they are noise, so the footer and the steps fold leave them out.
	const verbose = view.verbose === "full" ? "full" : "off";
	// Texts after the last call are the answer itself; the steps fold keeps the texts between calls.
	while (trace.items.at(-1)?.kind === "text") trace.items.pop();
	const body = turn.answer.trim() === "" && turn.problem === undefined ? "(empty answer)" : turn.answer.trim();
	const parts = [
		turn.problem,
		rich && view.reasoning ? reasoningFold(trace) : undefined,
		rich ? longAnswer(body, view.tidy.fold) : body,
		directFooter(turn, rich ? loneStep(trace, verbose) : undefined),
		// Last, so an open list ends the message and needs no scroll back past it.
		rich ? stepsFold(trace, verbose) : undefined,
	];
	const markdown = parts.filter((part): part is string => part !== undefined && part.trim() !== "").join("\n\n");
	return { markdown };
}
