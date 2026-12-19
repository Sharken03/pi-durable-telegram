import { statSync } from "node:fs";
import { join } from "node:path";
import { defineExtension, type Extension, type ToolRegistration } from "@earendil-works/pi-durable";
import type { Schema } from "@earendil-works/pi-schema";
import { errorSummary } from "../../runtime/log.ts";
import { expandPath, type PluginContext } from "../load.ts";
import { CALL_BATCH, HistoryIndex } from "./index-db.ts";
import { configureHistory } from "./locale.ts";
import { type OpenArgs, openEntry } from "./open.ts";
import {
	coverageLine,
	DEFAULT_SETTINGS,
	decodeEntities,
	entryIds,
	loadThesaurus,
	render,
	type SearchArgs,
	search,
	type Thesaurus,
} from "./search.ts";
import { EMBED_SOCKET, semanticFor, VECTOR_FILE } from "./semantic.ts";

/** The durable store's file in the data directory (`src/agent/open.ts` DATABASE_FILE). */
const SOURCE_FILE = "durable.sqlite";
export const INDEX_FILE = "history-index.sqlite";

const SEARCH_PARAMETERS = {
	type: "object",
	properties: {
		query: { type: "string", minLength: 1, description: "Words, a quote, an #id, a task id, a SHA or a path" },
		mode: {
			type: "string",
			enum: ["talk", "work", "all"],
			description: "talk (default): what was said; work: tool calls and results; all: everything, prompts included",
		},
		author: { type: "string", enum: ["human", "pi", "any"], description: "human: only the owner's own messages" },
		since: { type: "string", description: "YYYY-MM-DD in the service time zone" },
		until: { type: "string", description: "YYYY-MM-DD in the service time zone, inclusive" },
		conversation: { type: "integer", description: "Only this conversation (thread) id" },
		limit: { type: "integer", minimum: 1, maximum: 10, description: "Rows, default 8" },
	},
	required: ["query"],
} as Schema;

const OPEN_PARAMETERS = {
	type: "object",
	properties: {
		id: { type: "integer", minimum: 1, description: "Entry id from history_search (#id)" },
		before: { type: "integer", minimum: 0, maximum: 20, description: "Rows of the conversation before, default 3" },
		after: { type: "integer", minimum: 0, maximum: 20, description: "Rows after, default 3" },
		episode: { type: "boolean", description: "Show the whole run: input, calls, results, outcome, helpers" },
	},
	required: ["id"],
} as Schema;

/** pi's thesaurus of names (`memory/thesaurus.md` in the working directory); `PI_HISTORY_THESAURUS` moves it. */
const THESAURUS_FILE = join("memory", "thesaurus.md");

/**
 * `thesaurus`: the names file; none, or a missing file, turns the thesaurus level off. `vectors` and `socket`: the
 * meaning search's turn vectors and worker (`semantic.ts`); none, or a missing file, searches on words alone.
 */
export type HistoryPaths = {
	readonly source: string;
	readonly index: string;
	readonly thesaurus?: string;
	readonly vectors?: string;
	readonly socket?: string;
};

type HistoryContext = Pick<PluginContext, "dataDir" | "onClose"> & Partial<Pick<PluginContext, "env" | "workdir">>;

/** Where the thesaurus is for this plugin: `PI_HISTORY_THESAURUS`, else `<workdir>/memory/thesaurus.md`. */
export function thesaurusPath(ctx: HistoryContext): string | undefined {
	if (ctx.workdir === undefined) return undefined;
	const base = { env: ctx.env ?? {}, workdir: ctx.workdir };
	const set = ctx.env?.PI_HISTORY_THESAURUS?.trim();
	return set ? expandPath(set, base) : join(ctx.workdir, THESAURUS_FILE);
}

const text = (value: string) => ({ output: [{ type: "text" as const, text: value }] });

/**
 * The thesaurus at `path` as it is now: read again only when the file's mtime or size changed (the sleep cycle edits
 * it at night, the service runs on), so a call costs one `stat`. A missing file is no thesaurus, until it appears.
 */
export function thesaurusReader(path: string | undefined): () => Thesaurus | undefined {
	let seen: string | undefined;
	let thesaurus: Thesaurus | undefined;
	return () => {
		if (path === undefined) return undefined;
		const stat = statSync(path, { throwIfNoEntry: false });
		const stamp = stat === undefined ? "none" : `${stat.mtimeMs}:${stat.size}`;
		if (stamp !== seen) {
			thesaurus = stat === undefined ? undefined : loadThesaurus(path);
			seen = stamp;
		}
		return thesaurus;
	};
}

/** `history_search` and `history_open` over the durable store, read-only, with the index in its own file. */
export function createHistoryExtension(
	ctx: HistoryContext,
	paths: HistoryPaths = {
		source: join(ctx.dataDir, SOURCE_FILE),
		index: join(ctx.dataDir, INDEX_FILE),
		vectors: join(ctx.dataDir, VECTOR_FILE),
		socket: join(ctx.dataDir, EMBED_SOCKET),
		...(thesaurusPath(ctx) === undefined ? {} : { thesaurus: thesaurusPath(ctx) }),
	},
): Extension {
	let index: HistoryIndex | undefined;
	const thesaurus = thesaurusReader(paths.thesaurus);
	const opened = (): HistoryIndex => {
		index ??= HistoryIndex.open(paths.index, paths.source);
		return index;
	};
	ctx.onClose(() => index?.close());
	const searchTool: ToolRegistration = {
		name: "history_search",
		description:
			"Search our past conversation and your own steps (tool calls, results). Each row: #id, local time, author with origin, thread, match kind (id exact, = all words, ~ another form of a word or spelling of a name, ≈ some words, meaning = a direct turn with a similar meaning), excerpt. Ends with index coverage.",
		parameters: SEARCH_PARAMETERS,
		replay: "safe",
		execute: async (args) => {
			try {
				const asked = args as SearchArgs;
				const semantic =
					paths.vectors === undefined || paths.socket === undefined
						? undefined
						: await semanticFor(
								{ vectors: paths.vectors, socket: paths.socket },
								{ ...asked, query: decodeEntities(asked.query) },
								entryIds(asked.query).length > 0,
							);
				const ix = opened();
				ix.catchUp(CALL_BATCH);
				const found = search(ix, asked, DEFAULT_SETTINGS, thesaurus(), semantic);
				return text(render(ix, args as SearchArgs, found));
			} catch (error) {
				const coverage = index === undefined ? "" : `\n${coverageLine(index.coverage())}`;
				return text(`error: ${errorSummary(error)}${coverage}`);
			}
		},
	};
	const openTool: ToolRegistration = {
		name: "history_open",
		description:
			"Open an entry from history_search by #id: the full original (no thinking) and neighbouring rows of the same conversation, or with episode the whole run.",
		parameters: OPEN_PARAMETERS,
		replay: "safe",
		execute: async (args) => {
			try {
				return text(openEntry(opened(), args as OpenArgs));
			} catch (error) {
				return text(`error: ${errorSummary(error)}`);
			}
		},
	};
	return defineExtension({ name: "history", tools: [searchTool, openTool] });
}

export default (ctx: PluginContext): Extension => {
	configureHistory({
		...(ctx.env.PI_TIMEZONE === undefined ? {} : { timeZone: ctx.env.PI_TIMEZONE }),
		...(ctx.env.PI_HISTORY_OWNER === undefined ? {} : { owner: ctx.env.PI_HISTORY_OWNER }),
	});
	return createHistoryExtension(ctx);
};
