import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { TelegramApiError } from "../../src/telegram/errors.ts";
import { sendKind, sendOnce } from "../../src/telegram/send-file.ts";
import { FakeTelegram } from "../helpers/fake-telegram.ts";

/** The start of an MP4: a `ftyp` box with brand isom. */
function mp4Bytes(): Buffer {
	const box = Buffer.alloc(32);
	box.writeUInt32BE(32, 0);
	box.write("ftypisom", 4, "latin1");
	return box;
}

test("send kind: an MP4 goes as a video, so Telegram's player can pause it", async () => {
	const dir = await mkdtemp(join(tmpdir(), "send-kind-"));
	try {
		const clip = join(dir, "clip.mp4");
		await writeFile(clip, mp4Bytes());
		assert.equal(await sendKind(clip, 32), "video");
		const text = join(dir, "notes.txt");
		await writeFile(text, "ftyp is not at the start here");
		assert.equal(await sendKind(text, 29), "document");

		const port = new FakeTelegram();
		const job = { chatId: 1, path: clip, size: 32, caption: "dance", as: "video" as const };
		assert.equal(await sendOnce(port, job, undefined), "video");
		assert.equal(port.created(1).at(-1)?.kind, "video");

		port.use((call) => {
			if (call.method === "sendVideo") throw new TelegramApiError("sendVideo", 400, "Bad Request: wrong file");
		});
		assert.equal(await sendOnce(port, job, undefined), "document", "a refused video goes as a document");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
