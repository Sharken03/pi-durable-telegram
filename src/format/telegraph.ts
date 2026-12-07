import { closesFence, type FenceOpener, parseFenceOpener } from "./fence.ts";
import { markdownToTelegramHtml } from "./markdown-html.ts";
import { flattenFolds, stripButtons } from "./rich.ts";

/** A Telegraph content node: text, or an element of the tags Telegraph accepts. */
export type TelegraphNode = string | TelegraphElement;
export type TelegraphElement = { tag: string; attrs?: { href?: string }; children?: TelegraphNode[] };

/** How a table comes out: "cards" for Telegraph, which has no tables; "table" for an HTML page. */
export type TableForm = "cards" | "table";

/**
 * An answer's Markdown as Telegraph content. Headings become h3/h4, lists, quotes, code and rules keep their form,
 * and a table becomes one card per row (its first cell in bold, then `header: cell` lines), since Telegraph has no
 * tables. With `tables: "table"` a table stays a table (table, thead, tbody, tr, th, td), for an HTML page. Folds and
 * buttons become plain text, as in the HTML fallback.
 */
export function markdownToTelegraph(markdown: string, options: { tables?: TableForm } = {}): TelegraphNode[] {
	const lines = flattenFolds(stripButtons(markdown)).replace(/\r\n?/g, "\n").split("\n");
	const out: TelegraphNode[] = [];
	let index = 0;
	while (index < lines.length) {
		const line = lines[index] ?? "";
		const fence = parseFenceOpener(line);
		if (fence !== undefined) {
			index = codeBlock(lines, index + 1, fence, out);
			continue;
		}
		if (line.trim() === "") {
			index++;
			continue;
		}
		const heading = /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
		if (heading !== null) {
			out.push({ tag: (heading[1] ?? "").length <= 2 ? "h3" : "h4", children: inline(heading[2] ?? "") });
			index++;
			continue;
		}
		if (/^ {0,3}([-*_])( *\1){2,} *$/.test(line)) {
			out.push({ tag: "hr" });
			index++;
			continue;
		}
		if (isTableRow(line) && isTableRule(lines[index + 1] ?? "")) {
			index = options.tables === "table" ? realTable(lines, index, out) : table(lines, index, out);
			continue;
		}
		if (/^ {0,3}> ?/.test(line)) {
			index = quote(lines, index, out);
			continue;
		}
		if (listItem(line) !== undefined) {
			index = list(lines, index, out);
			continue;
		}
		index = paragraph(lines, index, out);
	}
	return out;
}

/** Plain text of nodes: for a page's description or a check that a page has content. */
export function telegraphText(nodes: readonly TelegraphNode[]): string {
	return nodes.map((node) => (typeof node === "string" ? node : telegraphText(node.children ?? []))).join("");
}

function codeBlock(lines: readonly string[], from: number, fence: FenceOpener, out: TelegraphNode[]): number {
	const body: string[] = [];
	let index = from;
	while (index < lines.length && !closesFence(lines[index] ?? "", fence)) body.push(lines[index++] ?? "");
	out.push({ tag: "pre", children: [body.join("\n")] });
	return index + 1;
}

/** A line that starts a block of its own, so a paragraph or list item stops before it. */
function startsBlock(line: string, next: string): boolean {
	return (
		line.trim() === "" ||
		parseFenceOpener(line) !== undefined ||
		/^ {0,3}#{1,6}\s/.test(line) ||
		/^ {0,3}> ?/.test(line) ||
		/^ {0,3}([-*_])( *\1){2,} *$/.test(line) ||
		(isTableRow(line) && isTableRule(next))
	);
}

function paragraph(lines: readonly string[], from: number, out: TelegraphNode[]): number {
	const parts: string[] = [];
	let index = from;
	while (index < lines.length) {
		const line = lines[index] ?? "";
		if (index > from && (startsBlock(line, lines[index + 1] ?? "") || listItem(line) !== undefined)) break;
		parts.push(line.trim());
		index++;
	}
	out.push({ tag: "p", children: joinLines(parts) });
	return index;
}

function quote(lines: readonly string[], from: number, out: TelegraphNode[]): number {
	const parts: string[] = [];
	let index = from;
	for (; index < lines.length; index++) {
		const match = /^ {0,3}> ?(.*)$/.exec(lines[index] ?? "");
		if (match === null) break;
		parts.push(match[1] ?? "");
	}
	out.push({ tag: "blockquote", children: joinLines(parts) });
	return index;
}

type Item = { ordered: boolean; text: string };

function listItem(line: string): Item | undefined {
	const match = /^\s*(?:([-*+])|(\d{1,9})[.)])\s+(.*)$/.exec(line);
	if (match === null) return undefined;
	return { ordered: match[1] === undefined, text: match[3] ?? "" };
}

