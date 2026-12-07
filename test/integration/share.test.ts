import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { Update } from "grammy/types";
import { asciiTitle, Telegraph } from "../../src/telegram/telegraph.ts";
import { CHAT, newFaux, startTestAgent, type TestAgent, tempDir } from "../helpers/agent.ts";
import { sleep, waitFor } from "../helpers/env.ts";
import { FakeTelegram } from "../helpers/fake-telegram.ts";
import { DATE, textUpdate } from "../helpers/updates.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Call = { method: string; fields: Record<string, string> };

/** Telegraph's API in memory: an account, then pages at telegra.ph/<ascii title>-<n>. */
function fakeTelegraph(calls: Call[]): Telegraph {
	const fake = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		const method = String(input).split("/").at(-1) ?? "";
		const fields = Object.fromEntries(new URLSearchParams(String(init?.body)));
		calls.push({ method, fields });
		const result =
			method === "createAccount"
				? { access_token: "t0k" }
				: { path: `${(fields.title ?? "").replace(/ /g, "-")}-${calls.length}`, url: `https://telegra.ph/${(fields.title ?? "").replace(/ /g, "-")}-${calls.length}` };
		return new Response(JSON.stringify({ ok: true, result }));
	};
	return new Telegraph({ fetch: fake as typeof fetch });
}

async function setup(answers: string[]): Promise<{ t: TestAgent; port: FakeTelegram; calls: Call[] }> {
	const { dir, cleanup } = await tempDir();
	const port = new FakeTelegram();
	const faux = newFaux();
	faux.setResponses(answers.map((answer) => fauxAssistantMessage(answer)));
	const calls: Call[] = [];
	const t = await startTestAgent({ dir, faux, port, deps: { telegraph: fakeTelegraph(calls) } });
	cleanups.push(cleanup, () => t.close());
	return { t, port, calls };
}

function reactionUpdate(messageId: number, emoji: string, old: string[] = []): Update {
	return {
		update_id: 9000 + messageId,
		message_reaction: {
			chat: { id: CHAT, type: "private", first_name: "U" },
			message_id: messageId,
			user: { id: CHAT, is_bot: false, first_name: "U" },
			date: DATE,
			old_reaction: old.map((each) => ({ type: "emoji", emoji: each })),
			new_reaction: [{ type: "emoji", emoji }],
		},
	} as unknown as Update;
}

/** The answer's message: the bot's first message that holds `text`. */
async function answerMessage(port: FakeTelegram, text: string) {
	return waitFor(() => port.created(CHAT).find((m) => m.text.includes(text)));
}

test("/share publishes the last answer on Telegraph and replies with the link", async () => {
	const { t, port, calls } = await setup(["Første svar", "## Væve\n\n| Væv | Pris |\n|---|---|\n| **Ashford** | 1.843 kr. |"]);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "hej"));
	await answerMessage(port, "Første svar");
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "væve?"));
	await answerMessage(port, "Ashford");
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 3, "/share"));
	const link = await waitFor(() => port.created(CHAT).find((m) => m.replyTo === 3)?.text);
	assert.match(link, /^🔗 https:\/\/telegra\.ph\/Vaeve-/);
	const page = calls.find((call) => call.method === "createPage");
	assert.equal(page?.fields.title, "Vaeve", "the address is made from an ASCII title");
	assert.match(page?.fields.content ?? "", /Ashford/);
	assert.match(page?.fields.content ?? "", /"Pris: "/, "the table is a card");
	assert.doesNotMatch(page?.fields.content ?? "", /Første svar/);
	assert.equal(calls.find((call) => call.method === "editPage")?.fields.title, "Væve", "the page shows the real title");
});

test("/share as a reply shares the answer it replies to", async () => {
	const { t, port, calls } = await setup(["Første svar", "Andet svar"]);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "hej"));
	const first = await answerMessage(port, "Første svar");
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "igen"));
	await answerMessage(port, "Andet svar");
	const update = textUpdate(CHAT, 3, "/share") as Update & { message: Record<string, unknown> };
	update.message.reply_to_message = {
		message_id: first.id,
		date: DATE,
		chat: { id: CHAT, type: "private", first_name: "U" },
		from: { id: 1, is_bot: true, first_name: "Bot" },
		text: first.text,
	} as never;
	await t.agent.channel.handleUpdate(update);
	await waitFor(() => port.created(CHAT).find((m) => m.replyTo === 3));
	const page = calls.find((call) => call.method === "createPage");
	assert.match(page?.fields.content ?? "", /Første svar/);
	assert.doesNotMatch(page?.fields.content ?? "", /Andet svar/);
});

