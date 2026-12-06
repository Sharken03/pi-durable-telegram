import { basename, normalize } from "node:path";
import type { JsonValue } from "@earendil-works/chord/json";
import type { ChatView, DiffFile, Verbose } from "../channel/docs.ts";
import { codePointCut, escapeHtml, truncate } from "../format/escape.ts";
import { closesFence, type FenceOpener, parseFenceOpener } from "../format/fence.ts";
import { stripButtons } from "../format/rich.ts";
import { formatDuration } from "../status/format-status.ts";
import { SEND_FILE_TOOL } from "../telegram/send-file.ts";
import { type CompactLine, compactLines, groupOf, shortName, shortPaths } from "./compact.ts";
import { toolHint } from "./hints.ts";
import { type Step, stepsOf, type Trace } from "./trace.ts";

/** Lines a draft shows (calls and the agent's texts between them); older ones are counted in one "+N earlier" line. */
export const DRAFT_LINES = 8;
/** With /tidy fold on, an answer of at least this many characters shows its start and folds the rest. */
export const FOLD_FROM = 1200;
/** The visible start of a folded answer is at most this many characters. */
const FOLD_START_MAX = 600;
/** A longer answer is not folded: one fold must fit in one rich message (`RICH_LIMITS`). */
const FOLD_MAX = 25_000;
const REASONING_MAX = 4000;
const STEPS_MAX = 10_000;
const CHANGES_MAX = 10_000;
/** The changes fold shows this many lines of a file's diff; the Full diff button under the answer sends the rest. */
export const DIFF_LINES_INLINE = 60;
/** Data of the Full diff buttons: `ork:diff:<n>` sends the n-th kept diff, `ork:diff:all` all of them in one file. */
export const DIFF_DATA = "ork:diff:";
/** At most this many Full diff buttons, one per file; more files with long diffs share one button. */
const DIFF_BUTTONS = 3;
/** The diffs kept for the buttons of one answer stay under this many characters. */
const DIFFS_KEPT_MAX = 512 * 1024;
const MINUS = "−";
const ROW = /<tg-button-row\b[^>]*>[\s\S]*?<\/tg-button-row>/gi;

export type OutDocument = { readonly name: string; readonly text: string };
/** The final message, the documents after it, and the diffs its Full diff buttons send. */
export type Composed = { readonly markdown: string; readonly documents: OutDocument[]; readonly diffs: DiffFile[] };

/**
 * The status block above the streamed text of a draft: the run so far in order, the agent's texts between calls as 💬
 * lines, then `note` (the text of a message that is calling a tool now). `on` joins reads or searches in a row into one
 * line; `full` shows every call with its arguments. `rich` escapes Markdown for a rich draft; without it markup
 * characters are dropped (the HTML preview has no escapes).
 */
export function draftStatus(trace: Trace, note: string | undefined, verbose: Verbose, rich = true): string {
	if (verbose === "off") return "";
	const all =
		verbose === "full"
			? trace.items.map((item) => (item.kind === "text" ? textLine(item.text, rich) : stepLine(item.step, "full", rich)))
			: compactLines(trace.items).map((line) => compactLine(line, rich));
	const lines = all.filter((line) => line !== "");
	if (note !== undefined && note.trim() !== "") lines.push(textLine(note, rich));
	const shown = lines.slice(-DRAFT_LINES);
	const earlier = lines.length - shown.length;
	const out = earlier > 0 ? [`+${earlier} earlier`, ...shown] : shown;
	// Rich Markdown joins lines with a single line break into one paragraph; a list keeps one line each.
	return rich ? out.map((line) => `- ${line}`).join("\n") : out.join("\n");
}

/** A text the agent wrote between calls, as one line. */
function textLine(text: string, rich: boolean): string {
	return text.trim() === "" ? "" : `💬 _${plain(text, 160, rich)}_`;
}

