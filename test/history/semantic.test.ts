import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, test } from "node:test";
import { HistoryIndex } from "../../src/plugins/history/index-db.ts";
import { DEFAULT_SETTINGS, render, search, semanticLine } from "../../src/plugins/history/search.ts";
import { fuse, queryVector, semanticApplies, semanticFor, VectorStore } from "../../src/plugins/history/semantic.ts";
import { type Fixture, MAIN, makeSource } from "./fixture.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	for (const close of cleanups.splice(0).reverse()) await close();
});

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "semantic-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

const unit = (...xs: number[]): Float32Array => {
	const n = Math.hypot(...xs);
	return new Float32Array(xs.map((x) => x / n));
};

/** A vector file as the worker writes it. */
function vectorFile(dir: string, rows: readonly { id: number; conversation: number; ts: number; v: Float32Array }[]) {
	const path = join(dir, "history-vec.sqlite");
	const db = new DatabaseSync(path);
	db.exec(`pragma journal_mode = wal;
		create table meta(key text primary key, value text not null);
		create table vec(entry_id integer primary key, conversation_id integer not null, ts integer not null, v blob not null);`);
	const insert = db.prepare("insert into vec values (?, ?, ?, ?)");
	for (const r of rows) insert.run(r.id, r.conversation, r.ts, new Uint8Array(r.v.buffer));
	db.close();
	return path;
}

/** A fake worker on a Unix socket: `answer` gives the line it sends back, or undefined for no answer. */
async function fakeWorker(dir: string, answer: (text: string) => string | undefined): Promise<string> {
	const path = join(dir, "embed.sock");
	const server: Server = createServer((socket) => {
		socket.setEncoding("utf8");
		let buffer = "";
		socket.on("data", (chunk: string) => {
			buffer += chunk;
			const end = buffer.indexOf("\n");
			if (end < 0) return;
			const line = answer((JSON.parse(buffer.slice(0, end)) as { text: string }).text);
			if (line !== undefined) socket.write(`${line}\n`);
		});
		socket.on("error", () => {});
	});
	await new Promise<void>((resolve) => server.listen(path, resolve));
	cleanups.push(() => new Promise((resolve) => server.close(resolve)));
	return path;
}

const vectorAnswer = (v: Float32Array) => JSON.stringify({ v: Buffer.from(v.buffer).toString("base64"), model: "e5s.test" });

test("fuse: reciprocal rank fusion, the meaning list counts twice", () => {
	assert.deepEqual(fuse([1, 2, 3], []), [1, 2, 3]);
	// 9 is first by meaning (2/11) and beats 1, first by words only (1/11)
	assert.deepEqual(fuse([1, 2], [9, 2]).slice(0, 2), [2, 9], "2 is in both lists");
	assert.deepEqual(fuse([1], [9]), [9, 1]);
	// only the first 30 rows of a list count
	const long = Array.from({ length: 40 }, (_, i) => i + 100);
	assert.equal(fuse(long, []).length, 30);
});

test("semanticApplies: talk or all, any author, no #id", () => {
	assert.equal(semanticApplies({ query: "x" }, false), true);
	assert.equal(semanticApplies({ query: "x", mode: "all" }, false), true);
	assert.equal(semanticApplies({ query: "x", mode: "work" }, false), false);
	assert.equal(semanticApplies({ query: "x", author: "human" }, false), false);
	assert.equal(semanticApplies({ query: "#12" }, true), false);
});

test("VectorStore.rank: hubness, topic filter and days filter", () => {
	const dir = tempDir();
	const day = (d: number) => Date.UTC(2026, 11, d, 12);
	// Topic 1 has three turns near (1, 0, 0) and one outlier at (0, 1, 0), so its mean is near (0.75, 0.26, 0).
	const path = vectorFile(dir, [
		{ id: 1, conversation: 1, ts: day(1), v: unit(1, 0, 0) },
		{ id: 2, conversation: 1, ts: day(1), v: unit(1, 0.05, 0) },
		{ id: 3, conversation: 1, ts: day(2), v: unit(1, 0, 0.05) },
		{ id: 4, conversation: 1, ts: day(3), v: unit(0, 1, 0) },
		{ id: 5, conversation: 2, ts: day(3), v: unit(0.9, 0.44, 0) },
	]);
	const store = VectorStore.open(path);
	assert.ok(store !== undefined);
	cleanups.push(() => store.close());
	assert.equal(store.count(), 5);
	// cosine alone: 2 (0.83), 1 (0.80), 3, 4 (0.60); minus half the cosine with the mean: 4 (0.47), 2 (0.45), 1 (0.43)
	const query = unit(0.8, 0.6, 0);
	const topic1 = store.rank(query, { conversation: 1 });
	assert.deepEqual(topic1.slice(0, 3), [4, 2, 1]);
	assert.equal(store.rank(query, {}).length, 5);
	assert.deepEqual(store.rank(query, { conversation: 2 }), [5]);
	assert.deepEqual(store.rank(query, { conversation: 1 }, 2).length, 2);
	assert.deepEqual(new Set(store.rank(query, { since: "2026-12-02", until: "2026-12-02" })), new Set([3]));
	// the days filter does not change the mean: turn 3's score is the same as in the full list
	assert.deepEqual(
		store.rank(query, { conversation: 1, since: "2026-12-02" }),
		store.rank(query, { conversation: 1 }).filter((id) => id === 3 || id === 4),
	);
	assert.equal(VectorStore.open(join(dir, "missing.sqlite")), undefined);
});

