import { existsSync } from "node:fs";
import { createConnection } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { localDay } from "./locale.ts";
import type { SearchArgs } from "./search.ts";

/**
 * Meaning search over direct turns: the query vector comes from the resident worker (`ops/embed/worker.py`) over a
 * Unix socket, the turn vectors from the worker's own file, read-only. Measured on 213 questions (recall eval of
 * 19/12-2026): BM25 alone 115 in the top 5, this fusion 163.
 */
export const VECTOR_FILE = "history-vec.sqlite";
export const EMBED_SOCKET = "embed.sock";

export const SEMANTIC = {
	/** A turn's score is its cosine minus this share of its dot product with the mean vector of its topic (hubness). */
	hub: 0.5,
	/** Reciprocal rank fusion: score = Σ weight / (k + rank). */
	k: 10,
	/** The meaning list counts twice the word list. */
	weight: 2,
	/** Rows of each list that take part in the fusion. */
	depth: 30,
	/** A query vector that takes longer gives a word-only search. */
	timeoutMs: 3000,
} as const;

/** Entry ids by meaning, best first, and how many turns have a vector (in all topics); or why there is no meaning search. */
export type Semantic = { readonly ranked: readonly number[]; readonly turns: number } | { readonly error: string };

/** The query vector from the worker; an error text when the socket is missing, slow or answers with an error. */
export function queryVector(socketPath: string, text: string, timeoutMs: number = SEMANTIC.timeoutMs) {
	return new Promise<Float32Array | string>((resolve) => {
		let buffer = "";
		let settled = false;
		const done = (value: Float32Array | string) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			socket.destroy();
			resolve(value);
		};
		const socket = createConnection(socketPath);
		const timer = setTimeout(() => done(`no answer in ${timeoutMs} ms`), timeoutMs);
		socket.setEncoding("utf8");
		socket.on("connect", () => socket.write(`${JSON.stringify({ text })}\n`));
		socket.on("data", (chunk: string) => {
			buffer += chunk;
			const end = buffer.indexOf("\n");
			if (end < 0) return;
			try {
				const answer = JSON.parse(buffer.slice(0, end)) as { v?: string; error?: string };
				if (typeof answer.v !== "string") return done(`worker: ${answer.error ?? "no vector"}`);
				const bytes = Buffer.from(answer.v, "base64");
				// a copy: the decoded buffer need not be aligned for a Float32Array view
				done(new Float32Array(new Uint8Array(bytes).buffer));
			} catch (error) {
				done(`worker: ${String(error)}`);
			}
		});
		socket.on("error", (error: NodeJS.ErrnoException) => done(`worker: ${error.code ?? error.message}`));
		socket.on("close", () => done("worker closed the connection"));
	});
}

type VecRow = { entry_id: number; conversation_id: number; ts: number; v: Uint8Array };

const dot = (a: Float32Array, b: Float32Array): number => {
	let s = 0;
	for (let i = 0; i < a.length; i++) s += (a[i] ?? 0) * (b[i] ?? 0);
	return s;
};

const asVector = (blob: Uint8Array): Float32Array =>
	new Float32Array(blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength));

/** The worker's turn vectors, opened read-only; the worker writes them in WAL mode. */
export class VectorStore {
	readonly db: DatabaseSync;

	private constructor(db: DatabaseSync) {
		this.db = db;
	}

	/** Undefined when the worker has not made the file yet. */
	static open(path: string): VectorStore | undefined {
		if (!existsSync(path)) return undefined;
		return new VectorStore(new DatabaseSync(path, { readOnly: true }));
	}

	count(): number {
		return (this.db.prepare("select count(*) n from vec").get() as { n: number }).n;
	}

	/**
	 * The `depth` best turns for `query` within the conversation and days of `args`. A topic's mean vector is made of
	 * all its turns, also those outside the days asked for, so the days filter does not change a turn's correction.
	 */
	rank(query: Float32Array, args: Pick<SearchArgs, "conversation" | "since" | "until">, depth: number = SEMANTIC.depth) {
		const rows = (
			args.conversation === undefined
				? this.db.prepare("select entry_id, conversation_id, ts, v from vec").all()
				: this.db.prepare("select entry_id, conversation_id, ts, v from vec where conversation_id = ?").all(args.conversation)
		) as VecRow[];
		const vectors = rows.map((r) => asVector(r.v));
		const means = new Map<number, { sum: Float32Array; n: number }>();
		rows.forEach((row, i) => {
			const v = vectors[i] as Float32Array;
			let m = means.get(row.conversation_id);
			if (m === undefined) {
				m = { sum: new Float32Array(v.length), n: 0 };
				means.set(row.conversation_id, m);
			}
			for (let j = 0; j < v.length; j++) m.sum[j] = (m.sum[j] ?? 0) + (v[j] ?? 0);
			m.n++;
		});
		const from = args.since ? localDay(args.since) : -Infinity;
		const to = args.until ? localDay(args.until, true) : Infinity;
		const scored: { id: number; s: number }[] = [];
		rows.forEach((row, i) => {
			if (row.ts < from || row.ts >= to) return;
			const v = vectors[i] as Float32Array;
			const m = means.get(row.conversation_id);
			const hub = m === undefined ? 0 : dot(v, m.sum) / m.n;
			scored.push({ id: row.entry_id, s: dot(v, query) - SEMANTIC.hub * hub });
		});
		return scored
			.sort((a, b) => b.s - a.s || b.id - a.id)
			.slice(0, depth)
			.map((x) => x.id);
	}

	close(): void {
		if (this.db.isOpen) this.db.close();
	}
}

/** Reciprocal rank fusion of the word list and the meaning list (entry ids), best first. */
export function fuse(
	words: readonly number[],
	meaning: readonly number[],
	k: number = SEMANTIC.k,
	weight: number = SEMANTIC.weight,
): number[] {
	const score = new Map<number, number>();
	const add = (list: readonly number[], w: number) =>
		list.slice(0, SEMANTIC.depth).forEach((id, rank) => score.set(id, (score.get(id) ?? 0) + w / (k + rank + 1)));
	add(words, 1);
	add(meaning, weight);
	return [...score.keys()].sort((a, b) => (score.get(b) ?? 0) - (score.get(a) ?? 0));
}

/** Whether a search takes part: talk or all, any author, and no `#id` lookup. */
export function semanticApplies(args: SearchArgs, hasIds: boolean): boolean {
	return (args.mode ?? "talk") !== "work" && (args.author ?? "any") === "any" && !hasIds;
}

/**
 * The meaning list for a search, or why there is none: no vector file (the worker is not set up), an empty one, or a
 * worker that does not answer. Never throws: the search then runs on words alone.
 */
export async function semanticFor(
	paths: { readonly vectors: string; readonly socket: string },
	args: SearchArgs,
	hasIds: boolean,
): Promise<Semantic | undefined> {
	if (!semanticApplies(args, hasIds)) return undefined;
	let store: VectorStore | undefined;
	try {
		store = VectorStore.open(paths.vectors);
		if (store === undefined) return undefined;
		const turns = store.count();
		if (turns === 0) return { error: "no turn vectors yet" };
		const vector = await queryVector(paths.socket, args.query);
		if (typeof vector === "string") return { error: vector };
		return { ranked: store.rank(vector, args), turns };
	} catch (error) {
		return { error: String(error) };
	} finally {
		store?.close();
	}
}