/** One line of the `on` view: a text, a call, or reads or searches in a row with their files or words. */
function compactLine(line: CompactLine, rich: boolean): string {
	if (line.kind === "text") return textLine(line.text, rich);
	const [first] = line.steps;
	if (first === undefined) return "";
	if (line.steps.length === 1) return stepLine(first, "on", rich);
	const n = line.steps.length;
	const targets = [...new Set(line.steps.map((step) => targetOf(step)).filter((each) => each !== ""))];
	// The same file or words each time: the last call's own line, with how many times.
	if (targets.length <= 1) return `${stepLine(line.steps.at(-1) ?? first, "on", rich)} (${n}×)`;
	const names = targets.slice(0, 3).map((each) => codeSpan(each));
	const more = targets.length > 3 ? ` +${targets.length - 3}` : "";
	const what = groupOf(first) === "read" ? `Read ${n} files` : `Searched ${n} times`;
	return `${groupIcon(line.steps)} ${what}${names.length === 0 ? "" : `: ${names.join(", ")}${more}`}`;
}

/** `name: hint`; a search with a path says what it looked for first: `grep: remind in src/`. */
function onLabel(step: Step): string {
	const args = step.args as Record<string, unknown> | undefined;
	const words = args?.pattern ?? args?.query;
	const path = args?.path;
	if (typeof words === "string" && typeof path === "string" && words.trim() !== "")
		return truncate(`${shortName(step.name)}: ${words.split("\n")[0]} in ${shortPaths(path)}`, 80);
	const queries = queriesOf(args);
	if (queries !== undefined) return truncate(`${shortName(step.name)}: ${queries}`, 80);
	return toolHint(shortName(step.name), shortArgs(step.args));
}

/**
 * The words or pages of a web call, which sends lists: `queries` (web_search), `urls` (fetch_content, as host and
 * path) or `findText` (get_search_content). The first one and how many more: `a +2`.
 */
function queriesOf(args: Record<string, unknown> | undefined): string | undefined {
	for (const key of ["queries", "urls", "findText"]) {
		const value = args?.[key];
		const list = Array.isArray(value) ? value : [value];
		const words = list.filter((each): each is string => typeof each === "string" && each.trim() !== "");
		const [first] = words;
		if (first === undefined) continue;
		const shown = key === "urls" ? shortUrl(first) : (first.split("\n")[0] ?? "");
		return words.length === 1 ? shown : `${shown} +${words.length - 1}`;
	}
	return undefined;
}

/** `shop.dk/a/b` for `https://www.shop.dk/a/b?x=1`. */
function shortUrl(url: string): string {
	try {
		const { host, pathname } = new URL(url);
		return `${host.replace(/^www\./, "")}${pathname === "/" ? "" : pathname}`;
	} catch {
		return url;
	}
}

/** The arguments with their absolute paths cut short, before the hint cuts the line. */
function shortArgs(args: JsonValue | undefined): JsonValue | undefined {
	if (args === null || typeof args !== "object" || Array.isArray(args)) return args;
	return Object.fromEntries(
		Object.entries(args).map(([key, value]) => [key, typeof value === "string" ? shortPaths(value) : value]),
	) as JsonValue;
}

/** What a grouped call was about: the file name of a read, else the pattern, query or path. */
function targetOf(step: Step): string {
	const args = step.args as Record<string, unknown> | undefined;
	if (groupOf(step) === "read") {
		const path = pathOf(step);
		if (path !== undefined) return basename(path);
	}
	for (const key of ["pattern", "query", "text", "path"]) {
		const value = args?.[key];
		if (typeof value === "string" && value.trim() !== "") return truncate(shortPaths(value.split("\n")[0] ?? ""), 40);
	}
	return truncate(queriesOf(args) ?? "", 40);
}

function groupIcon(steps: readonly Step[]): string {
	if (steps.some((step) => step.status === "pending")) return "⚙";
	return steps.some((step) => step.status === "error") ? "❌" : "✅";
}

/**
 * One call: an icon (⚙ running or waiting, ✅ ok, ❌ error), what it was called with, and a short result: for a file
 * call the bot's own (lines read or written, the change), else the start of the tool's text. A file the model sent to
 * the chat is one short line in every mode.
 */
