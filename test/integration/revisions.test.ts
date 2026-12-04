import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, test } from "node:test";
import { DATABASE_FILE } from "../../src/agent/open.ts";
import { CHAT, newFaux, startTestAgent, tempDir } from "../helpers/agent.ts";
import { waitFor } from "../helpers/env.ts";
import { FakeTelegram } from "../helpers/fake-telegram.ts";
import { textUpdate } from "../helpers/updates.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Stored revisions per document kind, read from the closed database. */
function revisions(dir: string): Map<string, number> {
	const db = new DatabaseSync(join(dir, "data", DATABASE_FILE), { readOnly: true });
	try {
		const sql =
			"SELECT d.kind AS kind, count(*) AS n FROM document_revisions r " +
			"JOIN documents d ON d.id = r.document_id GROUP BY d.kind";
		const rows = db.prepare(sql).all() as { kind: string; n: number }[];
		return new Map(rows.map((row) => [JSON.parse(row.kind) as string, Number(row.n)]));
	} finally {
		db.close();
	}
}

test("storage keeps one revision of a topic's settings, however often they change", async () => {
	const { dir, cleanup } = await tempDir();
	const port = new FakeTelegram();
	const t = await startTestAgent({ dir, faux: newFaux(), port });
	cleanups.push(cleanup);
	let update = 1;
	for (const level of ["on", "off", "full", "on", "off"]) {
		await t.agent.channel.handleUpdate(textUpdate(CHAT, update++, `/verbose ${level}`));
		await waitFor(() => port.textsIn(CHAT).filter((text) => text.startsWith("Verbose:")).length === update - 1, {
			what: `/verbose ${level}`,
		});
	}
	await t.close();
	const stored = revisions(dir);
	assert.equal(stored.get("tg.settings"), 1, "each change replaces the one stored value");
	assert.ok((stored.get("tg.intake") ?? 0) <= 64, "a ring keeps at most one base and its deltas");
});
