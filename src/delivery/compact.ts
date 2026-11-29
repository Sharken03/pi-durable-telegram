import type { Step, TraceItem } from "./trace.ts";

/** One line of the `on` view: a text the agent wrote between calls, or one call, or reads or searches in a row. */
export type CompactLine = { readonly kind: "text"; readonly text: string } | { readonly kind: "calls"; readonly steps: Step[] };

type Group = "read" | "search";

const READS = new Set(["read", "read_file", "read_project_file", "read_project_lines", "read_any_chat", "read_log"]);
const SEARCHES = new Set(["grep", "find", "glob", "ls", "list_project_files", "search_project_files", "web_search"]);

/** A tool's name without the `mcp__<server>__` prefix of an MCP tool. */
export function shortName(name: string): string {
	return name.replace(/^mcp__.+?__/, "");
}

/** Reads and searches form a group with the calls of the same kind next to them; other calls stay one per line. */
export function groupOf(step: Step): Group | undefined {
	const name = shortName(step.name);
	if (READS.has(name)) return "read";
	if (SEARCHES.has(name) || name.startsWith("search_")) return "search";
	return undefined;
}

/** The items of a run as `on` shows them; empty texts are left out. */
export function compactLines(items: readonly TraceItem[]): CompactLine[] {
	const lines: CompactLine[] = [];
	for (const item of items) {
		if (item.kind === "text") {
			if (item.text.trim() !== "") lines.push({ kind: "text", text: item.text });
			continue;
		}
		// A failed call keeps its own line, so its error text stays visible.
		const group = item.step.status === "error" ? undefined : groupOf(item.step);
		const last = lines.at(-1);
		const first = last?.kind === "calls" ? last.steps[0] : undefined;
		if (last?.kind === "calls" && group !== undefined && first?.status !== "error" && first !== undefined && groupOf(first) === group)
			last.steps.push(item.step);
		else lines.push({ kind: "calls", steps: [item.step] });
	}
	return lines;
}

/** Absolute paths in a text cut to their last three parts: `/a/b/c/d/e.ts` becomes `…/c/d/e.ts`. */
export function shortPaths(text: string): string {
	return text.replace(/(?<![\w.~])\/(?:[^\s/"'`]+\/){3,}[^\s/"'`]*/g, (path) => {
		const parts = path.split("/");
		return `…/${parts.slice(-3).join("/")}`;
	});
}
