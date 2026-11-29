import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { type FauxResponseFactory, type FauxResponseStep, fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ConversationId } from "@earendil-works/pi-durable";
import { REMIND_CANCEL_DATA, renderReminders } from "../../src/channel/commands/reminders.ts";
import { ChatMap, chatKey } from "../../src/channel/docs.ts";
import { pendingReminders, type Reminder } from "../../src/plugins/reminders/task.ts";
import { CHAT, newFaux, startTestAgent, tempDir } from "../helpers/agent.ts";
import { sleep, waitFor } from "../helpers/env.ts";
import { FakeTelegram, markupOf } from "../helpers/fake-telegram.ts";
import { toolCall } from "../helpers/faux-steps.ts";
import { callbackUpdate, textUpdate } from "../helpers/updates.ts";

const TZ = "Europe/Copenhagen";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** The scripted answers, then `(end of script)` for any request the test did not expect. */
function scripted(script: FauxResponseStep[]): FauxResponseStep[] {
	let i = 0;
	const step: FauxResponseFactory = (...args) => {
		const next = script[i++] ?? fauxAssistantMessage("(end of script)");
		return typeof next === "function" ? next(...args) : next;
	};
	return Array.from({ length: 24 }, () => step);
}

const reminder = (overrides: Partial<Reminder>): Reminder => ({
	text: "call mom",
	next: Date.UTC(2026, 10, 29, 8, 0),
	wall: "09:00",
	tz: TZ,
	setAt: Date.UTC(2026, 10, 29, 7, 0),
	...overrides,
});

test("renderReminders: one line each with local time, repeat and text; a Cancel button per reminder", () => {
	const view = renderReminders([
		["r2", reminder({ text: "stretch", next: Date.UTC(2026, 10, 29, 9, 30), every: "daily" })],
		["r7", reminder({ text: "drink water", every: 15 })],
	]);
	assert.match(view.text, /^Reminders \(2\):\n/);
	assert.match(view.text, /r2 {2}Sun 2026-11-29 10:30 {2}daily {2}stretch/);
	assert.match(view.text, /r7 {2}.*every 15 min {2}drink water/);
	assert.deepEqual(view.buttons.map((row) => row[0]?.data), [REMIND_CANCEL_DATA + "r2", REMIND_CANCEL_DATA + "r7"]);
	assert.deepEqual(renderReminders([]), {
		text: 'No reminders. Ask me to set one: "remind me in 10 minutes".',
		buttons: [],
	});
});

test("renderReminders: a long text is clipped to one short line", () => {
	const long = "a".repeat(200);
	const view = renderReminders([["r1", reminder({ text: long })]]);
	const line = view.text.split("\n")[1] ?? "";
	assert.ok(line.length < 120, line);
	assert.match(line, /a…$/);
});

test("renderReminders: a long list fits one Telegram message and names how many are left out", () => {
	const items = Array.from({ length: 100 }, (_, i) => [`r${i + 1}`, reminder({ text: "x".repeat(200) })] as const);
	const view = renderReminders(items);
	assert.ok(view.text.length <= 4096, String(view.text.length));
	assert.match(view.text, /^Reminders \(100\):\n/);
	assert.match(view.text, /\n… and \d+ more$/);
	assert.equal(view.buttons.length, 20);
});

test("/reminders lists the reminders of the chat; a Cancel tap ends one and shows the rest", async () => {
	const { dir, cleanup } = await tempDir();
	cleanups.push(cleanup);
	const port = new FakeTelegram();
	const faux = newFaux();
	faux.setResponses(
		scripted([
			toolCall("remind", { op: "add", text: "call mom", in: 10 }),
			toolCall("remind", { op: "add", text: "stretch", in: 60, every: "daily" }),
			fauxAssistantMessage("Two reminders set."),
		]),
	);
	const t = await startTestAgent({
		dir,
		faux,
		port,
		config: { PI_PLUGINS: "reminders" },
		deps: { pluginEnv: { PI_TIMEZONE: TZ } },
	});
	cleanups.push(() => t.close());
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "remind me to call mom and to stretch"));
	await waitFor(() => port.textsIn(CHAT).includes("Two reminders set."), { what: "the answer that set them" });

	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "/reminders"));
	const list = await waitFor(
		() => port.created(CHAT).find((message) => message.text.startsWith("Reminders (2):")),
		{ what: "the reminder list" },
	);
	assert.equal(list.replyTo, 2);
	assert.equal(list.silent, true);
	assert.match(list.text, /call mom/);
	assert.match(list.text, /stretch/);
	const cancel = list.buttons?.[0]?.[0];
	assert.ok(cancel !== undefined);
	assert.match(cancel.data, new RegExp(`^${REMIND_CANCEL_DATA}r\\d+$`));

	await t.agent.channel.handleUpdate(callbackUpdate(CHAT, list.id, cancel.data, { markup: markupOf(list) }));
	await waitFor(() => port.messages.get(list.id)?.text.startsWith("Reminders (1):"), { what: "the shorter list" });
	assert.ok(
		port.textsIn(CHAT).some((text) => text.startsWith("Cancelled r") && text.endsWith(": call mom")),
		port.textsIn(CHAT).join("\n---\n"),
	);
	const root = (await t.agent.harness.snapshot(ChatMap, BG))?.chats[chatKey(CHAT)] as ConversationId;
	const left = await pendingReminders(t.agent.harness, root, BG);
	assert.deepEqual(left.map(([, entry]) => entry.text), ["stretch"]);

	// A second tap on the same button finds no such reminder: the list stays and nothing reaches the model.
	await t.agent.channel.handleUpdate(callbackUpdate(CHAT, list.id, cancel.data));
	await sleep(200);
	assert.ok(port.messages.get(list.id)?.text.startsWith("Reminders (1):"));
	assert.equal((await pendingReminders(t.agent.harness, root, BG)).length, 1);
	assert.ok(!port.textsIn(CHAT).includes("(end of script)"), port.textsIn(CHAT).join("\n---\n"));
});

test("/reminders says there is nothing when no reminder is pending, and shows no buttons", async () => {
	const { dir, cleanup } = await tempDir();
	cleanups.push(cleanup);
	const port = new FakeTelegram();
	const faux = newFaux();
	faux.setResponses(scripted([fauxAssistantMessage("(unused)")]));
	const t = await startTestAgent({ dir, faux, port, config: { PI_PLUGINS: "reminders" } });
	cleanups.push(() => t.close());
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/reminders"));
	const message = await waitFor(
		() => port.created(CHAT).find((each) => each.text.startsWith("No reminders.")),
		{ what: "the empty list" },
	);
	assert.equal(message.buttons, undefined);
	assert.equal(port.textsIn(CHAT).includes("(end of script)"), false);
});