test("queryVector: the vector, a worker error, no answer and no socket", async () => {
	const dir = tempDir();
	const v = unit(3, 4);
	const socket = await fakeWorker(dir, (text) =>
		text === "slow" ? undefined : text === "bad" ? JSON.stringify({ error: "too long" }) : vectorAnswer(v),
	);
	assert.deepEqual(await queryVector(socket, "ovn"), v);
	assert.equal(await queryVector(socket, "bad"), "worker: too long");
	assert.equal(await queryVector(socket, "slow", 100), "no answer in 100 ms");
	assert.match(String(await queryVector(join(dir, "none.sock"), "x", 500)), /^worker: E/);
});

test("semanticFor: off without a vector file, an error for an empty file, the ranked ids with a worker", async () => {
	const dir = tempDir();
	const socket = await fakeWorker(dir, () => vectorAnswer(unit(0, 1)));
	const missing = { vectors: join(dir, "none.sqlite"), socket };
	assert.equal(await semanticFor(missing, { query: "x" }, false), undefined);
	const emptyDir = tempDir();
	const empty = { vectors: vectorFile(emptyDir, []), socket };
	assert.deepEqual(await semanticFor(empty, { query: "x" }, false), { error: "no turn vectors yet" });
	const paths = {
		vectors: vectorFile(dir, [
			{ id: 7, conversation: 1, ts: 1, v: unit(1, 0) },
			{ id: 8, conversation: 2, ts: 1, v: unit(0, 1) },
		]),
		socket,
	};
	assert.equal(await semanticFor(paths, { query: "x", mode: "work" }, false), undefined);
	assert.deepEqual(await semanticFor(paths, { query: "x" }, false), { ranked: [8, 7], turns: 2 });
	const dead = await semanticFor({ ...paths, socket: join(dir, "none.sock") }, { query: "x" }, false);
	assert.ok(dead !== undefined && "error" in dead);
});

// Direct turns as the bot writes them; ids above the fixture's.
const turn = (id: number, q: string, a: string, minute: number) => ({
	kind: "tg.turn",
	data: { at: Date.UTC(2026, 11, 4, 9, minute), started: Date.UTC(2026, 11, 4, 9, minute), q, a, model: "claude/opus" },
	id,
});

function turnIndex(): { fx: Fixture; ix: HistoryIndex } {
	const fx = makeSource(0);
	const insert = fx.db.prepare("insert into entries values (?, ?, null, ?, ?)");
	const turns = [
		turn(5001, "Hvad koster ovnen hos Proshop?", "Den koster 4.999 kr.", 1),
		turn(5002, "Skal taget på skuret skrues fast?", "Ja, med fastlock-skruer i hver anden bølge.", 2),
		turn(5003, "Hvordan holder jeg varmen i stuen?", "Slå udligning fra og hæv sætpunktet.", 3),
	];
	for (const t of turns) insert.run(t.id, MAIN, t.id * 3, JSON.stringify(t));
	const ix = HistoryIndex.open(fx.index, fx.source);
	ix.buildAll();
	cleanups.push(() => {
		ix.close();
		fx.db.close();
		fx.cleanup();
	});
	return { fx, ix };
}

test("search with meaning: word rows and meaning-only rows fused, the line under the coverage", () => {
	const { ix } = turnIndex();
	// "ovnen" matches 5001 by words; the meaning list adds 5003 first and 5001 second
	const result = search(ix, { query: "ovnen" }, DEFAULT_SETTINGS, undefined, { ranked: [5003, 5001], turns: 3 });
	assert.deepEqual(
		result.hits.map((h) => [h.entryId, h.match]).filter(([, m]) => m === "meaning"),
		[[5003, "meaning"]],
	);
	assert.equal(result.hits[0]?.entryId, 5001, "in both lists, so first");
	const meaningRow = result.hits.find((h) => h.match === "meaning");
	assert.match(meaningRow?.snippet ?? "", /varmen i stuen.*→.*udligning/s);
	const text = render(ix, { query: "ovnen" }, result);
	assert.match(text, /meaning search: 3 turns indexed$/);
	assert.deepEqual(semanticLine({ semantic: { error: "no answer in 3000 ms" } }), ["meaning search: off (no answer in 3000 ms)"]);
	assert.deepEqual(semanticLine({}), []);
});

test("search with meaning: no word match gives the meaning rows and says so; an #id row stays first", () => {
	const { ix } = turnIndex();
	const none = search(ix, { query: "radiator" }, DEFAULT_SETTINGS, undefined, { ranked: [5003, 5002], turns: 3 });
	assert.deepEqual(
		none.hits.map((h) => h.entryId),
		[5003, 5002],
	);
	assert.equal(none.status, "weak");
	assert.match(render(ix, { query: "radiator" }, none), /no word match; turns with a similar meaning:/);
	const byId = search(ix, { query: "#5002" }, DEFAULT_SETTINGS, undefined, { ranked: [5003], turns: 3 });
	assert.equal(byId.hits[0]?.entryId, 5002);
	assert.equal(byId.hits[0]?.match, "id");
	// a meaning search that is off leaves the word search as it is
	const off = search(ix, { query: "radiator" }, DEFAULT_SETTINGS, undefined, { error: "x" });
	assert.equal(off.hits.length, 0);
	assert.deepEqual(off.semantic, { error: "x" });
});
