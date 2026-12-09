import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { TelegramApiError } from "../../src/telegram/errors.ts";
import { sendKind, sendOnce } from "../../src/telegram/send-file.ts";
import { FakeTelegram } from "../helpers/fake-telegram.ts";

/** The start of an ISO media file: a `ftyp` box with a major and a compatible brand. */
function ftyp(major: string, compatible = "mp41"): Buffer {
	const box = Buffer.alloc(32);
	box.writeUInt32BE(20, 0);
	box.write(`ftyp${major}`, 4, "latin1");
	box.write(compatible, 16, "latin1");
	return box;
}

test("send kind: an MP4 goes as a video, so Telegram's player can pause it", async () => {
	const dir = await mkdtemp(join(tmpdir(), "send-kind-"));
	try {
		const clip = join(dir, "clip.mp4");
		await writeFile(clip, ftyp("mp42"));
		assert.equal(await sendKind(clip, 32), "video");
		for (const [name, bytes] of [
			["photo.heic", ftyp("heic", "mif1")],
			["photo.avif", ftyp("avif", "mif1")],
			["sound.m4a", ftyp("M4A ")],
			["mixed.mp4", ftyp("isom", "heic")],
		] as const) {
			const path = join(dir, name);
			await writeFile(path, bytes);
			assert.equal(await sendKind(path, 32), "document", `${name} shares the ftyp box but is no video`);
		}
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
