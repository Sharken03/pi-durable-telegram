import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, test } from "node:test";
import { format as formatCost } from "../../src/channel/commands/cost.ts";
import { CHAT, newFaux, startTestAgent, type TestAgent, tempDir } from "../helpers/agent.ts";
import { waitFor } from "../helpers/env.ts";
import { FakeTelegram } from "../helpers/fake-telegram.ts";
import { textUpdate } from "../helpers/updates.ts";

/** The phone's home-agent, cut down to `get_balances` and the handshake the client needs. */
type Phone = { url: string; calls: string[]; close(): Promise<void> };

async function phone(answer: unknown): Promise<Phone> {
	const calls: string[] = [];
	let id = 0;
	const server: Server = createServer((request, response) => {
		let body = "";
		request.on("data", (chunk) => {
			body += String(chunk);
		});
		request.on("end", () => {
			const message = JSON.parse(body === "" ? "{}" : body) as {
				id?: number;
				method?: string;
				params?: { name?: string };
			};
			const send = (payload: unknown) => {
				response.writeHead(200, { "content-type": "application/json", "mcp-session-id": "s" });
				response.end(JSON.stringify(payload));
			};
			if (message.method === "initialize") {
				send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18", capabilities: {} } });
				return;
			}
			if (message.method === "notifications/initialized") {
				response.writeHead(202);
				response.end();
				return;
			}
			calls.push(message.params?.name ?? "?");
			send({
				jsonrpc: "2.0",
				id: ++id,
				result: { content: [{ type: "text", text: JSON.stringify(answer) }] },
			});
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as AddressInfo).port;
	return {
		url: `http://127.0.0.1:${port}/mcp`,
		calls,
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}

const BALANCES = [
	{ account: "deepseek", balance: "DS: $21.13", age_seconds: 0 },
	{ account: "openrouter", balance: "OR: $0.21", age_seconds: 0 },
	{ account: "openrouter_free", balance: "OR: 135/1000 (01:00)", age_seconds: 0 },
	{ account: "claude", balance: "Claude: 5h 0% · 7d 100% (Mon 04:00)", age_seconds: 187 },
	{ account: "claude_2", balance: "Claude 2: login expired" },
	{ account: "agy", balance: "agy: Gemini 99% · Claude/GPT 0% (Wed 16:49)", age_seconds: 0 },
];

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup(pluginEnv: Record<string, string>): Promise<{ t: TestAgent; port: FakeTelegram }> {
	const { dir, cleanup } = await tempDir();
	const port = new FakeTelegram();
	const t = await startTestAgent({
		dir,
		faux: newFaux(),
		port,
		config: { PI_PLUGINS: "workers" },
		deps: { pluginEnv },
	});
	cleanups.push(cleanup, () => t.close());
	return { t, port };
}

test("/cost shows the balances, the plans and the weekly quota from the phone", async () => {
	const fake = await phone(BALANCES);
	cleanups.push(() => fake.close());
	const { t, port } = await setup({ PI_WORKERS_URL: fake.url, PI_WORKERS_TOKEN: "t" });
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/cost"));
	await waitFor(() => port.textsIn(CHAT).length > 0, { what: "the answer to /cost" });
	assert.equal(
		port.textsIn(CHAT)[0],
		[
			"DS: $21.13 · OR: $0.21 · OR: 135/1000 (01:00)",
			"Claude 1: 5h 0% · 7d 100% (Mon 04:00)",
			"Claude 2 (app): login expired",
			"agy: Gemini 99% · Claude/GPT 0% (Wed 16:49)",
			"Bot name: Claude usage, at most every 60 min (/cost off, /cost every <min>)",
		].join("\n"),
	);
	assert.deepEqual(fake.calls, ["get_balances"], "one call, nothing else");
});

test("/cost marks an account the phone could not read", async () => {
	const fake = await phone([{ account: "deepseek", balance: "DS: $5.00" }, { account: "claude", error: "TimeoutExpired" }]);
	cleanups.push(() => fake.close());
	const { t, port } = await setup({ PI_WORKERS_URL: fake.url, PI_WORKERS_TOKEN: "t" });
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/cost"));
	await waitFor(() => port.textsIn(CHAT).length > 0, { what: "the answer" });
	const text = port.textsIn(CHAT)[0] ?? "";
	assert.match(text, /^DS: \$5\.00 · OR: \? · OR: \?$/m, "a missing account is a question mark");
	assert.match(text, /^Claude 1: \?$/m);
	assert.match(text, /^Claude 2 \(app\): \?$/m);
});

test("/cost says so when the plugin is off", async () => {
	const { t, port } = await setup({});
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/cost"));
	await waitFor(() => port.textsIn(CHAT).length > 0, { what: "the answer" });
	// The plugin reports the missing token as a notice, and /cost has nothing to ask.
	assert.match(port.textsIn(CHAT).join("\n"), /no token|No phone connection/);
});

test("/cost shows both Claude accounts and marks the one in use and the app's", () => {
	const lines = (claude: string, claude2: string) =>
		formatCost([
			{ account: "deepseek", balance: "DS: $19.15" },
			{ account: "claude", balance: claude },
			{ account: "claude_2", balance: claude2 },
			{ account: "agy", balance: "agy: Gemini 58%" },
		]).split("\n");
	assert.deepEqual(lines("Claude: 5h 0% · 7d 100% (Mon 04:00)", "Claude 2: 5h 28% (16:39) · 7d 14% (Sat 23:59)").slice(1, 4), [
		"Claude 1: 5h 0% · 7d 100% (Mon 04:00)",
		"Claude 2 (active, app): 5h 28% (16:39) · 7d 14% (Sat 23:59)",
		"agy: Gemini 58%",
	]);
	assert.deepEqual(lines("Claude: 5h 10% (14:00) · 7d 20% (Fri 09:00)", "Claude 2: 5h 28% · 7d 14%").slice(1, 3), [
		"Claude 1: 5h 10% (14:00) · 7d 20% (Fri 09:00)",
		"Claude 2 (active, app): 5h 28% · 7d 14%",
	], "account 2 goes first while it has room");
	assert.deepEqual(lines("Claude: 5h 10% (14:00) · 7d 20%", "Claude 2: 5h 3% · 7d 97% (Sun 00:00)").slice(1, 3), [
		"Claude 1 (active): 5h 10% (14:00) · 7d 20%",
		"Claude 2 (app): 5h 3% · 7d 97% (Sun 00:00)",
	], "account 1 when account 2 is used up");
	assert.deepEqual(lines("Claude: 5h 96% (13:10) · 7d 50%", "Claude 2: 5h 100% (16:39) · 7d 14%").slice(1, 3), [
		"Claude 1: 5h 96% (13:10) · 7d 50%",
		"Claude 2 (app): 5h 100% (16:39) · 7d 14%",
	], "no account with room: none is active");
});

test("/cost off puts the old bot name back, /cost on shows the usage again", async () => {
	const fake = await phone([
		{ account: "claude", balance: "Claude: 5h 0% · 7d 16% (Mon 04:00)" },
		{ account: "claude_2", balance: "Claude 2: 5h 66% (11:40) · 7d 82% (Sun 00:00)" },
	]);
	cleanups.push(() => fake.close());
	const { t, port } = await setup({ PI_WORKERS_URL: fake.url, PI_WORKERS_TOKEN: "t" });
	port.name = "Ork";
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/cost off"));
	await waitFor(() => port.textsIn(CHAT).length > 0, { what: "the answer to the first /cost off" });
	assert.equal(port.textsIn(CHAT)[0], "Off. The bot name was not changed.");
	port.messages.clear();
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 4, "/cost on"));
	await waitFor(() => port.textsIn(CHAT).length > 0, { what: "the answer to /cost on" });
	assert.equal(port.name, "66/82% · 0/16%", "account 2 is active, so it goes first");
	assert.match(port.textsIn(CHAT)[0] ?? "", /^On: the bot name is "66\/82% · 0\/16%"/);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "/cost off"));
	await waitFor(() => port.textsIn(CHAT).length > 1, { what: "the answer to /cost off" });
	assert.equal(port.name, "Ork", "the name read before the first change");
	assert.match(port.textsIn(CHAT)[1] ?? "", /^Off: the bot name is "Ork" again/);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 3, "/cost"));
	await waitFor(() => port.textsIn(CHAT).length > 2, { what: "the answer to /cost" });
	assert.match(port.textsIn(CHAT)[2] ?? "", /^Bot name: plain \(\/cost on shows Claude usage\)$/m);
	assert.deepEqual(port.names, ["66/82% · 0/16%", "Ork"]);
});

