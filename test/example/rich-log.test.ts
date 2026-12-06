import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { TelegramApiError } from "../../src/telegram/errors.ts";
import type { TelegramPort } from "../../src/telegram/port.ts";
import { richRejectLog } from "../../src/telegram/rich-log.ts";
import { tempDir } from "../helpers/agent.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

const quiet = { info() {}, warn() {}, error() {}, debug() {} } as never;

/** A port whose sends fail with `error` while `text` contains "bad", and answer 7 otherwise. */
function failing(error: Error): TelegramPort {
	return {
		sendMessage: async (_chat: number, text: string) => {
			if (text.includes("bad")) throw error;
			return 7;
		},
		editMessageText: async () => {
			throw error;
		},
	} as unknown as TelegramPort;
}

test("rich reject log: a refused rich message is one JSON line with Telegram's words; others are not written", async () => {
	const temp = await tempDir();
	cleanups.push(temp.cleanup);
	const file = join(temp.dir, "rich-rejected.jsonl");
	const refused = new TelegramApiError("sendRichMessage", 400, "Bad Request: can't parse rich message: table in a list");
	const port = richRejectLog(failing(refused), file, quiet, () => Date.UTC(2026, 11, 6, 9, 36));
	assert.equal(await port.sendMessage(1, "good", { rich: true }), 7);
	await assert.rejects(port.sendMessage(1, "a bad table", { rich: true }), refused);
	await assert.rejects(port.sendMessage(1, "bad html", { html: true }), refused, "an HTML send is not written");
	await assert.rejects(port.editMessageText(1, 5, "bad edit", { rich: true }), refused);
	const lines = (await readFile(file, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
	assert.deepEqual(lines, [
		{
			at: "2026-12-06T09:36:00.000Z",
			method: "sendMessage",
			chat: 1,
			code: 400,
			description: "Bad Request: can't parse rich message: table in a list",
			chars: 11,
			text: "a bad table",
		},
		{
			at: "2026-12-06T09:36:00.000Z",
			method: "editMessageText",
			chat: 1,
			code: 400,
			description: "Bad Request: can't parse rich message: table in a list",
			chars: 8,
			text: "bad edit",
		},
	]);
	const other = richRejectLog(failing(new TelegramApiError("sendRichMessage", 429, "Too Many Requests")), file, quiet);
	await assert.rejects(other.sendMessage(1, "bad", { rich: true }));
	assert.equal((await readFile(file, "utf8")).trim().split("\n").length, 2, "only a 400 is written");
});

test("rich reject log: a full file drops its older half before a new line", async () => {
	const temp = await tempDir();
	cleanups.push(temp.cleanup);
	const file = join(temp.dir, "rich-rejected.jsonl");
	const old = Array.from({ length: 20 }, (_, i) => JSON.stringify({ n: i, pad: "x".repeat(30_000) })).join("\n");
	await writeFile(file, `${old}\n`);
	const port = richRejectLog(failing(new TelegramApiError("sendRichMessage", 400, "Bad Request")), file, quiet);
	await assert.rejects(port.sendMessage(1, "bad", { rich: true }));
	const lines = (await readFile(file, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
	assert.deepEqual(lines.slice(0, -1).map((line) => line.n), [10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
	assert.equal(lines.at(-1).text, "bad");
});
