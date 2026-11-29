import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { effectivePlugins, readSwitches, SWITCHES_FILE } from "../../src/plugins/switches.ts";
import { CHAT, newFaux, startTestAgent, tempDir } from "../helpers/agent.ts";
import { waitFor } from "../helpers/env.ts";
import { FakeTelegram } from "../helpers/fake-telegram.ts";
import { lastToolResult, observe, textOf, toolCall } from "../helpers/faux-steps.ts";
import { textUpdate } from "../helpers/updates.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

test("effectivePlugins: the env list, without plugins switched off, then those switched on in built-in order", () => {
	assert.deepEqual(effectivePlugins(["mcp", "workers"], {}), ["mcp", "workers"]);
	assert.deepEqual(effectivePlugins(["search", "mcp", "workers"], { reminders: true, search: false }), ["mcp", "workers", "reminders"]);
	assert.deepEqual(effectivePlugins(["reminders"], { reminders: true }), ["reminders"], "no plugin twice");
});

test("readSwitches: only booleans for built-in names; a missing or broken file is no switches", async () => {
	const { dir, cleanup } = await tempDir();
	cleanups.push(cleanup);
	assert.deepEqual(readSwitches(dir), {});
	await writeFile(join(dir, SWITCHES_FILE), JSON.stringify({ reminders: true, "@evil/pkg": true, mcp: "yes" }));
	assert.deepEqual(readSwitches(dir), { reminders: true });
	await writeFile(join(dir, SWITCHES_FILE), "{ broken");
	assert.deepEqual(readSwitches(dir), {});
});

test("set_plugin: switches a built-in on, writes the file and restarts once; the same switch again restarts nothing", async () => {
	const { dir, cleanup } = await tempDir();
	const port = new FakeTelegram();
	const faux = newFaux();
	const results: string[] = [];
	const keep = (messages: Parameters<typeof lastToolResult>[0]) => results.push(textOf(lastToolResult(messages) as never));
	faux.setResponses([
		toolCall("set_plugin", { name: "reminders", on: true }),
		observe(keep, toolCall("set_plugin", { name: "reminders", on: true })),
		observe(keep, toolCall("set_plugin", { name: "nope", on: true })),
		observe(keep, fauxAssistantMessage("done")),
	]);
	const restarts: string[] = [];
	const t = await startTestAgent({ dir, faux, port, deps: { restart: (reason) => restarts.push(reason) } });
	cleanups.push(cleanup, () => t.close());
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "slå påmindelser til"));
	await waitFor(() => port.textsIn(CHAT).includes("done"), { what: "the answer" });
	await waitFor(() => restarts.length === 1, { what: "the restart", timeoutMs: 6000 });
	assert.match(results[0] ?? "", /^reminders is switched on\. The bot restarts/);
	assert.match(results[1] ?? "", /^reminders is switched on but did not load/, "no plugin loaded until the restart");
	assert.match(results[2] ?? "", /^Unknown plugin "nope"/);
	assert.deepEqual(restarts, ["plugin reminders on"]);
	assert.deepEqual(JSON.parse(await readFile(join(dir, "data", SWITCHES_FILE), "utf8")), { reminders: true });
});

test("/plugins: each built-in is loaded, failed with its reason, or off", async () => {
	const { formatPlugins } = await import("../../src/channel/commands/plugins.ts");
	const text = formatPlugins({
		loaded: ["mcp", "search", "./mine.ts"],
		problems: [
			{ plugin: "search", reason: "no provider", quiet: true },
			{ plugin: "workers", reason: "did not load: no token" },
		],
	});
	assert.match(text, /^✅ mcp$/m);
	assert.match(text, /^✅ search · no provider$/m);
	assert.match(text, /^❌ workers · did not load: no token$/m);
	assert.match(text, /^⚪ reminders · off$/m);
	assert.match(text, /^✅ \.\/mine\.ts$/m, "a plugin that is not built in is listed too");
});