test("/cost every sets how often the bot name may change, and /cost shows it", async () => {
	const fake = await phone([{ account: "claude", balance: "Claude: 5h 0% · 7d 16%" }]);
	cleanups.push(() => fake.close());
	const { t, port } = await setup({ PI_WORKERS_URL: fake.url, PI_WORKERS_TOKEN: "t" });
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/cost every 3"));
	await waitFor(() => port.textsIn(CHAT).length > 0, { what: "the answer to /cost every 3" });
	assert.match(port.textsIn(CHAT)[0] ?? "", /^The bot name changes at most every 3 min/);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "/cost every 0x10"));
	await waitFor(() => port.textsIn(CHAT).length > 1, { what: "the answer to /cost every 0x10" });
	assert.match(port.textsIn(CHAT)[1] ?? "", /^Give whole minutes from 1 to 1440/);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 3, "/cost"));
	await waitFor(() => port.textsIn(CHAT).length > 2, { what: "the answer to /cost" });
	assert.match(port.textsIn(CHAT)[2] ?? "", /^Bot name: Claude usage, at most every 3 min/m);
});

test("/cost shows the ChatGPT plan between Claude and agy when the phone reads it", () => {
	const base = [
		{ account: "deepseek", balance: "DS: $19.15" },
		{ account: "claude", balance: "Claude: 5h 0% · 7d 10%" },
		{ account: "claude_2", balance: "Claude 2: 5h 28% · 7d 14%" },
	];
	const agy = { account: "agy", balance: "agy: Gemini 58%" };
	assert.deepEqual(
		formatCost([...base, { account: "codex", balance: "Codex: 5h 12% (16:39) · 7d 3%" }, agy]).split("\n").slice(3),
		["Codex: 5h 12% (16:39) · 7d 3%", "agy: Gemini 58%"],
	);
	assert.deepEqual(formatCost([...base, { account: "codex", balance: null, error: "HTTP 429" }, agy]).split("\n").slice(3), [
		"Codex: ?",
		"agy: Gemini 58%",
	]);
	assert.deepEqual(formatCost([...base, agy]).split("\n").slice(3), ["agy: Gemini 58%"], "an older phone sends no Codex line");
});
