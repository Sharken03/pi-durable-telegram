import assert from "node:assert/strict";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { ConversationId, EntryRecord, Harness } from "@earendil-works/pi-durable";
import { ChatMap, chatKey } from "../../src/channel/docs.ts";
import { type TurnData, TurnEntry } from "../../src/channel/turns.ts";
import { parseTurns, TurnsImported } from "../../src/channel/turns-import.ts";
import { main as pd } from "../../src/plugins/history/pd.ts";
import { CHAT, newFaux, startTestAgent, tempDir } from "../helpers/agent.ts";
import { waitFor } from "../helpers/env.ts";
import { FakeTelegram } from "../helpers/fake-telegram.ts";
import { textUpdate } from "../helpers/updates.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const TOPIC = 9;

async function turnsIn(harness: Harness, conversation: ConversationId): Promise<TurnData[]> {
	const found: EntryRecord[] = [];
	const view = await harness.conversation(conversation, BG);
	let cursor: Parameters<NonNullable<typeof view>["entries"]>[2];
	for (;;) {
		const page = await view?.entries({ order: "ascending" }, 100, cursor, BG);
		found.push(...(page?.items ?? []));
		if (page?.next === undefined) break;
		cursor = page.next;
	}
	return found.filter((entry) => TurnEntry.is(entry)).map((entry) => entry.data as TurnData);
}

test("turns import: old turns become tg.turn entries in order, the file is deleted, and a restart adds none twice", async () => {
	const { dir, cleanup } = await tempDir();
	cleanups.push(cleanup);
	const port = new FakeTelegram();
	const faux = newFaux();
	let t = await startTestAgent({ dir, faux, port });
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/notes", { threadId: TOPIC }));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.startsWith("The notebook is empty")));
	const conversation = (await t.agent.harness.snapshot(ChatMap, BG))?.chats[chatKey(CHAT, TOPIC)] as ConversationId;
	const dataDir = t.agent.config.dataDir;
	await t.close();

	const day = Date.UTC(2026, 10, 20, 12);
	const turns = Array.from({ length: 120 }, (_, i) => ({
		at: day + i * 60_000,
		q: `spørgsmål ${i}`,
		a: `svar ${i}`,
		model: "claude-opus",
		session: "abcdef12-0000",
		tools: i === 0 ? ["Read: src/a.ts", "tænker: skip", `Bash: ${"x".repeat(300)}`] : [],
	}));
	await mkdir(join(dataDir, "turns-import"), { recursive: true });
	const file = join(dataDir, "turns-import", "topic.json");
	await writeFile(file, JSON.stringify({ conversation, turns: [...turns, { q: "no time" }] }));
	t = await startTestAgent({ dir, faux, port });
	await waitFor(async () => !(await stat(file).catch(() => undefined)), { what: "the import file is gone", timeoutMs: 30_000 });
	let kept = await turnsIn(t.agent.harness, conversation);
	assert.equal(kept.length, 120, "every valid turn, the one without a time left out");
	assert.deepEqual(kept.map((turn) => turn.q).slice(0, 2), ["spørgsmål 0", "spørgsmål 1"]);
	assert.equal(kept[0]?.source, "import");
	assert.equal(kept[0]?.tools?.[0], "Read: src/a.ts");
	assert.equal(kept[0]?.tools?.length, 2, "a thought is not a tool call");
	assert.ok((kept[0]?.tools?.[1]?.length ?? 0) <= 160, "a long call is cut");
	assert.equal(kept[1]?.tools, undefined);
	assert.equal((await t.agent.harness.snapshot(TurnsImported, BG))?.files["topic.json"], 120);

	// The same file again, as after a crash before the delete: the count says all are in.
	await t.close();
	await writeFile(file, JSON.stringify({ conversation, turns }));
	t = await startTestAgent({ dir, faux, port });
	cleanups.push(() => t.close());
	await waitFor(async () => !(await stat(file).catch(() => undefined)), { what: "the file is gone again", timeoutMs: 30_000 });
	kept = await turnsIn(t.agent.harness, conversation);
	assert.equal(kept.length, 120, "no turn twice");

	// pd finds a turn by its words and opens it whole.
	const env = { PI_DATA_DIR: dataDir, PI_TIMEZONE: "UTC" };
	const found = await pd(["search", "spørgsmål", "17", "--topic", String(conversation)], env);
	const row = /^#(\d+) · 2026-11-20 12:17 · user · topic \d+ · = · spørgsmål 17$/m.exec(found);
	assert.ok(row !== null, found);
	const opened = await pd(["open", row[1] ?? ""], env);
	assert.match(opened, /tg\.turn · claude-opus · topic \d+\n.*\n---\nUser: spørgsmål 17\n\nAnswer: svar 17\n---/);
	assert.match(await pd(["topics"], env), new RegExp(`^topic ${conversation} · 120 turns · 2026-11-20 12:00 … 2026-11-20 13:59$`));
});

test("parseTurns: only turns with a time, both texts and a model; optional fields only when set", () => {
	assert.equal(parseTurns(JSON.stringify({ turns: [] })), undefined);
	const file = parseTurns(
		JSON.stringify({ conversation: 5, turns: [{ at: 1, q: "q", a: "a", model: "m", effort: "", context: 900 }, { at: 2, q: "q" }] }),
	);
	assert.deepEqual(file, { conversation: 5, turns: [{ at: 1, q: "q", a: "a", model: "m", context: 900, source: "import" }] });
});