export function stepLine(step: Step, verbose: Verbose, rich = true): string {
	if (isSentFile(step)) return `📎 ${codeSpan(basename(pathOf(step) ?? "file"))} · sent`;
	const full = verbose === "full";
	const label = full ? `${step.name} ${argsText(step.args, 200)}` : onLabel(step);
	const raw = step.result === undefined || step.status === "pending" ? "" : resultLine(step, full, rich);
	const result = briefResult(step) ?? raw;
	return `${icon(step)} ${codeSpan(label)}${result === "" ? "" : ` · ${result}`}`;
}

/**
 * The bot's short result of a settled file call: `149 lines` written or read, `lines 41-80 of 300` for part of a
 * file, `+3 −1` for an edit with a diff, else `5 blocks`. Undefined for other calls and errors: they show the tool's
 * text.
 */
export function briefResult(step: Step): string | undefined {
	if (step.status !== "ok") return undefined;
	if (groupOf(step) === "read" && IMAGE.test(pathOf(step) ?? "")) return "image";
	const lines = step.created?.lines ?? step.file?.lines;
	if (lines !== undefined) {
		const from = step.file?.from ?? 1;
		const total = step.file?.total;
		if (from === 1 && total === undefined) return counted(lines, "line");
		return `lines ${from}-${from + Math.max(lines, 1) - 1}${total === undefined ? "" : ` of ${total}`}`;
	}
	if (step.patch !== undefined) {
		const { added, removed } = countPatch(step.patch);
		return `+${added} ${MINUS}${removed}`;
	}
	const blocks = step.file?.blocks;
	return blocks === undefined ? undefined : counted(blocks, "block");
}

/** A read of one of these files gives the model the picture, not lines of text. */
const IMAGE = /\.(jpe?g|png|gif|webp|heic|avif|bmp)$/i;

function counted(count: number, noun: string): string {
	return `${count} ${count === 1 ? noun : `${noun}s`}`;
}

function icon(step: Step): string {
	if (step.status === "ok") return "✅";
	return step.status === "error" ? "❌" : "⚙";
}

