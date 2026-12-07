import type { TelegraphNode } from "./telegraph.ts";

/** The tags a shared page keeps; any other tag keeps only its text. */
const TAGS = new Set([
	"p", "br", "h3", "h4", "hr", "pre", "code", "blockquote", "ul", "ol", "li", "b", "i", "u", "s", "a",
	"table", "thead", "tbody", "tr", "th", "td",
]);
const EMPTY = new Set(["br", "hr"]);

/** Styles of a shared page: one layout for every screen; a table wider than the screen scrolls inside its box. */
const STYLE = `:root{--fg:#1d1d1f;--mut:#6e6e73;--bg:#fff;--line:#e5e5ea;--alt:#f5f5f7;--acc:#2f6fb0}
@media (prefers-color-scheme:dark){:root{--fg:#f2f2f7;--mut:#a1a1a6;--bg:#111;--line:#333;--alt:#1c1c1e;--acc:#6aa6e8}}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 -apple-system,Roboto,"Segoe UI",sans-serif}
main{max-width:760px;margin:0 auto;padding:18px 16px 40px}
h1{font-size:24px;line-height:1.25;margin:0 0 4px}.meta{color:var(--mut);font-size:13px;margin-bottom:16px}
h3{font-size:19px;margin:24px 0 8px}h4{font-size:17px;margin:20px 0 6px}
p{margin:10px 0}ul,ol{padding-left:22px;margin:8px 0}li{margin:3px 0}a{color:var(--acc)}
blockquote{margin:10px 0;padding:2px 12px;border-left:3px solid var(--line);color:var(--mut)}
code{font:14px Menlo,Consolas,monospace;background:var(--alt);padding:1px 4px;border-radius:4px}
pre{background:var(--alt);padding:10px 12px;border-radius:6px;overflow-x:auto}pre code{padding:0;background:none}
hr{border:0;border-top:1px solid var(--line);margin:18px 0}
.tw{overflow-x:auto;border:1px solid var(--line);border-radius:8px;margin:10px 0}
table{border-collapse:collapse;width:100%;font-size:14px}
th{background:var(--alt);text-align:left;font-weight:600}
th,td{padding:8px 10px;border-bottom:1px solid var(--line);vertical-align:top;min-width:5em}
tbody tr:last-child td{border-bottom:0}
th:first-child,td:first-child{position:sticky;left:0;background:var(--bg);box-shadow:1px 0 0 var(--line)}
th:first-child{background:var(--alt)}`;

/** A whole HTML page of an answer: its title, a line with when it was shared, then the content. */
export function answerPage(title: string, shared: string, nodes: readonly TelegraphNode[]): string {
	return (
		'<!doctype html><html><head><meta charset="utf-8">' +
		'<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">' +
		`<title>${escapeHtml(title)}</title><style>${STYLE}</style></head><body><main>` +
		`<h1>${escapeHtml(title)}</h1><div class="meta">${escapeHtml(shared)}</div>` +
		`${nodesToHtml(nodes)}</main></body></html>\n`
	);
}

/** Nodes as HTML: text escaped, only known tags, links only to http(s) and mailto; a table sits in a scroll box. */
export function nodesToHtml(nodes: readonly TelegraphNode[]): string {
	return nodes.map(nodeToHtml).join("");
}

function nodeToHtml(node: TelegraphNode): string {
	if (typeof node === "string") return escapeHtml(node);
	const inner = nodesToHtml(node.children ?? []);
	if (!TAGS.has(node.tag)) return inner;
	if (EMPTY.has(node.tag)) return `<${node.tag}>`;
	if (node.tag === "a") {
		const href = safeHref(node.attrs?.href);
		return href === undefined ? inner : `<a href="${escapeHtml(href)}" rel="noopener noreferrer">${inner}</a>`;
	}
	// A code block's text sits in pre > code, as Markdown renders it.
	if (node.tag === "pre") return `<pre><code>${inner}</code></pre>`;
	if (node.tag === "table") return `<div class="tw"><table>${inner}</table></div>`;
	return `<${node.tag}>${inner}</${node.tag}>`;
}

function safeHref(href: string | undefined): string | undefined {
	if (href === undefined) return undefined;
	return /^(https?:\/\/|mailto:)/i.test(href.trim()) ? href.trim() : undefined;
}

export function escapeHtml(text: string): string {
	return text.replace(/[&<>"']/g, (c) => (c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === '"' ? "&quot;" : "&#39;"));
}