test("/share without an answer says so and makes no page", async () => {
	const { t, port, calls } = await setup([]);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/share"));
	const text = await waitFor(() => port.created(CHAT).find((m) => m.replyTo === 1)?.text);
	assert.match(text, /no answer to share/);
	assert.equal(calls.length, 0);
});

test("the ✍️ reaction on an answer replies to it with the link; other reactions do nothing", async () => {
	const { t, port, calls } = await setup(["Svaret her"]);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "hej"));
	const answer = await answerMessage(port, "Svaret her");
	await t.agent.channel.handleUpdate(reactionUpdate(answer.id, "👍"));
	await t.agent.channel.handleUpdate(reactionUpdate(1, "✍️"));
	await sleep(100);
	assert.equal(calls.length, 0, "a 👍, or ✍️ on the user's own message, shares nothing");
	await t.agent.channel.handleUpdate(reactionUpdate(answer.id, "✍️"));
	const link = await waitFor(() => port.created(CHAT).find((m) => m.replyTo === answer.id)?.text);
	assert.match(link, /^🔗 https:\/\/telegra\.ph\//);
	assert.match(calls.find((call) => call.method === "createPage")?.fields.content ?? "", /Svaret her/);
});

test("asciiTitle spells Danish letters out and keeps the title readable", () => {
	assert.equal(asciiTitle("Hobby: Gobelinvæve på gulv"), "Hobby: Gobelinvaeve paa gulv");
	assert.equal(asciiTitle("Café ✍️"), "Cafe");
	assert.equal(asciiTitle("✍️"), "Answer");
});

test("with SHARE_PAGES_URL, /share makes the bot's own HTML page, which keeps the table", async () => {
	const { dir, cleanup } = await tempDir();
	const port = new FakeTelegram();
	const faux = newFaux();
	faux.setResponses([fauxAssistantMessage("## Væve\n\n| Væv | Pris |\n|---|---|\n| **Ashford** <x> | [1.843 kr.](https://skytten.dk) |")]);
	const calls: Call[] = [];
	const pagesPort = 20000 + Math.floor(Math.random() * 20000);
	const t = await startTestAgent({
		dir,
		faux,
		port,
		deps: { telegraph: fakeTelegraph(calls) },
		config: { SHARE_PAGES_URL: "https://share.example.org/", SHARE_PAGES_PORT: String(pagesPort) },
	});
	cleanups.push(cleanup, () => t.close());
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "væve?"));
	await answerMessage(port, "Ashford");
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "/share"));
	const link = await waitFor(() => port.created(CHAT).find((m) => m.replyTo === 2)?.text);
	const id = /^🔗 https:\/\/share\.example\.org\/([A-Za-z0-9_-]{22})$/.exec(link)?.[1];
	assert.ok(id !== undefined, link);
	assert.equal(calls.length, 0, "Telegraph is not used");
	const response = await fetch(`http://127.0.0.1:${pagesPort}/${id}`);
	assert.equal(response.status, 200);
	assert.match(response.headers.get("content-security-policy") ?? "", /default-src 'none'/);
	const page = await response.text();
	assert.match(page, /<title>Væve<\/title>/);
	assert.match(page, /<table><thead><tr><th>Væv<\/th><th>Pris<\/th><\/tr><\/thead>/);
	assert.match(page, /<td><b>Ashford<\/b> &lt;x&gt;<\/td>/, "the answer's text is escaped");
	assert.match(page, /<a href="https:\/\/skytten\.dk" rel="noopener noreferrer">1\.843 kr\.<\/a>/);
	assert.equal((await fetch(`http://127.0.0.1:${pagesPort}/${"A".repeat(22)}`)).status, 404);
	assert.equal((await fetch(`http://127.0.0.1:${pagesPort}/../durable.sqlite`)).status, 404);
});