/** The tool's own result: in `on` a count for a JSON list, nothing for other JSON, else the first line, short. */
function resultLine(step: Step, full: boolean, rich: boolean): string {
	const text = unwrapMcp(step.result ?? "");
	if (full) return toolText(text, 200, rich);
	if (step.status === "ok" && /^\s*[[{]/.test(text)) return jsonCount(text);
	if (step.status === "ok" && WEB_RESULTS.test(text)) return linkCount(text);
	if (step.status === "ok" && FETCHED.test(text)) return counted(text.match(/^- /gm)?.length ?? 0, "page");
	const first = text.split("\n").find((line) => line.trim() !== "") ?? "";
	return toolText(shortPaths(markdownText(first)), 60, rich);
}

/** web_search's result starts with the providers it used: a line for the model, not for the chat. */
const WEB_RESULTS = /^\s*(\[[^\n]*\]\s*)?\*\*Providers? used:\*\*|^\s*\*\*Provider:\*\*/;

/** fetch_content with several URLs: a heading, then one `- title (n chars)` line per page. */
const FETCHED = /^\s*## (Fetched URLs|Page answers)\s*$/m;

/** A Markdown line as its text: no heading marks, an image or a link as its own text (`![Skirt](u)` is `Skirt`). */
function markdownText(line: string): string {
	return line
		.replace(/^\s*#{1,6}\s+/, "")
		.replace(/!?\[([^\]]*)\]\([^)]*\)?/g, "$1")
		.replace(/\*\*([^*]+)\*\*/g, "$1");
}

/** `12 links`: the different web addresses in a search result. */
function linkCount(text: string): string {
	return counted(new Set(text.match(/https?:\/\/[^\s)\]>"']+/g) ?? []).size, "link");
}

/** `4 results` for a JSON list; nothing for an object or JSON cut short. */
function jsonCount(text: string): string {
	try {
		const value: unknown = JSON.parse(text);
		return Array.isArray(value) ? counted(value.length, "result") : "";
	} catch {
		return "";
	}
}

/** The server's own text of an MCP result: the `<mcp_result server="…">` wrapper (see plugins/mcp.ts) is for the model. */
export function unwrapMcp(result: string): string {
	return result.replace(/^\s*<mcp_result\b[^>]*>\s*/i, "").replace(/\s*<\/mcp_result>\s*$/i, "");
}

/** A word like a file name (`notes.md`, `src/a.ts:12`): Telegram would make it a link, as `.md` is a domain. */
const FILE_WORD = /^(['"(\[]*)([\w~./-]*\w\.[A-Za-z][A-Za-z0-9]{0,7}(?::\d+)*)(['".,;:!?)\]]*)$/;

/** A tool's text as one plain line (see `plain`), with file names as code, so they do not become links. */
function toolText(text: string, max: number, rich = true): string {
	const line = truncate(text.replace(/\s+/g, " ").trim(), max);
	return line
		.split(" ")
		.map((word) => {
			const file = word.includes("://") ? null : word.match(FILE_WORD);
			if (file === null) return plain(word, max, rich);
			const [, before = "", name = "", after = ""] = file;
			return `${plain(before, max, rich)}${codeSpan(name)}${plain(after, max, rich)}`;
		})
		.join(" ");
}

function argsText(args: JsonValue | undefined, max: number): string {
	return args === undefined ? "" : truncate(JSON.stringify(args) ?? "", max);
}

/**
 * One line of text that cannot open Markdown or tags: whitespace collapsed, cut, then markup characters escaped
 * (rich Markdown follows GitHub's, so a backslash escapes any ASCII punctuation) or, for HTML, dropped.
 */
function plain(text: string, max: number, rich = true): string {
	const line = truncate(text.replace(/\s+/g, " ").trim(), max);
	return rich ? line.replace(/[\\`*_~|=<>[\]#]/g, "\\$&") : line.replace(/[\\`*_~|<>[\]]/g, "");
}

function codeSpan(text: string): string {
	const clean = text.replace(/`/g, "'").replace(/\s+/g, " ").trim();
	return clean === "" ? "" : `\`${clean}\``;
}

/** Model text inside a fold: no folds or buttons of its own, which would end or break the outer fold. */
function foldSafe(text: string): string {
	return stripButtons(text)
		.replace(/<\/?(details|summary|tg-thinking)\b[^>]*>/gi, "")
		.trim();
}

function fold(summary: string, body: string): string {
	return `<details><summary>${summary}</summary>\n\n${body}\n\n</details>`;
}

export function reasoningFold(trace: Trace): string | undefined {
	const text = foldSafe(trace.reasoning.join("\n\n"));
	if (text === "") return undefined;
	return fold("Reasoning", closeOpenFence(cutText(text, REASONING_MAX)));
}

/**
 * With verbose `on`, a run with one call has no steps fold: the footer names the call instead. The call's short name,
 * or undefined when the fold shows the calls.
 */
export function loneStep(trace: Trace, verbose: Verbose): string | undefined {
	const steps = stepsOf(trace);
	const only = steps[0];
	return verbose === "on" && steps.length === 1 && only !== undefined ? plain(shortName(only.name), 40) : undefined;
}

/** All calls of the run and the full text between them; undefined without calls, or for one call with verbose `on`. */
export function stepsFold(trace: Trace, verbose: Verbose): string | undefined {
	const steps = stepsOf(trace);
	if (verbose === "off" || steps.length === 0 || loneStep(trace, verbose) !== undefined) return undefined;
	const names = [...new Set(steps.map((step) => shortName(step.name)))];
	const summary = `${steps.length} ${steps.length === 1 ? "step" : "steps"} · ${plain(names.join(", "), 80)}`;
	if (verbose === "on") return fold(summary, compactBody(trace, steps.length));
	let body = "";
	let previous: "text" | "call" | undefined;
	let shown = 0;
	for (const item of trace.items) {
		const block =
			item.kind === "text" ? closeOpenFence(cutText(foldSafe(item.text), 2000)) : stepItem(item.step, verbose);
		if (block === "") continue;
		if (body.length + block.length > STEPS_MAX) break;
		// Calls in a row form one list; text between them is its own paragraph.
		body += previous === undefined ? block : `${previous === "call" && item.kind === "call" ? "\n" : "\n\n"}${block}`;
		previous = item.kind;
		if (item.kind === "call") shown += 1;
	}
	if (shown < steps.length) body += `\n\n+${steps.length - shown} more`;
	return fold(summary, body);
}

/** The `on` steps fold: the agent's texts as paragraphs, calls as list items, reads or searches in a row as one. */
function compactBody(trace: Trace, total: number): string {
	let body = "";
	let previous: CompactLine["kind"] | undefined;
	let shown = 0;
	for (const line of compactLines(trace.items)) {
		const block =
			line.kind === "text" ? closeOpenFence(cutText(foldSafe(line.text), 2000)) : `- ${compactLine(line, true)}`;
		if (block === "" || block === "- ") continue;
		if (body.length + block.length > STEPS_MAX) break;
		body += previous === undefined ? block : `${previous === "calls" && line.kind === "calls" ? "\n" : "\n\n"}${block}`;
		previous = line.kind;
		if (line.kind === "calls") shown += line.steps.length;
	}
	if (shown < total) body += `\n\n+${total - shown} more`;
	return body;
}

/** A call in the steps fold; in full mode with its arguments, and the tool's text below unless the bot has its own. */
function stepItem(step: Step, verbose: Verbose): string {
	if (verbose !== "full" || isSentFile(step)) return `- ${stepLine(step, "on")}`;
	const brief = briefResult(step);
	const call = `- ${icon(step)} ${codeSpan(`${step.name} ${argsText(step.args, 300)}`)}`;
	const head = brief === undefined ? call : `${call} · ${brief}`;
	if (brief !== undefined || step.result === undefined || step.result === "") return head;
	return `${head}\n  - ${toolText(step.result, 500)}`;
}

function pathOf(step: Step): string | undefined {
	const path = (step.args as { path?: unknown } | undefined)?.path;
	return typeof path === "string" && path !== "" ? path : undefined;
}

function isSentFile(step: Step): boolean {
	return step.name === SEND_FILE_TOOL && step.status === "ok";
}

type FileChange = {
	path: string;
	patches: string[];
	added: number;
	removed: number;
	/** Diff body lines of all patches. */
	lines: number;
	/** Every change of the file has a patch. */
	kept: boolean;
	/** The run made the file; `size` is its line count at the end of the run. */
	created?: { size: number };
	/** The model sent the file to the chat. */
	sent: boolean;
};

/** The changes fold, the row of Full diff buttons for under the answer, and the diffs the buttons send by index. */
export type Changes = { readonly markdown?: string; readonly row?: string; readonly diffs: DiffFile[] };

/**
 * One block per changed file: a new file is one line with its line count; a changed file shows the first
 * `DIFF_LINES_INLINE` lines of its diff, and a longer diff gets a Full diff button (none for a file the model sent).
 */
export function changesFold(trace: Trace): Changes {
	const files = changedFiles(trace);
	if (files.length === 0) return { diffs: [] };
	const diffs: DiffFile[] = [];
	const names = new Set<string>();
	const long: number[] = [];
	const blocks: string[] = [];
	let size = 0;
	let kept = 0;
	for (const file of files) {
		const path = `**${codeSpan(file.path)}**`;
		const sent = file.sent ? " · sent" : "";
		if (file.created !== undefined) {
			const lines = file.kept ? `, ${count(file.created.size, "line")}` : "";
			blocks.push(`${path} · new file${lines}${sent}`);
			continue;
		}
		const head = `${path} +${file.added} ${MINUS}${file.removed}${sent}`;
		if (!file.kept) {
			blocks.push(`${head} · diff not kept`);
			continue;
		}
		const text = joinPatches(file.patches);
		const index = kept + text.length <= DIFFS_KEPT_MAX ? diffs.length : undefined;
		if (index !== undefined) {
			diffs.push({ name: uniqueName(`${basename(file.path) || "changes"}.diff`, names), text });
			kept += text.length;
		}
		const body = file.patches.map(hunksOf).join("\n").split("\n");
		const more = body.length - DIFF_LINES_INLINE;
		const note = more > 0 ? `\n_… ${count(more, "more line")}_` : "";
		const excerpt = `${head}\n${codeBlock(body.slice(0, DIFF_LINES_INLINE).join("\n"), "diff")}${note}`;
		const fits = size + excerpt.length <= CHANGES_MAX;
		blocks.push(fits ? excerpt : `${head} · ${count(body.length, "line")}`);
		if (fits) size += excerpt.length + 2;
		if ((more > 0 || !fits) && index !== undefined && !file.sent) long.push(index);
	}
	// A new file adds its lines; one with a change that has no patch adds nothing, as its count is not known.
	const created = (file: FileChange) => (file.kept ? (file.created?.size ?? 0) : 0);
	const added = files.reduce((sum, file) => sum + (file.created === undefined ? file.added : created(file)), 0);
	const removed = files.reduce((sum, file) => sum + (file.created === undefined ? file.removed : 0), 0);
	const markdown = fold(`Changes · ${count(files.length, "file")} +${added} ${MINUS}${removed}`, blocks.join("\n\n"));
	const row = diffRow(long, diffs);
	return row === undefined ? { markdown, diffs: [] } : { markdown, row, diffs };
}

function count(n: number, noun: string): string {
	return `${n} ${n === 1 ? noun : `${noun}s`}`;
}

/** Patches one after another as one unified diff. */
function joinPatches(patches: readonly string[]): string {
	return patches.map((patch) => (patch.endsWith("\n") ? patch : `${patch}\n`)).join("");
}

/** One Full diff button per long diff, each in its own row; more than `DIFF_BUTTONS` share one button. */
function diffRow(long: readonly number[], diffs: readonly DiffFile[]): string | undefined {
	if (long.length === 0) return undefined;
	if (long.length > DIFF_BUTTONS) return diffButton(`Full diff · ${count(diffs.length, "file")}`, "all");
	if (long.length === 1) return diffButton("Full diff", String(long[0]));
	const name = (index: number) => truncate((diffs[index]?.name ?? "").replace(/\.diff$/, ""), 24);
	return long.map((index) => diffButton(`Full diff · ${name(index)}`, String(index))).join("\n");
}

function diffButton(label: string, which: string): string {
	const button = `<tg-button type="callback_data" data="${DIFF_DATA}${which}">${escapeHtml(label)}</tg-button>`;
	return `<tg-button-row>${button}</tg-button-row>`;
}

/** The diff a Full diff button's data names: one kept file, or all of them as `changes.diff`. */
export function diffFor(files: readonly DiffFile[] | undefined, which: string): DiffFile | undefined {
	if (files === undefined || files.length === 0) return undefined;
	if (which === "all") return { name: "changes.diff", text: joinPatches(files.map((file) => file.text)) };
	return /^\d+$/.test(which) ? files[Number(which)] : undefined;
}

function changedFiles(trace: Trace): FileChange[] {
	const byPath = new Map<string, FileChange>();
	const sent = stepsOf(trace).filter(isSentFile).flatMap((step) => pathOf(step) ?? []);
	for (const step of stepsOf(trace)) {
		const path = pathOf(step);
		if (step.status !== "ok" || !["write", "edit"].includes(step.name) || path === undefined) continue;
		let file = byPath.get(path);
		if (file === undefined || step.created !== undefined) {
			const wasSent = sent.some((each) => samePath(each, path));
			file = { path, patches: [], added: 0, removed: 0, lines: 0, kept: true, sent: wasSent };
			byPath.set(path, file);
		}
		if (step.created !== undefined) {
			file.created = { size: step.created.lines };
			continue;
		}
		if (step.patch === undefined) {
			file.kept = false;
			continue;
		}
		const counts = countPatch(step.patch);
		// A new file stays new: later changes only move its line count.
		if (file.created !== undefined) {
			file.created.size += counts.added - counts.removed;
			continue;
		}
		file.patches.push(step.patch);
		file.added += counts.added;
		file.removed += counts.removed;
		file.lines += counts.lines;
	}
	return [...byPath.values()].filter((file) => file.created !== undefined || !file.kept || file.lines > 0);
}

/** The same file: the same path, or an absolute path that ends in the other, relative one. */
function samePath(a: string, b: string): boolean {
	const [x, y] = [normalize(a), normalize(b)];
	const ends = (full: string, part: string) =>
		full.startsWith("/") && !part.startsWith("/") && full.endsWith(`/${part}`);
	return x === y || ends(x, y) || ends(y, x);
}

/** Added, removed and body lines of a unified diff (file headers are not counted). */
export function countPatch(patch: string): { added: number; removed: number; lines: number } {
	let added = 0;
	let removed = 0;
	let lines = 0;
	for (const line of hunksOf(patch).split("\n")) {
		if (line === "") continue;
		lines += 1;
		if (line.startsWith("+")) added += 1;
		else if (line.startsWith("-")) removed += 1;
	}
	return { added, removed, lines };
}

/** The patch without its `---`/`+++` file header lines. */
function hunksOf(patch: string): string {
	const lines = patch.replace(/\n$/, "").split("\n");
	let start = 0;
	while (start < lines.length && /^(---|\+\+\+|=+$|Index:)/.test(lines[start] ?? "")) start += 1;
	return lines.slice(start).join("\n");
}

function codeBlock(body: string, lang: string): string {
	const longest = Math.max(2, ...[...body.matchAll(/^ {0,3}(`{3,})/gm)].map((match) => match[1]?.length ?? 0));
	const fence = "`".repeat(longest + 1);
	return `${fence}${lang}\n${body}\n${fence}`;
}

function uniqueName(name: string, taken: Set<string>): string {
	let candidate = name;
	for (let n = 2; taken.has(candidate); n++) candidate = name.replace(/(\.diff)$/, `-${n}$1`);
	taken.add(candidate);
	return candidate;
}

/**
 * `model · effort (preset) · context % · time · tool`; parts that are not known are left out, and the effort "off".
 * `tool` is the run's one call when it has no steps fold (see loneStep).
 */
export function footerLine(trace: Trace, limit: number | undefined, tool?: string): string | undefined {
	const parts: string[] = [];
	const effort = trace.effort === undefined || trace.effort === "off" ? "" : ` · ${plain(trace.effort, 10)}`;
	const preset = trace.preset === undefined ? "" : ` (${plain(trace.preset, 32)})`;
	if (trace.model !== undefined) parts.push(`${plain(trace.model, 60)}${effort}${preset}`);
	if (trace.contextTokens !== undefined && limit !== undefined && limit > 0)
		parts.push(`${Math.round((trace.contextTokens / limit) * 100)}%`);
	if (trace.startedAt !== undefined && trace.endedAt !== undefined && trace.endedAt >= trace.startedAt)
		parts.push(elapsed(trace.endedAt - trace.startedAt));
	if (tool !== undefined) parts.push(tool);
	return parts.length === 0 ? undefined : `_${parts.join(" · ")}_`;
}

function elapsed(ms: number): string {
	const seconds = Math.round(ms / 1000);
	if (seconds < 60) return `${seconds}s`;
	if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
	return formatDuration(ms);
}

/**
 * A long answer with `folds` (/tidy fold on): its start, cut at a paragraph outside code and folds and at most
 * `FOLD_START_MAX` characters, then the rest in a fold and the rest's button rows under it, so a long topic scrolls past
 * a few lines per answer. Kept whole: a short answer, one with no paragraph to cut at, one whose rest holds a fold
 * (not every client shows a fold inside a fold), and one too long for one rich message (it is split into messages).
 */
export function longAnswer(answer: string, folds: boolean): string {
	if (!folds || answer.length < FOLD_FROM || answer.length > FOLD_MAX) return answer;
	const cut = paragraphCut(answer, FOLD_START_MAX);
	if (cut === undefined) return answer;
	const after = answer.slice(cut);
	const rows = [...after.matchAll(ROW)].map((match) => match[0]);
	const rest = after.replace(ROW, "").trim();
	if (rest === "" || /<details\b/i.test(rest)) return answer;
	const words = rest.split(/\s+/).length;
	return [answer.slice(0, cut).trim(), fold(`More · ${words} words`, rest), ...rows].join("\n\n");
}

/** The offset of the last blank line outside code, folds and button rows within `max` characters; none: undefined. */
function paragraphCut(text: string, max: number): number | undefined {
	let fence: FenceOpener | undefined;
	let depth = 0;
	let offset = 0;
	let paragraph: number | undefined;
	for (const each of text.split("\n")) {
		const end = offset + each.length;
		if (end > max) break;
		if (fence === undefined && depth === 0 && each.trim() === "" && text.slice(0, offset).trim() !== "") paragraph = offset;
		if (fence === undefined) depth = Math.max(0, depth + tagBalance(each));
		fence = fence === undefined ? parseFenceOpener(each) : closesFence(each, fence) ? undefined : fence;
		offset = end + 1;
	}
	return paragraph;
}

function tagBalance(line: string): number {
	let balance = 0;
	for (const match of line.matchAll(/<(\/?)(details|tg-button-row)\b/gi)) balance += match[1] === "/" ? -1 : 1;
	return balance;
}

/** Text cut to `max` characters on a line where possible. */
function cutText(text: string, max: number): string {
	if (text.length <= max) return text;
	const cut = text.lastIndexOf("\n", max);
	return `${text.slice(0, cut > max / 2 ? cut : codePointCut(text, max))}\n…`;
}

/** Close a code fence left open at the end of `text`. */
function closeOpenFence(text: string): string {
	let fence: FenceOpener | undefined;
	for (const line of text.split("\n"))
		fence = fence === undefined ? parseFenceOpener(line) : closesFence(line, fence) ? undefined : fence;
	return fence === undefined ? text : `${text}\n${fence.marker}`;
}

export type ComposeInput = {
	readonly answer: string | undefined;
	readonly trace: Trace;
	readonly view: ChatView;
	/** The context limit for the footer's percentage. */
	readonly limit: number | undefined;
	/**
	 * Rich messages get folds (a long answer's rest too, with /tidy fold on) and the footer. HTML gets the whole
	 * answer only, split into messages: HTML has no folds.
	 */
	readonly rich: boolean;
};

/**
 * The final message: reasoning fold (when shown), answer, changes fold, Full diff buttons, footer and steps fold.
 */
export function composeAnswer(input: ComposeInput): Composed {
	const { trace, view } = input;
	if (!input.rich) return { markdown: input.answer ?? "", documents: [], diffs: [] };
	// Verbose off is the answer and the footer only: no steps, no changes.
	const changes: Changes = view.verbose === "off" ? { diffs: [] } : changesFold(trace);
	const parts = [
		view.reasoning ? reasoningFold(trace) : undefined,
		input.answer === undefined ? undefined : longAnswer(input.answer, view.tidy.fold),
		changes.markdown,
		changes.row,
		footerLine(trace, input.limit, loneStep(trace, view.verbose)),
		// Last, so an open list ends the message and needs no scroll back past it.
		stepsFold(trace, view.verbose),
	];
	return { markdown: join(parts), documents: [], diffs: changes.diffs };
}

function join(parts: readonly (string | undefined)[]): string {
	return parts.filter((part): part is string => part !== undefined && part.trim() !== "").join("\n\n");
}
