import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { phoneTarget, plainName } from "../../src/plugins/workers/save-to-phone.ts";
import { CHAT, newFaux, startTestAgent, tempDir } from "../helpers/agent.ts";
import { waitFor } from "../helpers/env.ts";
import { FakeTelegram } from "../helpers/fake-telegram.ts";
import { toolCall } from "../helpers/faux-steps.ts";
import { textUpdate } from "../helpers/updates.ts";
import { fakeHomeAgent, PHONE } from "../../ops/bench-phone.ts";

test("save_to_phone: the target is in the topic's project, with the inbox prefix taken off", () => {
	assert.equal(plainName("/w/inbox/2026-11-30/458-tilbud 3193.pdf"), "tilbud 3193.pdf");
	assert.equal(phoneTarget("/w/inbox/d/458-a.pdf", undefined, "/p/sv"), "/p/sv/a.pdf");
	assert.equal(phoneTarget("/w/inbox/d/458-a.pdf", "bilag/", "/p/sv"), "/p/sv/bilag/a.pdf");
	assert.equal(phoneTarget("/w/inbox/d/458-a.pdf", "bilag/faktura.pdf", "/p/sv"), "/p/sv/bilag/faktura.pdf");
	assert.equal(phoneTarget("/w/inbox/d/458-a.pdf", "/p/other/x.pdf", "/p/sv"), "/p/other/x.pdf");
	assert.equal(phoneTarget("/w/inbox/d/458-a.pdf", "chats/x/a.pdf", undefined), "chats/x/a.pdf");
	assert.equal(phoneTarget("/w/inbox/d/458-a.pdf", "chats/x/", undefined), "chats/x/a.pdf");
});

test("save_to_phone: sends the file's bytes as base64, and refuses a file outside the working directory", async () => {
	const { dir, cleanup } = await tempDir();
	const calls: string[] = [];
	const files = new Map<string, string>();
	const home = await fakeHomeAgent(calls, files);
	try {
		const data = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0xfe]);
		await mkdir(join(dir, "work", "inbox", "2026-11-30"), { recursive: true });
		await writeFile(join(dir, "work", "inbox", "2026-11-30", "458-faktura.pdf"), data);
		const port = new FakeTelegram();
		const faux = newFaux();
		faux.setResponses([
			toolCall("save_to_phone", { file: "inbox/2026-11-30/458-faktura.pdf", dest: "chats/sv/bilag/" }),
			toolCall("save_to_phone", { file: "../../etc/passwd" }),
			fauxAssistantMessage("done"),
		]);
		const t = await startTestAgent({
			dir,
			faux,
			port,
			config: { PI_PLUGINS: "workers" },
			deps: { pluginEnv: { PI_WORKERS_URL: home.url, PI_WORKERS_TOKEN: "t" } },
		});
		try {
			await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "gem den"));
			await waitFor(() => port.textsIn(CHAT).includes("done"), { what: "the answer" });
		} finally {
			await t.close();
		}
		assert.equal(calls.filter((call) => call.startsWith("put_project_file")).length, 1, "only the inbox file is sent");
		assert.deepEqual([...files.keys()], [`${PHONE}/chats/sv/bilag/faktura.pdf`]);
		assert.deepEqual(Buffer.from(files.get(`${PHONE}/chats/sv/bilag/faktura.pdf`) ?? "", "latin1"), data);
	} finally {
		home.close();
		await cleanup();
	}
});