/** A run of list items of one kind; nested items join the list flat, and an indented line continues the item before it. */
function list(lines: readonly string[], from: number, out: TelegraphNode[]): number {
	const first = listItem(lines[from] ?? "") as Item;
	const items: string[][] = [];
	let index = from;
	while (index < lines.length) {
		const line = lines[index] ?? "";
		const item = listItem(line);
		// A list of the other kind starts its own list.
		if (item !== undefined && item.ordered !== first.ordered) break;
		if (item !== undefined) items.push([item.text]);
		else if (/^\s+\S/.test(line) && items.length > 0) items.at(-1)?.push(line.trim());
		else if (line.trim() === "" && listItem(lines[index + 1] ?? "") !== undefined) {
			index++;
			continue;
		} else break;
		index++;
	}
	out.push({ tag: first.ordered ? "ol" : "ul", children: items.map((parts) => ({ tag: "li", children: joinLines(parts) })) });
	return index;
}

function isTableRow(line: string): boolean {
	return /^\s*\|.*\|\s*$/.test(line);
}

function isTableRule(line: string): boolean {
	return /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line);
}

function cells(line: string): string[] {
	const inner = line.trim().replace(/^\|/, "").replace(/\|$/, "");
	// A `\|` inside a cell is a literal bar.
	return inner.split(/(?<!\\)\|/).map((cell) => cell.replace(/\\\|/g, "|").trim());
}

/** A table as one card per row: the first cell in bold, then each other filled cell as `header: cell`. */
function table(lines: readonly string[], from: number, out: TelegraphNode[]): number {
	const headers = cells(lines[from] ?? "");
	let index = from + 2;
	for (; index < lines.length && isTableRow(lines[index] ?? ""); index++) {
		const row = cells(lines[index] ?? "");
		const children: TelegraphNode[] = [];
		const [title = "", ...rest] = row;
		if (title !== "") children.push({ tag: "b", children: inline(title) });
		rest.forEach((cell, at) => {
			if (cell === "") return;
			if (children.length > 0) children.push({ tag: "br" });
			const header = headers[at + 1] ?? "";
			if (header !== "") children.push({ tag: "i", children: [`${plain(header)}: `] });
			children.push(...inline(cell));
		});
		if (children.length > 0) out.push({ tag: "p", children });
	}
	return index;
}

/** A table as a table: the header row in thead, the other rows in tbody, each row cut or filled to the header's width. */
function realTable(lines: readonly string[], from: number, out: TelegraphNode[]): number {
	const headers = cells(lines[from] ?? "");
	const row = (values: readonly string[], tag: "th" | "td"): TelegraphElement => ({
		tag: "tr",
		children: headers.map((_header, at) => ({ tag, children: inline(values[at] ?? "") })),
	});
	const body: TelegraphNode[] = [];
	let index = from + 2;
	for (; index < lines.length && isTableRow(lines[index] ?? ""); index++) body.push(row(cells(lines[index] ?? ""), "td"));
	out.push({
		tag: "table",
		children: [
			{ tag: "thead", children: [row(headers, "th")] },
			{ tag: "tbody", children: body },
		],
	});
	return index;
}

function joinLines(parts: readonly string[]): TelegraphNode[] {
	const nodes: TelegraphNode[] = [];
	parts.forEach((part, at) => {
		if (at > 0) nodes.push({ tag: "br" });
		nodes.push(...inline(part));
	});
	return nodes;
}

/** The text of inline Markdown without its marks. */
function plain(markdown: string): string {
	return telegraphText(inline(markdown));
}

const INLINE_TAGS: Readonly<Record<string, string>> = { b: "b", i: "i", u: "u", s: "s", code: "code", a: "a" };

/** One line of inline Markdown (bold, italic, strike, code, links) as nodes, through the Telegram HTML converter. */
function inline(markdown: string): TelegraphNode[] {
	const html = markdownToTelegramHtml(markdown, { autoCloseFence: false });
	const root: TelegraphElement = { tag: "root", children: [] };
	const stack: TelegraphElement[] = [root];
	for (const match of html.matchAll(/<(\/?)([a-z-]+)((?:\s[^>]*)?)>|([^<]+)/g)) {
		const top = stack.at(-1) as TelegraphElement;
		const [, closing, name = "", attrs = "", text] = match;
		if (text !== undefined) {
			top.children?.push(decode(text));
			continue;
		}
		const tag = INLINE_TAGS[name];
		// A tag Telegraph lacks (a spoiler, or a block tag) keeps its text only.
		if (tag === undefined) continue;
		if (closing === "/") {
			if (top.tag === tag && stack.length > 1) stack.pop();
			continue;
		}
		const href = /href="([^"]*)"/.exec(attrs)?.[1];
		const element: TelegraphElement = { tag, children: [], ...(href === undefined ? {} : { attrs: { href: decode(href) } }) };
		top.children?.push(element);
		stack.push(element);
	}
	return root.children ?? [];
}

function decode(text: string): string {
	return text.replace(/&(amp|lt|gt|quot|#39);/g, (_m, name: string) =>
		name === "amp" ? "&" : name === "lt" ? "<" : name === "gt" ? ">" : name === "quot" ? '"' : "'",
	);
}
