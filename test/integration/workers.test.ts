import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, test } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall, type Message } from "@earendil-works/pi-ai";
import { AnswerMessages, ChatMap, ChatSettings, chatKey, TopicNames } from "../../src/channel/docs.ts";
import { Notes } from "../../src/channel/notes.ts";
import { PROJECT_RULES } from "../../src/channel/seed.ts";
import { setPriceTiming } from "../../src/plugins/workers/direct-price.ts";
import { Memory } from "../../src/channel/memory.ts";
import { type TurnData, TurnEntry } from "../../src/channel/turns.ts";
import { CHAT, newFaux, startTestAgent, type TestAgent, tempDir } from "../helpers/agent.ts";
import { waitFor } from "../helpers/env.ts";
import { FakeTelegram, markupOf } from "../helpers/fake-telegram.ts";
import { lastUserText } from "../helpers/faux-steps.ts";
import { callbackUpdate, documentUpdate, photoUpdate, stoppedUpdate, textUpdate, topicUpdate } from "../helpers/updates.ts";

/** A stand-in for the phone's home-agent: the MCP handshake and the tools the workers plugin calls. */
type Fake = { url: string; calls: { name: string; args: Record<string, unknown> }[]; close(): Promise<void> };

async function fakeHomeAgent(
	options: {
		statuses?: string[];
		started?: Record<string, unknown>;
		/** Answers for tools beyond the default set, or in place of one: the live-process tools of the contract. */
		answers?: Record<string, (args: Record<string, unknown>) => unknown>;
	} = {},
): Promise<Fake> {
	const calls: { name: string; args: Record<string, unknown> }[] = [];
	const statuses = [...(options.statuses ?? ["running", "running", "done"])];
	const answers: Record<string, (args: Record<string, unknown>) => unknown> = {
		start_agent: (args) => ({
			id: "w1",
			cwd: String(args.cwd ?? "/work"),
			model: "deepseek/deepseek-flash",
			status: "running",
			...options.started,
		}),
		agent_status: (args) => {
			if (args.worker_id === undefined) return { running: 0, max: 2, workers: [] };
			const status = statuses.length > 1 ? statuses.shift() : statuses[0];
			return { id: args.worker_id, status, seconds: 4, ...(status === "done" ? { exit: 0 } : {}) };
		},
		agent_result: () => '<worker_log id="w1" status="done" exit="0">\nWORKER OK\n</worker_log>',
		stop_agent: () => ({ id: "w1", status: "stopped" }),
		send_to_agent: () => ({ id: "w1", status: "running" }),
		...options.answers,
	};
	let nextId = 0;
	const server: Server = createServer((request, response) => {
		let body = "";
		request.on("data", (chunk) => {
			body += String(chunk);
		});
		request.on("end", async () => {
			const message = JSON.parse(body === "" ? "{}" : body) as {
				id?: number;
				method?: string;
				params?: { name?: string; arguments?: Record<string, unknown> };
			};
			const send = (payload: unknown) => {
				response.writeHead(200, { "content-type": "application/json", "mcp-session-id": "test-session" });
				response.end(JSON.stringify(payload));
			};
			if (message.method === "initialize") {
				send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "fake", version: "1" } } });
				return;
			}
			if (message.method === "notifications/initialized") {
				response.writeHead(202);
				response.end();
				return;
			}
			const name = message.params?.name ?? "";
			const args = message.params?.arguments ?? {};
			calls.push({ name, args });
			const answer = answers[name];
			if (answer === undefined) {
				send({ jsonrpc: "2.0", id: ++nextId, result: { content: [{ type: "text", text: "no such tool" }], isError: true } });
				return;
			}
			let result: unknown;
			try {
				// An answer may be a promise: a slow phone.
				result = await answer(args);
			} catch (error) {
				// A tool that throws is an MCP tool error, as home-agent reports a refused call.
				send({ jsonrpc: "2.0", id: ++nextId, result: { content: [{ type: "text", text: (error as Error).message }], isError: true } });
				return;
			}
			send({
				jsonrpc: "2.0",
				id: ++nextId,
				result: { content: [{ type: "text", text: typeof result === "string" ? result : JSON.stringify(result) }] },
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

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup(
	fake: Fake,
	options: { threadId?: number; start?: (user: string) => Parameters<typeof fauxToolCall>[1] } = {},
	extra: Record<string, string> = {},
): Promise<{ t: TestAgent; port: FakeTelegram; seen: string[]; toolResults: string[] }> {
	const { dir, cleanup } = await tempDir();
	const port = new FakeTelegram();
	const seen: string[] = [];
	const toolResults: string[] = [];
	const faux = newFaux();
	// One router for every request: the wake, the tool result and the first message are told apart by what arrived,
	// so extra turns (a retried request, for instance) do not run off the end of a fixed list.
	const step = (context: { messages: readonly Message[] }) => {
		const messages = context.messages;
		const last = messages.at(-1);
		const user = lastUserText(messages);
		seen.push(user);
		if (user.startsWith("[worker")) return fauxAssistantMessage("Got it.");
		if (last?.role === "toolResult") {
			const content = (last as unknown as { content?: unknown }).content;
			toolResults.push(typeof content === "string" ? content : JSON.stringify(content ?? ""));
			return fauxAssistantMessage("Started w1.");
		}
		const args = options.start?.(user) ?? { task: "read README", cwd: "/work/hub" };
		return fauxAssistantMessage([fauxToolCall("start_worker", args, { id: "c1" })], {
			stopReason: "toolUse",
		});
	};
	faux.setResponses(Array.from({ length: 40 }, () => step));
	const t = await startTestAgent({
		dir,
		faux,
		port,
		config: { PI_PLUGINS: "workers", ...extra },
		deps: {
			pluginEnv: {
				PI_WORKERS_URL: fake.url,
				PI_WORKERS_TOKEN: "test-token",
				PI_WORKERS_POLL_MS: "100",
			},
		},
	});
	cleanups.push(cleanup, () => t.close());
	return { t, port, seen, toolResults };
}

const toolResult = (port: FakeTelegram): string => port.textsIn(CHAT).join("\n");

/** Every text the bot sent to CHAT, also of messages deleted since (/tidy notes deletes passing notices). */
function sentIn(port: FakeTelegram): string[] {
	return port.calls.filter((call) => call.method === "sendMessage" && call.chatId === CHAT).map((call) => call.text ?? "");
}

test("start_worker starts on the phone and the result lands in the chat by itself", async () => {
	const fake = await fakeHomeAgent();
	cleanups.push(() => fake.close());
	const { t, port, seen } = await setup(fake);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "start a worker in hub"));
	await waitFor(() => port.textsIn(CHAT).includes("Got it."), { what: "the worker's result as a message" });
	const names = fake.calls.map((call) => call.name);
	assert.equal(names[0], "start_agent", "it starts once");
	assert.equal(names.at(-1), "agent_result", "it reads the log when the worker is done");
	assert.ok(
		names.filter((name) => name === "agent_status").length >= 2,
		`it polls while the worker runs: ${names.join(", ")}`,
	);
	assert.equal(fake.calls[0]?.args.cwd, "/work/hub", "the directory is passed through");
	assert.ok(
		port.textsIn(CHAT).includes("Started w1."),
		`the chat is told the worker started: ${JSON.stringify(port.textsIn(CHAT))}`,
	);
	assert.match(seen[2] ?? "", /^\[worker w1 done, 4s, \/work\/hub\]/, "the wake names the worker, its time and directory");
	assert.match(seen[2] ?? "", /<worker_log[^>]*>\nWORKER OK/, "the log arrives as framed data");
	assert.equal(port.created(CHAT).at(-1)?.threadId, undefined, "the general chat has no thread");
});

test("in a topic the worker's result arrives in that topic", async () => {
	const fake = await fakeHomeAgent({ statuses: ["running", "done"] });
	cleanups.push(() => fake.close());
	const { t, port } = await setup(fake, { threadId: 21 });
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "start a worker in hub", { threadId: 21 }));
	await waitFor(() => port.created(CHAT).some((message) => message.text === "Got it."), { what: "the answer" });
	const answer = port.created(CHAT).find((message) => message.text === "Got it.");
	assert.equal(answer?.threadId, 21, "the wake belongs to the topic that started the worker");
	const progress = port.created(CHAT).find((message) => message.text.includes("w1 ·"));
	assert.equal(progress?.threadId, 21, "the progress message is in the same topic");
});

test("worker_status, worker_result, worker_send and worker_stop reach the phone", async () => {
	const fake = await fakeHomeAgent({ statuses: ["done"] });
	cleanups.push(() => fake.close());
	const { dir, cleanup } = await tempDir();
	const port = new FakeTelegram();
	const faux = newFaux();
	faux.setResponses([
		fauxAssistantMessage(
			[
				fauxToolCall("worker_status", {}, { id: "s1" }),
				fauxToolCall("worker_result", { worker_id: "w1", lines: 5 }, { id: "r1" }),
				fauxToolCall("worker_send", { worker_id: "w1", text: "again" }, { id: "m1" }),
				fauxToolCall("worker_stop", { worker_id: "w1" }, { id: "x1" }),
			],
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage("done"),
		// worker_send watches the worker again, so its result wakes the chat once more.
		fauxAssistantMessage("Got it."),
	]);
	const t = await startTestAgent({
		dir,
		faux,
		port,
		config: { PI_PLUGINS: "workers" },
		deps: { pluginEnv: { PI_WORKERS_URL: fake.url, PI_WORKERS_TOKEN: "t", PI_WORKERS_POLL_MS: "100" } },
	});
	cleanups.push(cleanup, () => t.close());
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "how is it going"));
	await waitFor(() => port.textsIn(CHAT).includes("done"), { what: "the answer" });
	assert.deepEqual(
		[...new Set(fake.calls.map((call) => call.name))].sort(),
		["agent_result", "agent_status", "send_to_agent", "stop_agent"],
	);
	assert.equal(fake.calls.find((call) => call.name === "agent_result")?.args.worker_id, "w1");
	assert.deepEqual(fake.calls.find((call) => call.name === "agent_result")?.args, { worker_id: "w1", lines: 5 });
});

test("without a token the plugin says so and registers no worker tools", async () => {
	const { dir, cleanup } = await tempDir();
	const port = new FakeTelegram();
	const t = await startTestAgent({
		dir,
		faux: newFaux(),
		port,
		config: { PI_PLUGINS: "workers" },
		deps: { pluginEnv: { PI_WORKERS_TOKEN: "" } },
	});
	cleanups.push(cleanup, () => t.close());
	assert.match(t.logs.join("\n"), /workers.*no token|no token.*workers/s, "the problem is reported once");
});

test("the start answer names the model the phone chose and what it passed over", async () => {
	// The phone picks when the model is left out; its answer carries the choice and the skips, and the bot shows both.
	const fake = await fakeHomeAgent({
		started: {
			model: "agy/gemini-3.8-flash-medium",
			skipped: ["claude/sonnet: plan window 100% used", "claude2/sonnet: limit reached: weekly limit until Sun 00:00"],
		},
	});
	cleanups.push(() => fake.close());
	const { t, toolResults } = await setup(fake);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "start a worker in hub"));
	await waitFor(() => toolResults.some((text) => text.includes("Past over")), { what: "the answer naming the choice" });
	const sent = fake.calls[0];
	assert.equal(sent?.args.model, undefined, "the bot leaves the choice to the phone");
	const answer = toolResults.find((text) => text.includes("Past over")) ?? "";
	assert.match(answer, /agy\/gemini-3\.8-flash-medium/);
	assert.match(answer, /Past over: claude\/sonnet: plan window 100% used; claude2\/sonnet: limit reached/);
});

/** A chat whose model makes the given tool calls on the first message and then answers each wake and result. */
async function chatWith(fake: Fake, calls: ReturnType<typeof fauxToolCall>[]) {
	const { dir, cleanup } = await tempDir();
	const port = new FakeTelegram();
	const seen: string[] = [];
	const toolResults: string[] = [];
	const faux = newFaux();
	let first = true;
	const step = (context: { messages: readonly Message[] }) => {
		const last = context.messages.at(-1);
		const user = lastUserText(context.messages);
		seen.push(user);
		if (last?.role === "toolResult") {
			const content = (last as unknown as { content?: unknown }).content;
			toolResults.push(typeof content === "string" ? content : JSON.stringify(content ?? ""));
			return fauxAssistantMessage("ok");
		}
		if (!first) return fauxAssistantMessage("Got it.");
		first = false;
		return fauxAssistantMessage(calls, { stopReason: "toolUse" });
	};
	faux.setResponses(Array.from({ length: 40 }, () => step));
	const t = await startTestAgent({
		dir,
		faux,
		port,
		config: { PI_PLUGINS: "workers" },
		deps: { pluginEnv: { PI_WORKERS_URL: fake.url, PI_WORKERS_TOKEN: "t", PI_WORKERS_POLL_MS: "100" } },
	});
	cleanups.push(cleanup, () => t.close());
	return { t, port, seen, toolResults };
}

/** A live worker from the contract's fixtures: a turn runs, then it is idle with its session open. */
const live = (status: string, extra: Record<string, unknown> = {}) => ({
	id: "w1",
	status,
	model: "claude/sonnet",
	cwd: "/work/hub",
	turns: 1,
	seconds: 12.4,
	transport: "stream-json",
	turn_active: status === "running",
	delivery: status === "running" ? "steer" : "next_turn",
	...extra,
});

test("T-worker-progress: one progress message per worker, edited to its end state", async () => {
	let polls = 0;
	const fake = await fakeHomeAgent({
		answers: {
			agent_status: (args) => (args.worker_id === undefined ? { running: 0, max: 2, workers: [] } : live(++polls > 3 ? "idle" : "running")),
			worker_progress: () => ({ ...live("running"), progress: ["bash: npm test", `edit: src/app.ts <${polls}>`], truncated: false }),
		},
	});
	cleanups.push(() => fake.close());
	const { t, port, seen } = await setup(fake);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "start a worker in hub"));
	await waitFor(() => port.textsIn(CHAT).includes("Got it."), { what: "the worker's result" });
	const progress = port.created(CHAT).filter((message) => message.text.includes("w1 ·"));
	assert.equal(progress.length, 1, `one progress message: ${JSON.stringify(port.textsIn(CHAT))}`);
	const message = progress[0];
	assert.equal(message?.html, true);
	assert.equal(message?.silent, true, "progress makes no sound");
	assert.match(message?.text ?? "", /^<b>✅ w1 · claude\/sonnet · hub · done<\/b>$/, "the end state replaces the lines");
	assert.ok(
		port.calls.some((call) => call.method === "sendMessage" && /^<b>⏳ w1 · [^<]*working<\/b>\n🔧 Senest: edit · app\.ts &lt;\d&gt;$/.test(call.text ?? "")),
		"while it works the message shows the head line and the latest tool: all tool lines need /verbose full",
	);
	assert.equal(fake.calls.find((call) => call.name === "worker_progress")?.args.lines, 100, "on asks for 100 lines");
	assert.match(seen.find((text) => text.startsWith("[worker")) ?? "", /^\[worker w1 done, 12s/, "an idle live worker wakes the chat as done");
});

test("T-worker-store: polls wait in memory and store next to nothing; a restart goes on with the same message", async () => {
	let polls = 0;
	let done = false;
	const fake = await fakeHomeAgent({
		answers: {
			agent_status: (args) => {
				if (args.worker_id === undefined) return { running: 0, max: 2, workers: [] };
				polls++;
				return live(done ? "idle" : "running");
			},
			worker_progress: () => ({ ...live("running"), progress: ["bash: npm test"], truncated: false }),
		},
	});
	cleanups.push(() => fake.close());
	const { dir, cleanup } = await tempDir();
	cleanups.push(cleanup);
	const port = new FakeTelegram();
	const faux = newFaux();
	faux.setResponses(
		Array.from({ length: 20 }, () => (context: { messages: readonly Message[] }) => {
			if (lastUserText(context.messages).startsWith("[worker")) return fauxAssistantMessage("Got it.");
			if (context.messages.at(-1)?.role === "toolResult") return fauxAssistantMessage("Started w1.");
			return fauxAssistantMessage([fauxToolCall("start_worker", { task: "read README", cwd: "/work/hub" }, { id: "c1" })], { stopReason: "toolUse" });
		}),
	);
	const start = () =>
		startTestAgent({
			dir,
			faux,
			port,
			config: { PI_PLUGINS: "workers" },
			deps: { pluginEnv: { PI_WORKERS_URL: fake.url, PI_WORKERS_TOKEN: "test-token", PI_WORKERS_POLL_MS: "100" } },
		});
	const commits = () => {
		const db = new DatabaseSync(join(dir, "data", "durable.sqlite"), { readOnly: true });
		try {
			return (db.prepare("select next_seq n from durable_metadata").get() as { n: number }).n;
		} finally {
			db.close();
		}
	};
	const progress = () => port.created(CHAT).filter((message) => message.text.includes("w1 ·"));
	const first = await start();
	let open = true;
	const stop = async () => {
		if (open) await first.close();
		open = false;
	};
	cleanups.push(stop);
	await first.agent.channel.handleUpdate(textUpdate(CHAT, 1, "start a worker in hub"));
	await waitFor(() => progress().length === 1 && port.textsIn(CHAT).includes("Started w1."), { what: "the progress message" });
	// The message id and the delivered answer are stored by then: what follows is polling only.
	const settled = polls + 10;
	await waitFor(() => polls >= settled, { what: "ten polls" });
	const before = commits();
	const from = polls;
	await waitFor(() => polls >= from + 20, { what: "twenty more polls" });
	const stored = commits() - before;
	assert.ok(stored <= 2, `20 polls stored ${stored} commits`);
	await stop();

	const restarted = polls;
	const second = await start();
	cleanups.push(() => second.close());
	await waitFor(() => polls > restarted + 2, { what: "the watch goes on after a restart" });
	done = true;
	await waitFor(() => port.textsIn(CHAT).includes("Got it."), { what: "the worker's result" });
	assert.equal(progress().length, 1, "the restarted watch edits the same message");
	assert.match(progress()[0]?.text ?? "", /done<\/b>$/);
	assert.equal(second.fatal.length, 0);
});

test("T-worker-progress-old-phone: a phone without worker_progress shows the head line only and still posts the result", async () => {
	const fake = await fakeHomeAgent();
	cleanups.push(() => fake.close());
	const { t, port } = await setup(fake);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "start a worker in hub"));
	await waitFor(() => port.textsIn(CHAT).includes("Got it."), { what: "the worker's result" });
	assert.ok(fake.calls.some((call) => call.name === "worker_progress"), "the bot asked for progress");
	assert.equal(
		port.created(CHAT).filter((message) => message.text.includes("w1 ·")).length,
		1,
		"the head line alone still shows, without lines",
	);
});

test("T-worker-steer: worker_send while it runs shows the phone's note and watches the worker again", async () => {
	let sent = false;
	const fake = await fakeHomeAgent({
		answers: {
			send_to_agent: () => {
				sent = true;
				return { ...live("running"), delivery: "steer", note: "beskeden blev foldet ind i den kørende tur" };
			},
			agent_status: (args) => (args.worker_id === undefined ? { running: 1, max: 2, workers: [] } : live(sent ? "idle" : "running")),
			worker_progress: () => ({ ...live("running"), progress: [] }),
		},
	});
	cleanups.push(() => fake.close());
	const { t, port, seen, toolResults } = await chatWith(fake, [
		fauxToolCall("worker_send", { worker_id: "w1", text: "use pnpm, not npm" }, { id: "m1" }),
	]);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "tell it to use pnpm"));
	await waitFor(() => seen.some((text) => text.startsWith("[worker w1")), { what: "the result of the steered turn" });
	assert.match(toolResults[0] ?? "", /w1: steer \(beskeden blev foldet ind i den kørende tur\)/, "the note is shown as the phone wrote it");
	assert.deepEqual(fake.calls.find((call) => call.name === "send_to_agent")?.args, { worker_id: "w1", text: "use pnpm, not npm" });
	assert.ok(port.textsIn(CHAT).length > 0);
});

test("T-worker-interrupt: the turn stops and the answer says the session is open", async () => {
	const fake = await fakeHomeAgent({
		answers: { worker_interrupt: () => ({ ...live("idle"), stop_reason: "cancelled", alive: true }) },
	});
	cleanups.push(() => fake.close());
	const { t, toolResults } = await chatWith(fake, [fauxToolCall("worker_interrupt", { worker_id: "w1" }, { id: "i1" })]);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "stop that turn"));
	await waitFor(() => toolResults.length > 0, { what: "the interrupt answer" });
	assert.match(toolResults[0] ?? "", /w1: the turn was stopped; the session is still open/);
	assert.deepEqual(fake.calls.map((call) => call.name), ["worker_interrupt"], "only the turn is stopped, not the worker");
});

test("T-worker-stalled: a stalled worker wakes the chat with the offer to stop it or go on", async () => {
	const fake = await fakeHomeAgent({
		answers: {
			agent_status: (args) =>
				args.worker_id === undefined ? { running: 0, max: 2, workers: [] } : live("stalled", { transport: "rpc", model: "deepseek/deepseek-flash" }),
		},
	});
	cleanups.push(() => fake.close());
	const { t, port, seen } = await setup(fake);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "start a worker in hub"));
	await waitFor(() => port.textsIn(CHAT).includes("Got it."), { what: "the wake" });
	const wake = seen.find((text) => text.startsWith("[worker")) ?? "";
	assert.match(wake, /^\[worker w1 stalled/);
	assert.match(wake, /offer to stop it with worker_stop, or to send it a message with worker_send/);
});

test("T-worker-progress-verbose: /verbose off shows no progress message, full asks the phone for 25 lines", async () => {
	let polls = 0;
	const fake = await fakeHomeAgent({
		answers: {
			agent_status: (args) => (args.worker_id === undefined ? { running: 0, max: 2, workers: [] } : live(++polls > 3 ? "idle" : "running")),
			worker_progress: () => ({ ...live("running"), progress: ["bash: npm test"] }),
		},
	});
	cleanups.push(() => fake.close());
	const { t, port } = await setup(fake);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/verbose off"));
	await waitFor(() => port.textsIn(CHAT).includes("Verbose: off."), { what: "the setting" });
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "start a worker in hub"));
	await waitFor(() => port.textsIn(CHAT).includes("Got it."), { what: "the worker's result" });
	assert.equal(port.created(CHAT).filter((message) => message.text.includes("w1 ·")).length, 0, "no progress message");
	assert.equal(fake.calls.filter((call) => call.name === "worker_progress").length, 0, "the phone is not asked for lines");

	polls = 0;
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 3, "/verbose full"));
	await waitFor(() => port.textsIn(CHAT).includes("Verbose: full."), { what: "the setting" });
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 4, "start a worker in hub"));
	await waitFor(() => fake.calls.some((call) => call.name === "worker_progress"), { what: "a progress read" });
	assert.equal(fake.calls.find((call) => call.name === "worker_progress")?.args.lines, 25, "full asks for 25 lines");
});

test("T-worker-turn-over: status running with turn_active false ends the watch as done, without waiting for idle", async () => {
	let polls = 0;
	const fake = await fakeHomeAgent({
		answers: {
			agent_status: (args) =>
				args.worker_id === undefined
					? { running: 0, max: 2, workers: [] }
					: live("running", ++polls > 2 ? { turn_active: false, delivery: "next_turn" } : {}),
			worker_progress: () => ({ ...live("running"), progress: ["bash: sleep 8"] }),
		},
	});
	cleanups.push(() => fake.close());
	const { t, port, seen } = await setup(fake);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "start a worker in hub"));
	await waitFor(() => port.textsIn(CHAT).includes("Got it."), { what: "the worker's result" });
	const message = port.created(CHAT).find((created) => created.text.includes("w1 ·"));
	assert.match(message?.text ?? "", /^<b>✅ w1 · claude\/sonnet · hub · done<\/b>$/);
	assert.match(seen.find((text) => text.startsWith("[worker")) ?? "", /^\[worker w1 done, 12s/);
	assert.equal(polls, 4, "the turn ended on poll 3; poll 4 is the end read for the result");
});

test("T-worker-rich: a worker in a rich chat still gets its progress message, not a draft", async () => {
	// The regression this guards: the draft gate once suppressed the message for every rich chat (the default), so a
	// worker showed nothing between start and result.
	let polls = 0;
	const fake = await fakeHomeAgent({
		answers: {
			start_agent: () => ({ id: "w1", cwd: "/work/hub", model: "claude/sonnet", status: "running" }),
			agent_status: (args) =>
				args.worker_id === undefined
					? { running: 0, max: 2, workers: [] }
					: live(++polls > 2 ? "idle" : "running", { model: "claude/sonnet" }),
			worker_progress: () => ({ progress: ["Read: README.md"], turn_events: 1 }),
		},
	});
	cleanups.push(() => fake.close());
	const { t, port } = await setup(fake, {}, { TELEGRAM_RICH: "auto" });
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "start a worker in hub"));
	await waitFor(() => port.created(CHAT).some((message) => /✅ w1 · claude\/sonnet · hub · done/.test(message.text)), {
		what: "the progress message",
	});
	assert.ok(
		port.drafts.every((draft) => !draft.markdown.includes("w1 ·")),
		"a watched worker sends no draft of its own: the head line is a message",
	);
});

test("T-worker-typing: a worker the bot started shows typing in the chat while it runs", async () => {
	let polls = 0;
	const fake = await fakeHomeAgent({
		answers: {
			start_agent: () => ({ id: "w1", cwd: "/work/hub", model: "claude/sonnet", status: "running" }),
			agent_status: (args) =>
				args.worker_id === undefined
					? { running: 0, max: 2, workers: [] }
					: live(++polls > 2 ? "idle" : "running", { model: "claude/sonnet" }),
		},
	});
	cleanups.push(() => fake.close());
	const { t, port } = await setup(fake);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "start a worker in hub"));
	await waitFor(() => port.created(CHAT).some((message) => /✅ w1 · claude\/sonnet · hub · done/.test(message.text)), {
		what: "the progress message",
	});
	const sent = port.calls.findIndex((call) => call.method === "sendMessage" && /w1 ·/.test(call.text ?? ""));
	assert.ok(sent >= 0, "the progress message was sent");
	assert.ok(
		port.calls.slice(sent + 1).some((call) => call.method === "sendChatAction"),
		"typing shows again after the progress message, which cleared it",
	);
});

test("T-worker-effort: effort goes to the phone only when set, and the head line shows it", async () => {
	let polls = 0;
	const fake = await fakeHomeAgent({
		answers: {
			start_agent: (args) => ({
				id: "w1",
				cwd: "/work/hub",
				model: "claude/opus",
				status: "running",
				effort: args.effort ?? null,
				...(args.effort ? { note: `agy has no effort setting; ${String(args.effort)} was ignored` } : {}),
			}),
			agent_status: (args) =>
				args.worker_id === undefined
					? { running: 0, max: 2, workers: [] }
					: live(++polls > 2 ? "idle" : "running", { model: "claude/opus", effort: "high" }),
		},
	});
	cleanups.push(() => fake.close());
	const { t, port, toolResults } = await setup(fake, {
		start: (user) => {
			const args: Parameters<typeof fauxToolCall>[1] = { task: user, cwd: "/work/hub" };
			if (user.includes("fix")) args.effort = "high";
			return args;
		},
	});
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "fix the bug"));
	await waitFor(() => fake.calls.filter((call) => call.name === "start_agent").length === 1, { what: "first start" });
	assert.equal(fake.calls.find((call) => call.name === "start_agent")?.args.effort, "high");
	await waitFor(() => toolResults.length > 0, { what: "the start answer" });
	assert.match(toolResults[0] ?? "", /\(claude\/opus, effort high\)[\s\S]*The phone: agy has no effort setting; high was ignored\./);
	await waitFor(() => port.created(CHAT).some((message) => /✅ w1 · claude\/opus · high · hub · done/.test(message.text)), {
		what: "the head line with effort",
	});
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "list files"));
	await waitFor(() => fake.calls.filter((call) => call.name === "start_agent").length === 2, { what: "second start" });
	assert.equal(Object.hasOwn(fake.calls.filter((call) => call.name === "start_agent")[1]?.args ?? {}, "effort"), false);
});

test("T-worker-wake-again: a worker watched a second time wakes the chat a second time", async () => {
	const fake = await fakeHomeAgent();
	cleanups.push(() => fake.close());
	const { t, port, seen } = await setup(fake);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "start a worker in hub"));
	await waitFor(() => port.textsIn(CHAT).filter((text) => text === "Got it.").length === 1, { what: "the first wake" });
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "and once more"));
	await waitFor(() => port.textsIn(CHAT).filter((text) => text === "Got it.").length === 2, { what: "the second wake" });
	assert.equal(seen.filter((user) => user.startsWith("[worker w1")).length, 2, "each watch of w1 is its own wake");
});

test("start_worker without a cwd works in the chat's project, not in the phone's projects root", async () => {
	const fake = await fakeHomeAgent({ answers: { make_project_dir: () => ({ created: true }) } });
	cleanups.push(() => fake.close());
	const { t, port } = await setup(fake, { start: () => ({ task: "read README" }) });
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/project chats/hus"));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.startsWith("Project: ")), { what: "the project" });
	const project = port.textsIn(CHAT).find((text) => text.startsWith("Project: "))?.slice("Project: ".length);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "start a worker"));
	await waitFor(() => fake.calls.some((call) => call.name === "start_agent"), { what: "the start" });
	assert.equal(fake.calls.find((call) => call.name === "start_agent")?.args.cwd, project);
	assert.match(project ?? "", /\/chats\/hus$/);
});

/** A bot whose model is never asked: in a direct topic every message goes to the phone. */
async function directSetup(fake: Fake, answers = 0, extra: Record<string, string> = {}) {
	const { dir, cleanup } = await tempDir();
	const port = new FakeTelegram();
	const faux = newFaux();
	faux.setResponses(Array.from({ length: answers }, () => fauxAssistantMessage("model answer")));
	const t = await startTestAgent({
		dir,
		faux,
		port,
		config: { PI_PLUGINS: "workers", PI_PHONE_PROJECTS: "/phone/projekter", ...extra },
		deps: { pluginEnv: { PI_WORKERS_URL: fake.url, PI_WORKERS_TOKEN: "test-token", PI_WORKERS_POLL_MS: "100" } },
	});
	cleanups.push(cleanup, () => t.close());
	return { t, port, faux };
}

test("direct: messages go to one Claude Code session on the phone and its answer is posted as it is", async () => {
	let sends = 0;
	const fake = await fakeHomeAgent({
		statuses: ["running", "idle"],
		started: { model: "claude/opus" },
		answers: {
			make_project_dir: (args) => ({ path: args.path }),
			agent_status: (args) => ({ id: args.worker_id, status: "idle", model: "claude/opus", seconds: 12 }),
			agent_result: () => '<worker_log id="w1" status="idle" exit="None" cwd="/x">\n**Hej** fra Opus\n</worker_log>',
			// A live text from an earlier moment of the turn: a read answer must never prefer it.
			worker_progress: () => ({ progress: [], turn_events: 0, partial: "gammelt svar" }),
			send_to_agent: () => ({ id: "w1", status: "running", delivery: sends++ === 0 ? "next_turn" : "steer" }),
		},
	});
	cleanups.push(() => fake.close());
	const { t, port, faux } = await directSetup(fake);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/direct opus high"));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.startsWith("Direct: claude/opus")));
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "hvad koster en ovn?"));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.includes("fra Opus")), { what: "the first answer" });
	const start = fake.calls.find((call) => call.name === "start_agent");
	assert.deepEqual(start?.args, {
		task: `hvad koster en ovn?\n\n${PROJECT_RULES}`,
		cwd: "/phone/projekter/chats/telegram-main",
		model: "claude/opus",
		any_account: true,
		effort: "high",
	});
	assert.deepEqual(fake.calls.find((call) => call.name === "make_project_dir")?.args, {
		path: "/phone/projekter/chats/telegram-main",
	});
	const answer = port.textsIn(CHAT).find((text) => text.includes("fra Opus")) ?? "";
	assert.match(answer, /<b>Hej<\/b> fra Opus/, "the answer is Markdown, sent as HTML");
	assert.match(answer, /<i>opus · \d+s/, "a footer names the model and the turn time");
	assert.doesNotMatch(answer, /worker_log/);
	assert.doesNotMatch(answer, /live log/, "an answer that was read needs no note about where it came from");

	// Longer than the 500 characters the progress message keeps: the record keeps all of it.
	const long = `og en brugt? ${"med flere detaljer ".repeat(40)}`.trim();
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 3, long));
	await waitFor(() => fake.calls.some((call) => call.name === "send_to_agent"), { what: "the second message" });
	assert.deepEqual(fake.calls.find((call) => call.name === "send_to_agent")?.args, { worker_id: "w1", text: long });
	await waitFor(() => port.textsIn(CHAT).filter((text) => text.includes("fra Opus")).length === 2, { what: "the second answer" });
	assert.equal(fake.calls.filter((call) => call.name === "start_agent").length, 1, "one session for the topic");
	assert.ok(!sentIn(port).includes("↪ Added to the running turn."), "a new turn needs no note");
	const conversation = (await t.agent.harness.snapshot(ChatMap, BG))?.chats[String(CHAT)] as ConversationId;
	const entries = (await (await t.agent.harness.conversation(conversation, BG))?.entries({ order: "ascending" }, 100, undefined, BG))?.items ?? [];
	const turns = entries.filter((entry) => TurnEntry.is(entry)).map((entry) => entry.data as TurnData);
	assert.deepEqual(
		turns.map(({ q, a, model, worker, source }) => ({ q, a, model, worker, source })),
		[
			{ q: "hvad koster en ovn?", a: "**Hej** fra Opus", model: "claude/opus", worker: "w1", source: "live" },
			{ q: long, a: "**Hej** fra Opus", model: "claude/opus", worker: "w1", source: "live" },
		],
		"each turn is kept whole as a tg.turn entry",
	);
	assert.ok(entries.filter((entry) => TurnEntry.is(entry)).every((entry) => entry.model === undefined), "the bot's model never reads them");
	const answerIds = port.created(CHAT).filter((m) => m.text.includes("fra Opus")).map((m) => m.id);
	const refs = (await t.agent.harness.snapshot(AnswerMessages, conversation, BG))?.refs ?? {};
	assert.deepEqual(
		answerIds.map((id) => refs[String(id)]),
		entries.filter((entry) => TurnEntry.is(entry)).map((entry) => Number(entry.id)),
		"each answer's message points to its turn, for /share",
	);
	const memory = await t.agent.harness.snapshot(Memory, conversation, BG);
	assert.ok(memory?.taskId !== undefined && (memory.due ?? 0) > Date.now(), "the topic's memory waits for the topic to go quiet");
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 30, "kun dansk"));
	await waitFor(() => sentIn(port).includes("↪ Added to the running turn."), { what: "the steer note" });
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 4, "/status"));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.includes("Direct: claude/opus, effort high, session w1")));
	assert.equal(faux.state.callCount, 0, "the bot's model was never asked");
});

test("direct: an answer the phone cannot hand over is read from the live log", async () => {
	const fake = await fakeHomeAgent({
		statuses: ["running", "idle"],
		started: { model: "claude/opus" },
		answers: {
			make_project_dir: (args) => ({ path: args.path }),
			agent_status: (args) => ({ id: args.worker_id, status: "idle", model: "claude/opus", seconds: 9 }),
			// The phone restarted or the tunnel broke at the last moment: the finished answer cannot be read.
			agent_result: () => {
				throw new Error("the worker log is being written");
			},
			worker_progress: () => ({ progress: ["**Hej** fra live-loggen"], turn_events: 1, partial: "**Hej** fra live-loggen" }),
			send_to_agent: () => ({ id: "w1", status: "running", delivery: "next_turn" }),
		},
	});
	cleanups.push(() => fake.close());
	const { t, port } = await directSetup(fake);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/direct opus high"));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.startsWith("Direct: claude/opus")));
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "hvad koster en ovn?"));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.includes("fra live-loggen")), { what: "the answer from the live log" });
	const answer = port.textsIn(CHAT).find((text) => text.includes("fra live-loggen")) ?? "";
	assert.match(answer, /from its live log/, "the topic is told where the text came from");
	assert.doesNotMatch(answer, /could not be read/, "the turn is not thrown away");
});

test("direct: with no live text to fall back on the answer says the phone could not hand it over", async () => {
	const fake = await fakeHomeAgent({
		statuses: ["running", "idle"],
		started: { model: "claude/opus" },
		answers: {
			make_project_dir: (args) => ({ path: args.path }),
			agent_status: (args) => ({ id: args.worker_id, status: "idle", model: "claude/opus", seconds: 9 }),
			agent_result: () => {
				throw new Error("the worker log is being written");
			},
			// Nothing streamed: the phone was killed before it wrote a word of the answer.
			worker_progress: () => ({ progress: [], turn_events: 0, partial: "" }),
			send_to_agent: () => ({ id: "w1", status: "running", delivery: "next_turn" }),
		},
	});
	cleanups.push(() => fake.close());
	const { t, port } = await directSetup(fake);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/direct opus high"));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.startsWith("Direct: claude/opus")));
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "hvad koster en ovn?"));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.includes("could not be read")), { what: "the note" });
	const answer = port.textsIn(CHAT).find((text) => text.includes("could not be read")) ?? "";
	assert.match(answer, /the worker log is being written/, "the note says what the read failed on");
});

test("direct: a <tg-rename-topic> tag in the answer renames the topic and is not shown", async () => {
	const fake = await fakeHomeAgent({
		statuses: ["running", "idle"],
		started: { model: "claude/opus" },
		answers: {
			make_project_dir: (args) => ({ path: args.path }),
			agent_status: (args) => ({ id: args.worker_id, status: "idle", model: "claude/opus", seconds: 3 }),
			agent_result: () =>
				'<worker_log id="w1" status="idle" exit="None" cwd="/x">\n<tg-rename-topic>Opus-hovedchat</tg-rename-topic>\nOmdøbt.\n</worker_log>',
			send_to_agent: () => ({ id: "w1", status: "running", delivery: "next_turn" }),
		},
	});
	cleanups.push(() => fake.close());
	const { t, port } = await directSetup(fake);
	const TOPIC = 343;
	await t.agent.channel.handleUpdate(topicUpdate(textUpdate(CHAT, 1, "/direct opus"), TOPIC));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.startsWith("Direct: claude/opus")));
	await t.agent.channel.handleUpdate(topicUpdate(textUpdate(CHAT, 2, "omdøb emnet"), TOPIC));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.includes("Omdøbt.")), { what: "the answer" });
	await waitFor(() => port.renamedTopics.length > 0, { what: "the rename" });
	assert.deepEqual(port.renamedTopics, [{ chatId: CHAT, threadId: TOPIC, name: "Opus-hovedchat" }]);
	assert.ok(!port.textsIn(CHAT).some((text) => text.includes("tg-rename-topic")), "the tag is not shown");
	const names = await waitFor(async () => (await t.agent.harness.snapshot(TopicNames, BG))?.topics[chatKey(CHAT, TOPIC)]);
	assert.deepEqual(names, { name: "Opus-hovedchat", implicit: false, attempted: true });
});

test("direct: a <tg-send-file> tag sends the phone's file to the topic and is not shown", async () => {
	const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
	const fake = await fakeHomeAgent({
		statuses: ["running", "idle"],
		started: { model: "claude/opus" },
		answers: {
			make_project_dir: (args) => ({ path: args.path }),
			agent_status: (args) => ({ id: args.worker_id, status: "idle", model: "claude/opus", seconds: 3 }),
			agent_result: () =>
				'<worker_log id="w1" status="idle" exit="None" cwd="/x">\nHer er billedet.\n' +
				'<tg-send-file path="/p/stue.png">Forslag &amp; placering</tg-send-file>\n' +
				'<tg-send-file path="/p/mangler.jpg"/>\n</worker_log>',
			get_project_file: (args) => {
				if (args.path !== "/p/stue.png") throw new Error("not a file");
				return { path: args.path, name: "stue.png", bytes: Buffer.from(png, "base64").length, content_base64: png };
			},
			send_to_agent: () => ({ id: "w1", status: "running", delivery: "next_turn" }),
		},
	});
	cleanups.push(() => fake.close());
	const { t, port } = await directSetup(fake);
	const TOPIC = 344;
	await t.agent.channel.handleUpdate(topicUpdate(textUpdate(CHAT, 1, "/direct opus"), TOPIC));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.startsWith("Direct: claude/opus")));
	await t.agent.channel.handleUpdate(topicUpdate(textUpdate(CHAT, 2, "vis billedet"), TOPIC));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.includes("mangler.jpg could not be sent")), { what: "the failed file" });
	const photos = port.created(CHAT).filter((m) => m.kind === "photo");
	assert.equal(photos.length, 1, "one photo");
	assert.equal(photos[0]?.caption, "Forslag & placering");
	assert.equal(photos[0]?.threadId, TOPIC);
	assert.ok(port.textsIn(CHAT).some((text) => text.includes("Her er billedet.")), "the answer");
	assert.ok(!port.textsIn(CHAT).some((text) => text.includes("tg-send-file")), "the tags are not shown");
	assert.deepEqual(
		fake.calls.filter((c) => c.name === "get_project_file").map((c) => c.args.path),
		["/p/stue.png", "/p/mangler.jpg"],
	);
});

test("direct: a background job keeps the watch, and the turn the worker starts itself when it ends is posted", async () => {
	// The first turn ends with one background job; later the job ends and the worker answers by itself.
	let phase = 0;
	let polls = 0;
	const fake = await fakeHomeAgent({
		started: { model: "claude/opus" },
		answers: {
			make_project_dir: (args) => ({ path: args.path }),
			agent_status: (args) => {
				polls++;
				if (phase === 0) return { id: args.worker_id, status: "idle", model: "claude/opus", turns: 1, wakes: 0, background: 1 };
				if (phase === 1) return { id: args.worker_id, status: "idle", model: "claude/opus", turns: 1, wakes: 0, background: 1 };
				return { id: args.worker_id, status: "idle", model: "claude/opus", turns: 1, wakes: 1, background: 0 };
			},
			agent_result: () =>
				`<worker_log id="w1" status="idle" exit="None" cwd="/x">\n${phase === 0 ? "Jeg venter på kørslerne" : "Kørslerne er færdige"}\n</worker_log>`,
		},
	});
	cleanups.push(() => fake.close());
	const { t, port } = await directSetup(fake);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/direct opus"));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.startsWith("Direct: claude/opus")));
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "kør simuleringen"));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.includes("Jeg venter på kørslerne")), { what: "the first answer" });
	phase = 1;
	const before = polls;
	await waitFor(() => polls > before + 2, { what: "the watch goes on while the job runs" });
	assert.ok(!port.textsIn(CHAT).some((text) => text.includes("færdige")), "nothing new while the job runs");
	phase = 2;
	await waitFor(() => port.textsIn(CHAT).some((text) => text.includes("Kørslerne er færdige")), { what: "the woken answer" });
	const after = polls;
	await new Promise((resolve) => setTimeout(resolve, 600));
	assert.ok(polls <= after + 1, "the watch ends when no job is left");
	assert.equal(port.textsIn(CHAT).filter((text) => text.includes("Kørslerne er færdige")).length, 1, "posted once");
});

test("direct: background jobs lost with the phone's session are said once, and the old answer is not posted again", async () => {
	let lost = false;
	let polls = 0;
	const fake = await fakeHomeAgent({
		started: { model: "claude/opus" },
		answers: {
			make_project_dir: (args) => ({ path: args.path }),
			agent_status: (args) => {
				polls++;
				const view = { id: args.worker_id, status: "idle", model: "claude/opus", turns: 1 };
				// A restarted server knows no wakes, so the turn count differs from the one the watch waits with.
				return lost ? { ...view, wakes: 0, background: 0, background_lost: 1 } : { ...view, wakes: 1, background: 1, background_lost: 0 };
			},
			agent_result: () => '<worker_log id="w1" status="idle" exit="None" cwd="/x">\nJeg bygger appen\n</worker_log>',
		},
	});
	cleanups.push(() => fake.close());
	const { t, port } = await directSetup(fake);
	const TOPIC = 345;
	await t.agent.channel.handleUpdate(topicUpdate(textUpdate(CHAT, 1, "/direct opus"), TOPIC));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.startsWith("Direct: claude/opus")));
	await t.agent.channel.handleUpdate(topicUpdate(textUpdate(CHAT, 2, "byg appen"), TOPIC));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.includes("Jeg bygger appen")), { what: "the first answer" });
	lost = true;
	await waitFor(() => port.textsIn(CHAT).some((text) => text.includes("a background job was still running")), { what: "the notice" });
	assert.equal(port.created(CHAT).find((m) => m.text?.includes("a background job was"))?.threadId, TOPIC);
	const after = polls;
	await new Promise((resolve) => setTimeout(resolve, 600));
	assert.ok(polls <= after + 1, "the watch ends");
	assert.equal(port.textsIn(CHAT).filter((text) => text.includes("a background job was")).length, 1, "said once");
	assert.equal(port.textsIn(CHAT).filter((text) => text.includes("Jeg bygger appen")).length, 1, "the answer is not repeated");
});

test("direct: jobs lost before the first answer is posted are said after it", async () => {
	const fake = await fakeHomeAgent({
		started: { model: "claude/opus" },
		answers: {
			make_project_dir: (args) => ({ path: args.path }),
			agent_status: (args) => ({ id: args.worker_id, status: "idle", model: "claude/opus", turns: 1, wakes: 0, background: 0, background_lost: 2 }),
			agent_result: () => '<worker_log id="w1" status="idle" exit="None" cwd="/x">\nJeg bygger appen\n</worker_log>',
		},
	});
	cleanups.push(() => fake.close());
	const { t, port } = await directSetup(fake);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/direct opus"));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.startsWith("Direct: claude/opus")));
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "byg appen"));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.includes("2 background jobs were still running")), { what: "the notice" });
	const texts = port.textsIn(CHAT);
	const answer = texts.findIndex((text) => text.includes("Jeg bygger appen"));
	assert.ok(answer >= 0 && answer < texts.findIndex((text) => text.includes("2 background jobs")), "the answer comes first");
});

test("direct: when the phone moved the worker to the other account, the answer says so and the topic follows", async () => {
	const fake = await fakeHomeAgent({
		started: { model: "claude2/opus" },
		answers: {
			make_project_dir: (args) => ({ path: args.path }),
			agent_status: (args) => ({
				id: args.worker_id,
				status: "idle",
				model: "claude/opus",
				turns: 1,
				switched: "claude2/opus → claude/opus: You've hit your 5-hour limit",
				switched_at: Date.now() / 1000,
			}),
			agent_result: () => '<worker_log id="w1" status="idle" exit="None" cwd="/x">\nFærdig på konto 1\n</worker_log>',
		},
	});
	cleanups.push(() => fake.close());
	const { t, port } = await directSetup(fake);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/direct opus"));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.startsWith("Direct: claude")));
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "kør simuleringen"));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.includes("Færdig på konto 1")), { what: "the answer" });
	const answer = port.textsIn(CHAT).find((text) => text.includes("Færdig på konto 1")) ?? "";
	assert.match(answer, /Claude account 2 was used up; account 1 went on in the same conversation/);
	assert.equal(fake.calls.filter((call) => call.name === "start_agent").length, 1, "the bot started no second worker");
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 3, "/status"));
	await waitFor(() => port.textsIn(CHAT).some((text) => /Direct: .*account 1/.test(text)), { what: "the topic follows account 1" });
});

test("direct: a session the phone forgot starts again; a failed start is said in the topic; off gives the model back", async () => {
	let starts = 0;
	const fake = await fakeHomeAgent({
		answers: {
			make_project_dir: (args) => ({ path: args.path }),
			start_agent: () => {
				starts += 1;
				if (starts === 2) throw new Error("unreachable");
				return { id: `w${starts}`, cwd: "/c", model: "claude/sonnet", status: "running" };
			},
			agent_status: (args) => ({ id: args.worker_id, status: "idle", seconds: 1 }),
			agent_result: () => "<worker_log>\nsvar\n</worker_log>",
			send_to_agent: () => {
				throw new Error("unknown worker 'w1'; use agent_status to list them");
			},
		},
	});
	cleanups.push(() => fake.close());
	const { t, port, faux } = await directSetup(fake, 1);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/direct sonnet"));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.startsWith("Direct: claude/sonnet")));
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "første"));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.startsWith("svar")), { what: "the first answer" });
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 3, "anden"));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.startsWith("The worker on the phone did not get the message")), {
		what: "the failure",
	});
	assert.deepEqual(
		fake.calls.filter((call) => ["send_to_agent", "start_agent"].includes(call.name)).map((call) => call.name),
		["start_agent", "send_to_agent", "start_agent"],
	);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 4, "/direct off"));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.startsWith("Direct: off.")));
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 5, "nu modellen"));
	await waitFor(() => port.textsIn(CHAT).includes("model answer"), { what: "the model's answer" });
	assert.equal(faux.state.callCount, 1);
});

test("direct: a file goes to the phone first, and the session is told where it is", async () => {
	const fake = await fakeHomeAgent({
		answers: {
			make_project_dir: (args) => ({ path: args.path }),
			put_project_file: (args) => ({ path: args.path, bytes: 3, replaced: false }),
			agent_status: (args) => ({ id: args.worker_id, status: "idle", seconds: 1 }),
			agent_result: () => "<worker_log>\nlæst\n</worker_log>",
		},
	});
	cleanups.push(() => fake.close());
	const { t, port } = await directSetup(fake);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/direct opus"));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.startsWith("Direct: claude/opus")));
	port.files.set("f1", new Uint8Array([1, 2, 3]));
	await t.agent.channel.handleUpdate(documentUpdate(CHAT, 7, "f1", "tilbud.pdf", 3));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.startsWith("læst")), { what: "the answer" });
	const put = fake.calls.find((call) => call.name === "put_project_file");
	assert.match(String(put?.args.path), /^\/phone\/projekter\/chats\/telegram-main\/inbox\/\d{4}-\d{2}-\d{2}\/7-tilbud\.pdf$/);
	assert.equal(put?.args.content_base64, "AQID");
	const task = String(fake.calls.find((call) => call.name === "start_agent")?.args.task);
	assert.equal(task, `[attachment] document saved on the phone at ${String(put?.args.path)}\n\n${PROJECT_RULES}`);
});

test("direct: /stop interrupts the turn and keeps the session; /new ends it and the next message starts a new one", async () => {
	let starts = 0;
	const fake = await fakeHomeAgent({
		answers: {
			make_project_dir: (args) => ({ path: args.path }),
			start_agent: () => ({ id: `w${++starts}`, cwd: "/c", model: "claude/opus", status: "running" }),
			agent_status: (args) => ({ id: args.worker_id, status: "idle", seconds: 1 }),
			agent_result: () => "<worker_log>\nsvar\n</worker_log>",
			worker_interrupt: () => ({ id: "w1", status: "idle", stop_reason: "interrupted", alive: true }),
		},
	});
	cleanups.push(() => fake.close());
	const { t, port, faux } = await directSetup(fake);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/direct opus high"));
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "første"));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.startsWith("svar")), { what: "the first answer" });
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 3, "/stop"));
	await waitFor(() => port.textsIn(CHAT).includes("Stopped. The session is kept."));
	assert.deepEqual(fake.calls.find((call) => call.name === "worker_interrupt")?.args, { worker_id: "w1" });
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 4, "/new"));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.startsWith("New session")));
	assert.deepEqual(fake.calls.find((call) => call.name === "stop_agent")?.args, { worker_id: "w1" });
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 5, "anden"));
	await waitFor(() => starts === 2, { what: "a new session" });
	assert.equal(fake.calls.filter((call) => call.name === "send_to_agent").length, 0);
	assert.equal(faux.state.callCount, 0);
});

test("direct in a rich chat with verbose full: a silent progress message with this turn's steps, then the answer", async () => {
	let active = true;
	let polls = 0;
	let endReads = 0;
	const fake = await fakeHomeAgent({
		answers: {
			make_project_dir: (args) => ({ path: args.path }),
			start_agent: () => ({ id: "w1", cwd: "/c", model: "claude/opus", status: "running" }),
			agent_status: (args) => ({
				id: args.worker_id,
				status: active ? "running" : "idle",
				turn_active: active,
				model: "claude/opus",
				effort: "high",
				usage: { used: 45_000 },
				// The phone prices a Claude turn some time after it ended (OpenRouter counts late): the answer goes first.
				turn_cost: active || endReads++ < 2 ? null : 0.036,
				turn_cost_pending: !active && endReads <= 2,
			}),
			worker_progress: () => {
				polls += 1;
				const lines = ["old turn line", "tænker: plan the check", "Read: src/a.ts", "siger: Jeg kigger i testen", "Bash: npm test"];
				if (polls > 1) lines.push("Bash: npm run build");
				return { progress: lines, turn_events: lines.length - 1, partial: active ? "Svaret er" : "" };
			},
			worker_interrupt: () => {
				active = false;
				return { id: "w1", status: "idle", stop_reason: "interrupted", alive: true };
			},
			agent_result: (args) =>
				args.last_only === true ? "<worker_log>\nSvaret er 42\n</worker_log>" : "<worker_log>\nJeg kigger i testen\nSvaret er 42\n</worker_log>",
		},
	});
	cleanups.push(() => fake.close());
	setPriceTiming(300, 100);
	cleanups.push(async () => setPriceTiming(95_000, 5_000));
	const { t, port } = await directSetup(fake, 0, { TELEGRAM_RICH: "auto" });
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/reasoning show"));
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 5, "/verbose full"));
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "/direct opus"));
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 3, "kør testen"));
	// The topic shows the turn as a progress message every client renders; a native draft would be invisible in most.
	const progress = await waitFor(() => port.textsIn(CHAT).find((text) => text.includes("src/a.ts")), { what: "the progress message" });
	assert.match(progress, /claude\/opus/, "the head line names the worker");
	assert.match(progress, /Jeg kigger i testen/, "this turn's words are in the message");
	assert.doesNotMatch(progress, /old turn line/, "only this turn's lines");
	assert.match(progress, /\n\nSvaret er$/, "the answer being written shows at the end");
	assert.equal(port.drafts.length, 0, "a direct topic sends no draft");
	assert.ok(port.calls.some((call) => call.method === "sendChatAction"), "typing shows while it works");
	// The phone's next poll brings another step; Telegram allows an edit per 5 s, so this waits for the first one.
	await waitFor(() => port.calls.some((call) => call.method === "editMessageText"), {
		what: "an edit of the progress message",
		timeoutMs: 25_000,
	});
	assert.equal(port.textsIn(CHAT).filter((text) => text.includes("Read: src/a.ts")).length, 1, "one message, edited");

	await t.agent.channel.handleUpdate(textUpdate(CHAT, 4, "/stop"));
	await waitFor(() => fake.calls.some((call) => call.name === "worker_interrupt"), { what: "/stop stops the turn" });
	const answer = await waitFor(() => port.textsIn(CHAT).find((text) => text.includes("Svaret er 42")), { what: "the answer" });
	assert.match(answer, /^<details><summary>Reasoning<\/summary>[\s\S]*plan the check/);
	assert.match(answer, /<\/details>\n\nSvaret er 42\n\n_opus[^\n]*_\n\n<details><summary>\d+ steps · read, bash<\/summary>/);
	assert.match(answer, /Jeg kigger i testen[\s\S]*<\/details>/, "the text between calls is in the steps fold");
	assert.match(answer, /_opus · high · \d+s · 45k · \$0 \/ \$0_\n\n<details>/, "the steps fold comes last; no price yet");
	assert.equal(fake.calls.find((call) => call.name === "agent_result")?.args.last_only, true);
	// The price comes later: the answer's footer is edited to show it, and the chat's spend counts it.
	const priced = await waitFor(
		() => port.calls.find((call) => call.method === "editMessageText" && String(call.text).includes("Svaret er 42")),
		{ what: "the footer edited with the price" },
	);
	assert.match(String(priced.text), /_opus · high · \d+s · 45k · \$0,04 \/ \$0,04_\n\n<details>/);
	const id = (await t.agent.harness.snapshot(ChatMap, BG))?.chats[String(CHAT)];
	assert.equal((await t.agent.harness.snapshot(ChatSettings, id as never, BG))?.directCost, 0.036);
});

test("direct: a price that comes after a later turn began is not the answered turn's", async () => {
	let answered = false;
	const fake = await fakeHomeAgent({
		statuses: ["running", "idle"],
		started: { model: "claude/opus" },
		answers: {
			make_project_dir: (args) => ({ path: args.path }),
			// When the price task asks, a later turn has ended and its price is there.
			agent_status: (args) => ({
				id: args.worker_id,
				status: "idle",
				model: "claude/opus",
				turns: answered ? 2 : 1,
				turn_cost: answered ? 0.5 : null,
				turn_cost_pending: !answered,
			}),
			agent_result: () => {
				answered = true;
				return "<worker_log>\nFørste svar\n</worker_log>";
			},
		},
	});
	cleanups.push(() => fake.close());
	setPriceTiming(200, 50);
	cleanups.push(async () => setPriceTiming(95_000, 5_000));
	const { t, port } = await directSetup(fake);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/direct opus"));
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "spørg"));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.includes("Første svar")), { what: "the answer" });
	await new Promise((resolve) => setTimeout(resolve, 1500));
	const edited = port.calls.filter((call) => call.method === "editMessageText" && String(call.text).includes("Første svar"));
	assert.equal(edited.length, 0, "the later turn's price does not go into this answer");
	const id = (await t.agent.harness.snapshot(ChatMap, BG))?.chats[String(CHAT)];
	assert.equal((await t.agent.harness.snapshot(ChatSettings, id as never, BG))?.directCost, undefined, "nor into the chat's spend");
});

test("direct: two messages close together (an album) start one session; the second goes into its turn", async () => {
	const fake = await fakeHomeAgent({
		statuses: ["running", "idle"],
		started: { model: "claude/opus" },
		answers: {
			make_project_dir: (args) => ({ path: args.path }),
			// The phone takes a while to start a session: the second message comes meanwhile.
			start_agent: async (args) => {
				await new Promise((resolve) => setTimeout(resolve, 300));
				return { id: "w1", cwd: String(args.cwd), model: "claude/opus", status: "running" };
			},
			agent_status: (args) => ({ id: args.worker_id, status: "idle", model: "claude/opus" }),
			agent_result: () => "<worker_log>\nTo fotos set\n</worker_log>",
			send_to_agent: () => ({ id: "w1", status: "running", delivery: "steer" }),
		},
	});
	cleanups.push(() => fake.close());
	const { t, port } = await directSetup(fake);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/direct opus"));
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "første foto"));
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 3, "andet foto"));
	await waitFor(() => fake.calls.some((call) => call.name === "send_to_agent"), { what: "the second message" });
	assert.equal(fake.calls.filter((call) => call.name === "start_agent").length, 1, "one session");
	assert.deepEqual(fake.calls.find((call) => call.name === "send_to_agent")?.args, { worker_id: "w1", text: "andet foto" });
	await waitFor(() => port.textsIn(CHAT).some((text) => text.includes("To fotos set")), { what: "the answer" });
});

test("direct: an album goes to the phone as one message, and a running turn gets one note", async () => {
	const fake = await fakeHomeAgent({
		statuses: ["running", "running", "running", "running", "idle"],
		started: { model: "claude/opus" },
		answers: {
			make_project_dir: (args) => ({ path: args.path }),
			put_project_file: (args) => ({ path: args.path, bytes: 3, replaced: false }),
			agent_status: (args) => ({ id: args.worker_id, status: "running", model: "claude/opus" }),
			agent_result: () => "<worker_log>\nTo fotos set\n</worker_log>",
			send_to_agent: () => ({ id: "w1", status: "running", delivery: "steer" }),
		},
	});
	cleanups.push(() => fake.close());
	const { t, port } = await directSetup(fake);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/direct opus"));
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "kig på det her"));
	await waitFor(() => fake.calls.some((call) => call.name === "start_agent"), { what: "the session" });
	port.files.set("p1", new Uint8Array([1, 2, 3]));
	port.files.set("p2", new Uint8Array([4, 5, 6]));
	await t.agent.channel.handleUpdate(photoUpdate(CHAT, 3, "p1", 30, "Flere detaljer", "g1"));
	await t.agent.channel.handleUpdate(photoUpdate(CHAT, 4, "p2", 30, undefined, "g1"));
	await waitFor(() => fake.calls.some((call) => call.name === "send_to_agent"), { what: "the album" });
	// Time for a second send, if the second photo's task made one.
	await new Promise((resolve) => setTimeout(resolve, 500));
	const sends = fake.calls.filter((call) => call.name === "send_to_agent");
	assert.equal(sends.length, 1, `one message for the album: ${JSON.stringify(sends.map((call) => call.args.text))}`);
	const puts = fake.calls.filter((call) => call.name === "put_project_file").map((call) => String(call.args.path));
	assert.equal(puts.length, 2);
	assert.equal(
		sends[0]?.args.text,
		`[attachment] photo saved on the phone at ${puts[0]}\n[attachment] photo saved on the phone at ${puts[1]}\nCaption: Flere detaljer`,
	);
	assert.equal(port.textsIn(CHAT).filter((text) => text.includes("Added to the running turn")).length, 1, "one note");
});

test("direct /tidy: an answer deletes its progress message and the passing notices; status off keeps the message", async () => {
	let active = true;
	let sends = 0;
	const fake = await fakeHomeAgent({
		answers: {
			make_project_dir: (args) => ({ path: args.path }),
			start_agent: () => ({ id: "w1", cwd: "/c", model: "claude/opus", status: "running" }),
			agent_status: (args) => ({ id: args.worker_id, status: active ? "running" : "idle", turn_active: active, model: "claude/opus" }),
			worker_progress: () => ({ progress: ["Read: src/a.ts"], turn_events: 1, partial: "" }),
			send_to_agent: () => ({ id: "w1", status: "running", delivery: sends++ === 0 ? "steer" : "next_turn" }),
			agent_result: () => "<worker_log>\nSvaret er 42\n</worker_log>",
		},
	});
	cleanups.push(() => fake.close());
	const { t, port } = await directSetup(fake, 0, { TELEGRAM_RICH: "auto" });
	const progress = () => port.textsIn(CHAT).filter((text) => text.includes("w1 ·"));
	const answers = () => port.textsIn(CHAT).filter((text) => text.includes("Svaret er 42"));
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/direct opus"));
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "første"));
	await waitFor(() => progress().length === 1, { what: "the progress message" });
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 3, "kun dansk"));
	await waitFor(() => port.textsIn(CHAT).includes("↪ Added to the running turn."), { what: "the steer note" });
	active = false;
	await waitFor(() => answers().length === 1, { what: "the first answer" });
	await waitFor(() => progress().length === 0, { what: "the progress message deleted" });
	assert.ok(!port.textsIn(CHAT).includes("↪ Added to the running turn."), "the steer note is deleted");

	await t.agent.channel.handleUpdate(textUpdate(CHAT, 40, "/tidy status"));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.startsWith("Tidy: status on · fold on · notes on. Use /tidy status on|off")), {
		what: "a key alone shows the settings",
	});
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 4, "/tidy status off"));
	await waitFor(() => port.textsIn(CHAT).includes("Tidy: status off · fold on · notes on in 1 chat(s) and topic(s), and in new ones."), {
		what: "the /tidy reply",
	});
	active = true;
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 5, "anden"));
	await waitFor(() => progress().length === 1, { what: "the second progress message" });
	active = false;
	await waitFor(() => answers().length === 2, { what: "the second answer" });
	await new Promise((resolve) => setTimeout(resolve, 300));
	assert.equal(progress().length, 1, "with status off the progress message stays");
});

test("direct: TELEGRAM_TYPING=off keeps the progress message and sends no typing", async () => {
	const fake = await fakeHomeAgent({
		answers: {
			make_project_dir: (args) => ({ path: args.path }),
			start_agent: () => ({ id: "w1", cwd: "/c", model: "claude/opus", status: "running" }),
			agent_status: (args) => ({ id: args.worker_id, status: "running", turn_active: true, model: "claude/opus" }),
			worker_progress: () => ({ progress: ["Read: README.md"], turn_events: 1 }),
		},
	});
	cleanups.push(() => fake.close());
	const { t, port } = await directSetup(fake, 0, { TELEGRAM_TYPING: "off" });
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/direct opus"));
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "kør"));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.includes("⏳ w1")), { what: "the progress message" });
	assert.equal(port.count("sendChatAction"), 0, "the indicator is off, the message still shows the turn");
});

test("direct: typing shows before the phone has started the turn", async () => {
	let port: FakeTelegram | undefined;
	let atStart: { typing: number } | undefined;
	const fake = await fakeHomeAgent({
		answers: {
			make_project_dir: (args) => ({ path: args.path }),
			start_agent: () => {
				atStart = { typing: port?.count("sendChatAction") ?? 0 };
				return { id: "w1", cwd: "/c", model: "claude/opus", status: "running" };
			},
			agent_status: (args) => ({ id: args.worker_id, status: "idle", turn_active: false, model: "claude/opus" }),
			agent_result: () => "<worker_log>\nSvaret er 42\n</worker_log>",
		},
	});
	cleanups.push(() => fake.close());
	const setup = await directSetup(fake);
	port = setup.port;
	await setup.t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/direct opus"));
	await setup.t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "kør testen"));
	await waitFor(() => port?.textsIn(CHAT).some((text) => text.includes("Svaret er 42")), { what: "the answer" });
	assert.ok(atStart !== undefined, "the phone was asked to start the turn");
	assert.ok(atStart.typing >= 1, "typing shows before the phone answers");
});

test("direct: a used-up Claude account hands the turn to the other account with the same session", async () => {
	let starts = 0;
	const fake = await fakeHomeAgent({
		answers: {
			make_project_dir: (args) => ({ path: args.path }),
			start_agent: () => {
				starts += 1;
				return starts === 1
					? { id: "w1", cwd: "/c", model: "claude/opus", status: "running" }
					: { id: "w2", cwd: "/c", model: "claude2/opus", status: "running" };
			},
			agent_status: (args) => ({
				id: args.worker_id,
				status: "idle",
				model: args.worker_id === "w1" ? "claude/opus" : "claude2/opus",
				session: "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0",
			}),
			agent_result: (args) =>
				args.worker_id === "w1"
					? "<worker_log>\nYou've hit your usage limit · resets 3pm\n</worker_log>"
					: "<worker_log>\nSvar fra konto 2\n</worker_log>",
		},
	});
	cleanups.push(() => fake.close());
	const { t, port } = await directSetup(fake);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/direct opus"));
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "fortsæt"));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.includes("Svar fra konto 2")), { what: "the answer from account 2" });
	const second = fake.calls.filter((call) => call.name === "start_agent")[1];
	assert.deepEqual(second?.args, {
		task: "fortsæt",
		cwd: "/c",
		model: "claude/opus",
		any_account: true,
		avoid: ["claude"],
		resume_session: "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0",
	});
	assert.ok(
		sentIn(port).some((text) => text.startsWith("↪ Claude account 1 is used up") && text.includes("account 2")),
		"a note says which account takes over",
	);
	assert.ok(!port.textsIn(CHAT).some((text) => text.includes("hit your usage limit · resets 3pm\n")), "the refusal is not posted as an answer");
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 3, "/direct"));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.includes("session w2, account 2")), { what: "/direct names account 2" });
});

test("direct fallback: a topic with a level hands it to the stand-in from the first message too", async () => {
	const fake = await fakeHomeAgent({
		answers: {
			make_project_dir: (args) => ({ path: args.path }),
			start_agent: (args) => {
				if (args.model === "auto") return { id: "p1", cwd: "/c", model: "agy/gemini-4-hydrogen-high", status: "running" };
				throw new Error("no Claude account has room: claude: 5h 100 %; claude2: plan limit");
			},
			agent_status: (args) => ({ id: args.worker_id, status: "idle", model: "agy/gemini-4-hydrogen-high" }),
			agent_result: () => "<worker_log>\nHej fra agy\n</worker_log>",
			send_to_agent: (args) => ({ id: args.worker_id, status: "running" }),
		},
	});
	cleanups.push(() => fake.close());
	const { t, port } = await directSetup(fake);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/direct opus high"));
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "første"));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.includes("Hej fra agy")), { what: "the stand-in's answer" });
	const auto = fake.calls.find((call) => call.name === "start_agent" && call.args.model === "auto");
	assert.equal(auto?.args.effort, "high", "the level reaches the phone's order");
	assert.match(String(auto?.args.task), /read that project's AGENTS\.md and CLAUDE\.md and follow them/, "the rules ride along without a seed");
	assert.ok(String(auto?.args.task).startsWith("første"), "the user's message comes first");
	assert.ok(sentIn(port).some((text) => text.includes("↪ No Claude account has room. agy/gemini-4-hydrogen-high answers")));
});

test("direct fallback: a stand-in that cannot run the turn hands it to the next model, once", async () => {
	let starts = 0;
	const fake = await fakeHomeAgent({
		answers: {
			make_project_dir: (args) => ({ path: args.path }),
			put_project_file: (args) => ({ path: args.path, bytes: 1, replaced: true }),
			start_agent: (args) => {
				starts += 1;
				if (args.model !== "auto") throw new Error("no Claude account has room: claude: 5h 100 %; claude2: plan limit");
				const avoided = (args.avoid_models as string[] | undefined) ?? [];
				if (avoided.includes("agy/gemini-4-hydrogen-high"))
					return { id: "p2", cwd: "/c", model: "deepseek/deepseek-flash", status: "running" };
				return { id: "p1", cwd: "/c", model: "agy/gemini-4-hydrogen-high", status: "running" };
			},
			agent_status: (args) => {
				const agy = args.worker_id === "p1";
				return {
					id: args.worker_id,
					// A live agy turn that hit its quota reads as idle: only the result envelope says ERROR.
					status: "idle",
					model: agy ? "agy/gemini-4-hydrogen-high" : "deepseek/deepseek-flash",
					effort: "high",
				};
			},
			agent_result: (args) =>
				args.worker_id === "p1"
					? '<worker_log>\n{"conversation_id":"x","status":"ERROR","error":"Individual quota reached. Please upgrade your subscription. Resets in 105h37m."}\n</worker_log>'
					: "<worker_log>\nSvar fra DeepSeek\n</worker_log>",
		},
	});
	cleanups.push(() => fake.close());
	const { t, port } = await directSetup(fake);
	const has = (part: string) => port.textsIn(CHAT).some((text) => text.includes(part));
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/direct opus"));
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "kør testen"));
	await waitFor(() => has("Svar fra DeepSeek"), { what: "the next model's answer" });

	const auto = fake.calls.filter((call) => call.name === "start_agent" && call.args.model === "auto");
	assert.equal(auto.length, 2, "the order was asked once more");
	assert.deepEqual(auto[1]?.args.avoid_models, ["agy/gemini-4-hydrogen-high"], "the model that just died is left out");
	assert.equal(auto[1]?.args.effort, "high", "the topic's level follows the turn");
	const sent = (part: string) => sentIn(port).some((text) => text.includes(part));
	assert.ok(sent("agy/gemini-4-hydrogen-high could not run the turn"), "the chat is told what happened");
	assert.ok(sent("deepseek/deepseek-flash answers instead"), "and which model took the turn");
	assert.equal(starts, 3, "Claude, agy, then DeepSeek: no third hop");
});

test("direct fallback: a finished turn that merely talks about rate limits answers as it is", async () => {
	let starts = 0;
	const fake = await fakeHomeAgent({
		answers: {
			make_project_dir: (args) => ({ path: args.path }),
			put_project_file: (args) => ({ path: args.path, bytes: 1, replaced: true }),
			start_agent: (args) => {
				starts += 1;
				if (args.model !== "auto") throw new Error("no Claude account has room: claude: 5h 100 %; claude2: plan limit");
				return { id: "p1", cwd: "/c", model: "deepseek/deepseek-flash", status: "running" };
			},
			agent_status: (args) => ({ id: args.worker_id, status: "idle", model: "deepseek/deepseek-flash" }),
			agent_result: () =>
				'<worker_log>\nProvideret svarer 429 og rate limit når kvoten er brugt. Sådan ser den ud: ' +
				'{"status": "ERROR", "error": "429 rate limit"}. Men her gik det fint: Svar 42\n</worker_log>',
		},
	});
	cleanups.push(() => fake.close());
	const { t, port } = await directSetup(fake);
	const has = (part: string) => port.textsIn(CHAT).some((text) => text.includes(part));
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/direct opus"));
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "kør testen"));
	await waitFor(() => has("Svar 42"), { what: "the answer as it came" });
	const auto = fake.calls.filter((call) => call.name === "start_agent" && call.args.model === "auto");
	assert.equal(auto.length, 1, "no hop: the turn finished");
	assert.equal(starts, 2, "Claude, then the stand-in; nothing more");
});

test("direct fallback: a model the phone refuses as out of room is left out of the retry", async () => {
	const starts: Record<string, unknown>[] = [];
	const fake = await fakeHomeAgent({
		answers: {
			make_project_dir: (args) => ({ path: args.path }),
			start_agent: (args) => {
				starts.push(args);
				if (args.model !== "auto") throw new Error("no Claude account has room: claude: 5h 100 %; claude2: plan limit");
				const avoided = (args.avoid_models as string[] | undefined) ?? [];
				if (avoided.length === 0)
					throw new Error(
						"Error calling tool 'start_agent': agy/gemini-4-hydrogen-high is out of room until Sat 12:00: individual quota reached",
					);
				return { id: "p1", cwd: "/c", model: "deepseek/deepseek-flash", status: "running" };
			},
			agent_status: (args) => ({ id: args.worker_id, status: "idle", model: "deepseek/deepseek-flash" }),
			agent_result: () => "<worker_log>\nSvar fra DeepSeek\n</worker_log>",
		},
	});
	cleanups.push(() => fake.close());
	const { t, port } = await directSetup(fake);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/direct opus"));
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "kør testen"));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.includes("Svar fra DeepSeek")), {
		what: "the answer from the next model",
	});
	const auto = starts.filter((args) => args.model === "auto");
	assert.equal(auto.length, 2, "the order was asked again, with the refused model left out");
	assert.deepEqual(auto[1]?.avoid_models, ["agy/gemini-4-hydrogen-high"]);
	assert.equal(auto[1]?.task, auto[0]?.task, "the same seed goes to the retry");
});

test("direct fallback: with no Claude account with room the next free model answers; then Claude goes on", async () => {
	const SESSION = "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0";
	let room = true;
	let starts = 0;
	let claudeAnswer = "Svar 1";
	let piAnswer = "DeepSeek 1";
	const fake = await fakeHomeAgent({
		answers: {
			make_project_dir: (args) => ({ path: args.path }),
			put_project_file: (args) => ({ path: args.path, bytes: 1, replaced: true }),
			start_agent: (args) => {
				starts += 1;
				const pi = { id: `p${starts}`, cwd: "/c", model: "deepseek/deepseek-flash", status: "running" };
				if (args.model === "auto") return pi;
				if (!room) throw new Error("no Claude account has room: claude: 5h 100 %; claude2: plan limit");
				return { id: `w${starts}`, cwd: "/c", model: "claude/opus", status: "running" };
			},
			agent_status: (args) => {
				const pi = String(args.worker_id).startsWith("p");
				return {
					id: args.worker_id,
					status: "idle",
					model: pi ? "deepseek/deepseek-flash" : "claude/opus",
					session: pi ? "pi-session" : SESSION,
					effort: pi ? undefined : "high",
					usage: { used: pi ? 20_000 : 150_000 },
				};
			},
			agent_result: (args) =>
				`<worker_log>\n${String(args.worker_id).startsWith("p") ? piAnswer : claudeAnswer}\n</worker_log>`,
			send_to_agent: (args) => ({ id: args.worker_id, status: "running" }),
		},
	});
	cleanups.push(() => fake.close());
	const { t, port } = await directSetup(fake);
	const direct = async () => {
		const id = (await t.agent.harness.snapshot(ChatMap, BG))?.chats[String(CHAT)];
		return (await t.agent.harness.snapshot(ChatSettings, id as never, BG))?.direct;
	};
	const has = (part: string) => port.textsIn(CHAT).some((text) => text.includes(part));
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/direct opus"));
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "første"));
	await waitFor(() => has("Svar 1"), { what: "Claude's answer" });

	// Mid-turn: the account is used up and no other has room, so the turn goes to the next free model.
	room = false;
	claudeAnswer = "You've hit your usage limit · resets 3pm";
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 3, "anden"));
	await waitFor(() => has("DeepSeek 1"), { what: "the stand-in's answer" });
	assert.ok(sentIn(port).some((text) => text.includes("and no Claude account has room. deepseek/deepseek-flash answers until one has")));
	const auto = fake.calls.find((call) => call.name === "start_agent" && call.args.model === "auto");
	const task = String(auto?.args.task);
	assert.match(task, /^\[New session for this topic\. No Claude account has room now/);
	assert.match(task, /\nBefore you answer, read \/phone\/projekter\/chats\/\.seeds\/\d+\.md with your Read tool/);
	const seed = fake.calls.find((call) => call.name === "put_project_file");
	assert.match(Buffer.from(String(seed?.args.content_base64), "base64").toString(), /\nUser:\nførste\n\nAnswer:\nSvar 1$/);
	assert.ok(task.endsWith("\n[End of the seed. The user's message:]\nanden"), "the user's message comes last");
	assert.equal(auto?.args.resume_session, undefined, "the stand-in gets no Claude session");
	assert.equal(auto?.args.effort, "high", "the topic's level follows the stand-in");
	let now = await waitFor(async () => ((await direct())?.fallback?.turns === 1 ? await direct() : undefined));
	assert.equal(now?.session, SESSION, "the topic keeps Claude's session");
	assert.equal(now?.account, "claude");
	assert.equal(now?.notes, undefined, "the stand-in's small context after Claude's large one is no compaction");
	assert.equal(now?.context, 20_000);

	// Still no room: Claude is tried first, then the stand-in goes on.
	piAnswer = "DeepSeek 2";
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 4, "tredje"));
	await waitFor(() => has("DeepSeek 2"), { what: "the stand-in's second answer" });
	const sends = fake.calls.filter((call) => call.name === "send_to_agent");
	assert.equal(sends.at(-1)?.args.worker_id, now?.worker);
	assert.equal(sends.at(-1)?.args.text, "tredje");
	now = await waitFor(async () => ((await direct())?.fallback?.turns === 2 ? await direct() : undefined));

	// Room again: Claude goes on in its session and reads the turns it missed.
	room = true;
	claudeAnswer = "Claude igen";
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 5, "fjerde"));
	await waitFor(() => has("Claude igen"), { what: "Claude's answer after the stand-in" });
	assert.ok(sentIn(port).includes("↪ Claude has room again: back in the Claude session."));
	const back = fake.calls.filter((call) => call.name === "start_agent" && call.args.model === "claude/opus").at(-1);
	assert.equal(back?.args.resume_session, SESSION);
	const missed = String(back?.args.task);
	assert.match(missed, /^\[While no Claude account had room, deepseek\/deepseek-flash answered/);
	const by = "deepseek\\/deepseek-flash";
	assert.match(missed, new RegExp(`User: anden\\n${by}: DeepSeek 1\\nUser: tredje\\n${by}: DeepSeek 2`));
	assert.ok(missed.endsWith("\nfjerde"));
	const stopped = fake.calls.some((call) => call.name === "stop_agent" && call.args.worker_id === now?.worker);
	assert.ok(stopped, "the stand-in stops");
	const after = await waitFor(async () => {
		const d = await direct();
		return d?.fallback === undefined && d?.worker?.startsWith("w") === true ? d : undefined;
	});
	assert.equal(after.session, SESSION);
});

test("direct rotation: after a long pause a large session starts over from the seed file; keep on goes on in it", async () => {
	const OLD = "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0";
	const NEW = "1a2b3c4d-5e6f-4081-92a3-b4c5d6e7f809";
	let idleS = 30;
	let starts = 0;
	const fake = await fakeHomeAgent({
		answers: {
			make_project_dir: (args) => ({ path: args.path }),
			put_project_file: (args) => ({ path: args.path, bytes: 1, replaced: true }),
			start_agent: () => {
				starts += 1;
				return { id: `w${starts}`, cwd: "/c", model: "claude/opus", status: "running" };
			},
			agent_status: (args) => ({
				id: args.worker_id,
				status: "idle",
				model: "claude/opus",
				session: args.worker_id === "w1" ? OLD : NEW,
				last_used_s: idleS,
				usage: { used: 120_000 },
			}),
			agent_result: (args) => `<worker_log>\nSvar fra ${String(args.worker_id)}\n</worker_log>`,
			send_to_agent: (args) => ({ id: args.worker_id, status: "running" }),
		},
	});
	cleanups.push(() => fake.close());
	const { t, port } = await directSetup(fake);
	const conversation = async () => (await t.agent.harness.snapshot(ChatMap, BG))?.chats[String(CHAT)] as ConversationId;
	const direct = async () => (await t.agent.harness.snapshot(ChatSettings, await conversation(), BG))?.direct;
	const has = (part: string) => port.textsIn(CHAT).some((text) => text.includes(part));
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/direct opus"));
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "første"));
	await waitFor(async () => (await direct())?.context === 120_000, { what: "the first turn's end" });
	assert.equal(fake.calls.find((call) => call.name === "start_agent")?.args.task, `første\n\n${PROJECT_RULES}`, "an empty topic has no seed, and still carries the rules");

	// Two hours later the cache is cold, and 120k tokens cost more than the seed.
	idleS = 7200;
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 3, "anden"));
	await waitFor(() => has("Svar fra w2"), { what: "the new session's answer" });
	assert.ok(fake.calls.some((call) => call.name === "stop_agent" && call.args.worker_id === "w1"), "the old worker stops");
	const topic = Number(await conversation());
	const put = fake.calls.find((call) => call.name === "put_project_file");
	assert.equal(put?.args.path, `/phone/projekter/chats/.seeds/${topic}.md`);
	assert.equal(put?.args.overwrite, true);
	const file = Buffer.from(String(put?.args.content_base64), "base64").toString();
	assert.match(file, /^# The topic's last 1 turns, oldest first\n/);
	assert.match(file, /\nUser:\nførste\n\nAnswer:\nSvar fra w1$/);
	const start = fake.calls.filter((call) => call.name === "start_agent")[1];
	assert.equal(start?.args.resume_session, undefined, "a new session");
	const task = String(start?.args.task);
	assert.ok(
		task.startsWith(
			`[New session for this topic. This topic's previous session (${OLD}) was idle for 120 min with 120k tokens ` +
				"of context, so the bot started this one. The bot keeps",
		),
	);
	assert.ok(task.includes(`\nBefore you answer, read /phone/projekter/chats/.seeds/${topic}.md with your Read tool`));
	assert.ok(task.endsWith("\n[End of the seed. The user's message:]\nanden"));
	assert.ok(!port.textsIn(CHAT).some((text) => text.startsWith("🔄")), "no message tells of the new session");
	const after = await waitFor(async () => ((await direct())?.session === NEW ? await direct() : undefined));
	assert.deepEqual(after.previous, { session: OLD, account: "claude" });
	assert.equal(after.worker, "w2");
	const log = await (await t.agent.harness.conversation(await conversation(), BG))?.entries({ order: "ascending" }, 100, undefined, BG);
	const asked = (log?.items ?? []).filter((entry) => TurnEntry.is(entry)).map((entry) => (entry.data as TurnData).q);
	assert.deepEqual(asked, ["første", "anden"], "the turn keeps the user's own words, not the seed");

	// With keep on the same pause goes on in the session.
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 4, "/direct keep on"));
	await waitFor(() => has("Keep: on."));
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 5, "tredje"));
	await waitFor(() => fake.calls.some((call) => call.name === "send_to_agent" && call.args.text === "tredje"), {
		what: "the third message",
	});
	assert.equal(fake.calls.filter((call) => call.name === "start_agent").length, 2);
	assert.equal(fake.calls.filter((call) => call.name === "stop_agent").length, 1);
});

test("direct rotation: a gone worker goes on on its own account; with no room there a large session starts over, a small one moves", async () => {
	const OLD = "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0";
	const NEW = "1a2b3c4d-5e6f-4081-92a3-b4c5d6e7f809";
	let room = ["claude", "claude2"];
	const gone = new Set<string>();
	const workers: Record<string, { model: string; session: string; used: number }> = {};
	let starts = 0;
	const fake = await fakeHomeAgent({
		answers: {
			make_project_dir: (args) => ({ path: args.path }),
			put_project_file: (args) => ({ path: args.path, bytes: 1, replaced: true }),
			start_agent: (args) => {
				const avoid = (args.avoid as string[] | undefined) ?? [];
				const account = room.find((each) => !avoid.includes(each));
				if (account === undefined) throw new Error("no Claude account has room: claude: 5h 100 %; claude2: 5h 100 %");
				starts += 1;
				const id = `w${starts}`;
				const session = typeof args.resume_session === "string" ? args.resume_session : starts === 1 ? OLD : NEW;
				workers[id] = { model: `${account}/opus`, session, used: session === OLD ? 120_000 : 20_000 };
				return { id, cwd: "/c", model: `${account}/opus`, status: "running" };
			},
			agent_status: (args) => {
				const id = String(args.worker_id);
				if (gone.has(id)) throw new Error(`unknown worker ${id}`);
				const worker = workers[id];
				return { id, status: "idle", model: worker?.model, session: worker?.session, usage: { used: worker?.used } };
			},
			agent_result: (args) => `<worker_log>\nSvar fra ${String(args.worker_id)}\n</worker_log>`,
			send_to_agent: (args) => {
				const id = String(args.worker_id);
				if (gone.has(id)) throw new Error(`unknown worker ${id}`);
				return { id, status: "running" };
			},
		},
	});
	cleanups.push(() => fake.close());
	const { t, port } = await directSetup(fake);
	const direct = async () => {
		const id = (await t.agent.harness.snapshot(ChatMap, BG))?.chats[String(CHAT)];
		return (await t.agent.harness.snapshot(ChatSettings, id as never, BG))?.direct;
	};
	const has = (part: string) => port.textsIn(CHAT).some((text) => text.includes(part));
	const startArgs = () => fake.calls.filter((call) => call.name === "start_agent").map((call) => call.args);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/direct opus"));
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "første"));
	await waitFor(async () => (await direct())?.context === 120_000, { what: "the first turn's end" });

	// The phone forgot the worker, and only the other account has room: 120k tokens uncached cost more than the seed.
	gone.add("w1");
	room = ["claude2"];
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 3, "anden"));
	await waitFor(() => has("Svar fra w2"), { what: "the new session's answer" });
	const [, own, fresh] = startArgs();
	assert.deepEqual(
		{ task: own?.task, avoid: own?.avoid, resume: own?.resume_session },
		{ task: "anden", avoid: ["claude2"], resume: OLD },
		"first the session on its own account",
	);
	assert.equal(fresh?.resume_session, undefined);
	assert.equal(fresh?.avoid, undefined);
	assert.ok(
		String(fresh?.task).startsWith(
			`[New session for this topic. This topic's previous session (${OLD}) is on a Claude account that has no room ` +
				"now, and another account would read its 120k tokens of context again uncached, so the bot started this one.",
		),
	);
	assert.ok(String(fresh?.task).endsWith("\nanden"));
	assert.ok(
		sentIn(port).some((text) =>
			text.includes(
				"🔄 New session: the old one's account has no room, and the other account would read its whole context again.",
			),
		),
	);
	const moved = await waitFor(async () => {
		const now = await direct();
		return now?.session === NEW && now.context === 20_000 ? now : undefined;
	});
	assert.deepEqual(moved.previous, { session: OLD, account: "claude" });
	assert.equal(moved.account, "claude2");

	// A small session costs less to read again on the other account than a seed: it moves with its context.
	gone.add("w2");
	room = ["claude"];
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 4, "tredje"));
	await waitFor(() => has("Svar fra w3"), { what: "the moved session's answer" });
	const [, , , own2, other] = startArgs();
	assert.deepEqual(own2?.avoid, ["claude"], "its own account has no room");
	assert.deepEqual(
		{ task: other?.task, avoid: other?.avoid, resume: other?.resume_session },
		{ task: "tredje", avoid: undefined, resume: NEW },
	);
	assert.equal(fake.calls.filter((call) => call.name === "put_project_file").length, 1, "no seed for the small session");
	assert.equal(sentIn(port).filter((text) => text.startsWith("🔄")).length, 1);
});

test("direct rc: after an answer the session moves to the Claude app, and the next message brings it back", async () => {
	const SESSION = "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0";
	let starts = 0;
	const fake = await fakeHomeAgent({
		answers: {
			make_project_dir: (args) => ({ path: args.path }),
			start_agent: () => {
				starts += 1;
				return { id: `w${starts}`, cwd: "/c", model: "claude/opus", status: "running" };
			},
			agent_status: (args) => ({ id: args.worker_id, status: "idle", model: "claude/opus", session: SESSION }),
			agent_result: () => "<worker_log>\nSvar\n</worker_log>",
			open_in_app: () => ({ session: SESSION, url: "https://claude.ai/code/session_abc", account: "claude2" }),
			close_in_app: () => ({ session: SESSION, closed: true }),
		},
	});
	cleanups.push(() => fake.close());
	const { t, port } = await directSetup(fake);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/direct opus rc"));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.includes("Remote Control: also in the Claude app")));
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "hej"));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.includes("Svar")), { what: "the first answer" });
	await waitFor(() => port.textsIn(CHAT).some((text) => text === "📱 Also in the Claude app: https://claude.ai/code/session_abc"), {
		what: "the app link",
	});
	assert.deepEqual(fake.calls.find((call) => call.name === "open_in_app")?.args, { worker_id: "w1", name: "Telegram: main" });

	await t.agent.channel.handleUpdate(textUpdate(CHAT, 4, "tilbage"));
	await waitFor(() => fake.calls.filter((call) => call.name === "start_agent").length === 2, { what: "the session back here" });
	assert.deepEqual(fake.calls.find((call) => call.name === "close_in_app")?.args, { session: SESSION });
	const back = fake.calls.filter((call) => call.name === "start_agent")[1];
	assert.equal(back?.args.resume_session, SESSION);
	assert.equal(back?.args.task, "tilbage");
	await waitFor(() => fake.calls.filter((call) => call.name === "open_in_app").length === 2, { what: "the app again" });
	assert.equal(port.textsIn(CHAT).filter((text) => text.startsWith("📱")).length, 1, "the link is told once");
});

test("direct off and on: the bot's model reads the last direct turns, and Claude Code goes on with its session and reads the talk between", async () => {
	const SESSION = "1a2b3c4d-5e6f-4a1b-8c2d-3e4f5a6b7c8d";
	let starts = 0;
	const fake = await fakeHomeAgent({
		answers: {
			make_project_dir: (args) => ({ path: args.path }),
			start_agent: () => {
				starts += 1;
				return { id: `w${starts}`, cwd: "/c", model: "claude/opus", status: "running" };
			},
			agent_status: (args) => ({ id: args.worker_id, status: "idle", model: "claude/opus", session: SESSION }),
			agent_result: () => "<worker_log>\nOpus siger 42\n</worker_log>",
			stop_agent: (args) => ({ id: args.worker_id, status: "stopped" }),
		},
	});
	cleanups.push(() => fake.close());
	const { t, port, faux } = await directSetup(fake);
	const flashSaw: string[] = [];
	faux.setResponses([
		(context) => {
			flashSaw.push(lastUserText(context.messages));
			return fauxAssistantMessage("Flash svarer 7");
		},
	]);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/direct opus"));
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "hvad er svaret?"));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.includes("Opus siger 42")), { what: "Opus' answer" });
	// The log is stored in the same commit that ends the watch; wait for the worker's watch to end.
	await waitFor(async () => (await t.agent.harness.inspect(BG)).tasks.every((task) => task.record.kind !== "tg.worker"), {
		what: "the watch to end",
	});

	await t.agent.channel.handleUpdate(textUpdate(CHAT, 3, "/direct off"));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.includes("same Claude Code session")), { what: "off reply" });
	assert.ok(fake.calls.some((call) => call.name === "stop_agent" && call.args.worker_id === "w1"));

	await t.agent.channel.handleUpdate(textUpdate(CHAT, 4, "og hvad mener du?"));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.includes("Flash svarer 7")), { what: "Flash's answer" });
	assert.match(flashSaw[0] ?? "", /User: hvad er svaret\?\nClaude Code: Opus siger 42/);
	assert.match(flashSaw[0] ?? "", /og hvad mener du\?$/);

	await t.agent.channel.handleUpdate(textUpdate(CHAT, 5, "/direct opus"));
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 6, "videre"));
	await waitFor(() => fake.calls.filter((call) => call.name === "start_agent").length === 2, { what: "the second start" });
	const again = fake.calls.filter((call) => call.name === "start_agent")[1];
	assert.equal(again?.args.resume_session, SESSION);
	const task = String(again?.args.task);
	assert.match(task, /User: og hvad mener du\?/);
	assert.match(task, /Bot: Flash svarer 7/);
	assert.doesNotMatch(task, /hvad er svaret/, "only the talk after /direct off");
	assert.match(task, /\nvidere$/);
});

test("T-panel-direct: the panel says who answers, switches Bot and Claude Code, and keeps the bot model one tap away", async () => {
	const fake = await fakeHomeAgent({ answers: {} });
	cleanups.push(() => fake.close());
	const { t, port } = await directSetup(fake);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/model"));
	const panel = await waitFor(() => port.created(CHAT).find((m) => m.replyTo === 1), { what: "the panel" });
	const rows = (message: { buttons?: readonly (readonly { text: string }[])[] } | undefined) =>
		(message?.buttons ?? []).map((row) => row.map((button) => button.text));
	const tap = async (data: string) => {
		await t.agent.channel.handleUpdate(callbackUpdate(CHAT, panel.id, data, { markup: markupOf(port.messages.get(panel.id)) }));
		return port.messages.get(panel.id);
	};
	const direct = async () => {
		const id = (await t.agent.harness.snapshot(ChatMap, BG))?.chats[String(CHAT)];
		return (await t.agent.harness.snapshot(ChatSettings, id as never, BG))?.direct;
	};
	assert.match(panel.text, /^Answers here: faux-1 \(bot\)$/);
	assert.deepEqual(rows(panel)[0], ["✅ Bot", "📱 Claude Code"]);
	assert.ok(rows(panel).flat().includes("✅ faux-1"), "the bot's models below");

	let shown = await tap("ork:d:on");
	assert.deepEqual(await direct(), { model: "claude/opus" });
	assert.equal(shown?.text, "Answers here: 📱 Claude Code · opus · default effort");
	assert.deepEqual(rows(shown), [
		["Bot", "✅ 📱 Claude Code"],
		["✅ Opus", "Sonnet", "Codex", "rc"],
		["✅ default", "low", "medium"],
		["high", "xhigh", "max"],
		["Bot model after a switch: faux-1 ›"],
	]);

	// A new level keeps the session: only the worker starts again, at that level.
	await t.agent.harness.commit(async (tx) => {
		const id = (await tx.doc(ChatMap)).chats[String(CHAT)] as never;
		const doc = await tx.doc(ChatSettings, id);
		if (doc.direct !== undefined) Object.assign(doc.direct, { worker: "w1", session: "s-1" });
	}, BG);
	shown = await tap("ork:d:e:xhigh");
	const cold = { model: "claude/opus", effort: "xhigh", session: "s-1", cold: true };
	assert.deepEqual(await direct(), cold, "a new effort keeps the session; its cache is cold");
	assert.equal(shown?.text, "Answers here: 📱 Claude Code · opus · xhigh");
	assert.deepEqual(rows(shown)[3], ["high", "✅ xhigh", "max"]);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "/direct opus max"));
	await waitFor(async () => (await direct())?.effort === "max", { what: "/direct opus max" });
	assert.equal((await direct())?.session, "s-1", "/direct with a new level keeps the session too");
	await t.agent.harness.commit(async (tx) => {
		const id = (await tx.doc(ChatMap)).chats[String(CHAT)] as never;
		const doc = await tx.doc(ChatSettings, id);
		if (doc.direct !== undefined) delete doc.direct.session;
	}, BG);

	await tap("ork:d:e:high");
	await tap("ork:d:rc");
	shown = await tap("ork:d:sonnet");
	assert.deepEqual(await direct(), { model: "claude/sonnet", effort: "high", rc: true }, "a model keeps effort and rc");
	assert.equal(shown?.text, "Answers here: 📱 Claude Code · sonnet · high · rc");

	shown = await tap("ork:d:bm");
	assert.match(shown?.text ?? "", /^Bot model, answers after a switch to Bot\n\(Claude Code answers here now\)/);
	assert.deepEqual(rows(shown).at(-1), ["‹ Back"]);
	assert.ok(rows(shown).flat().includes("✅ faux-1"));
	assert.deepEqual(await direct(), { model: "claude/sonnet", effort: "high", rc: true }, "the view changes nothing");
	shown = await tap("ork:d:back");
	assert.deepEqual(rows(shown)[0], ["Bot", "✅ 📱 Claude Code"]);

	shown = await tap("ork:d:bot");
	assert.equal(await direct(), undefined);
	assert.deepEqual(rows(shown)[0], ["✅ Bot", "📱 Claude Code"]);
	await tap("ork:d:rc");
	assert.equal(await direct(), undefined, "rc from an old panel does nothing while the bot answers");
	await tap("ork:d:on");
	assert.deepEqual(await direct(), { model: "claude/sonnet", effort: "high", rc: true }, "Claude Code again with its last choices");
});

test("direct notes: a new session and a session that just compacted read the topic's notebook once", async () => {
	let used = 150_000;
	let answer = 0;
	const fake = await fakeHomeAgent({
		statuses: ["idle"],
		started: { model: "claude/opus" },
		answers: {
			make_project_dir: (args) => ({ path: args.path }),
			agent_status: (args) => ({ id: args.worker_id, status: "idle", model: "claude/opus", usage: { used } }),
			agent_result: () => `<worker_log id="w1" status="idle" exit="None" cwd="/x">\nsvar ${++answer}\n</worker_log>`,
			send_to_agent: () => ({ id: "w1", status: "running", delivery: "next_turn" }),
		},
	});
	cleanups.push(() => fake.close());
	const { t, port } = await directSetup(fake);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/direct opus high"));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.startsWith("Direct: claude/opus")));
	const conversation = (await t.agent.harness.snapshot(ChatMap, BG))?.chats[String(CHAT)] as ConversationId;
	await t.agent.harness.commit(async (tx) => {
		const doc = await tx.doc(Notes, conversation);
		doc.items = [{ id: 1, kind: "rule", text: "Svar altid på dansk", date: "2026-12-02" }];
		doc.nextId = 2;
	}, BG);
	const tasks = () => fake.calls.flatMap((call) => [call.args.task ?? call.args.text].filter((x) => x !== undefined));
	const say = async (id: number, text: string, n: number) => {
		await t.agent.channel.handleUpdate(textUpdate(CHAT, id, text));
		await waitFor(() => port.textsIn(CHAT).some((each) => each.includes(`svar ${n}`)), { what: `answer ${n}` });
	};

	await say(2, "første", 1);
	// A new session starts from the seed; before the memory's first update, the notebook is its memory.
	assert.match(String(tasks()[0]), /^\[New session for this topic\. The bot keeps.*`pd search <words> --topic \d+`.*\nMemory:\nRules:\n- Svar altid på dansk \(2026-12-02\)\n\[End of the seed\. The user's message:\]\nførste$/s);
	used = 160_000;
	await say(3, "anden", 2);
	assert.equal(tasks()[1], "anden", "a session that goes on reads no notebook");
	used = 30_000;
	await say(4, "tredje", 3);
	assert.equal(tasks()[2], "tredje");
	await say(5, "fjerde", 4);
	assert.match(String(tasks()[3]), /^\[The bot's notebook.*\nfjerde$/s, "after the compaction it reads the notebook once");
	await say(6, "femte", 5);
	assert.equal(tasks()[4], "femte");
});

const CODEX_SESSION = "3e951103-32b9-4150-9151-025db3e70e5d";

async function topicId(t: TestAgent): Promise<ConversationId> {
	return (await t.agent.harness.snapshot(ChatMap, BG))?.chats[String(CHAT)] as unknown as ConversationId;
}

async function directOf(t: TestAgent) {
	return (await t.agent.harness.snapshot(ChatSettings, await topicId(t), BG))?.direct;
}

test("direct codex: messages go to Codex in pi, its session goes on, and the level goes as chosen", async () => {
	const fake = await fakeHomeAgent({
		answers: {
			make_project_dir: (args) => ({ path: args.path }),
			start_agent: () => ({ id: "c1", cwd: "/c", model: "openai-codex/gpt-6.3-astra", status: "running" }),
			agent_status: (args) => ({ id: args.worker_id, status: "idle", model: "openai-codex/gpt-6.3-astra", session: CODEX_SESSION }),
			agent_result: () => "<worker_log>\nHej fra Codex\n</worker_log>",
			send_to_agent: (args) => ({ id: args.worker_id, status: "running" }),
		},
	});
	cleanups.push(() => fake.close());
	const { t, port } = await directSetup(fake);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/direct codex medium rc"));
	await waitFor(() => sentIn(port).some((text) => text.includes("go to Codex on the phone")), { what: "the /direct reply" });
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "første"));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.includes("Hej fra Codex")), { what: "Codex's answer" });
	const start = fake.calls.find((call) => call.name === "start_agent");
	assert.equal(start?.args.model, "openai-codex/gpt-6.3-astra");
	assert.equal(start?.args.effort, "medium", "Codex's models take all five levels: medium stays medium");
	assert.equal(start?.args.any_account, undefined);
	const direct = await directOf(t);
	assert.equal(direct?.session, CODEX_SESSION, "Codex's pi session is the topic's");
	assert.equal(direct?.rc, undefined, "the Claude app is for Claude Code only");
	assert.equal(direct?.account, undefined);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 3, "anden"));
	await waitFor(() => fake.calls.some((call) => call.name === "send_to_agent"), { what: "the second message to the same worker" });
});

test("direct codex: without a login Claude stands in at once, and Codex is tried first again", async () => {
	let codexOk = false;
	const fake = await fakeHomeAgent({
		answers: {
			make_project_dir: (args) => ({ path: args.path }),
			start_agent: (args) => {
				if (args.model === "openai-codex/gpt-6.3-astra") {
					if (!codexOk) throw new Error("openai-codex/gpt-6.3-astra is out of room: no Codex login");
					return { id: "c1", cwd: "/c", model: "openai-codex/gpt-6.3-astra", status: "running" };
				}
				return { id: "s1", cwd: "/c", model: "claude2/opus", status: "running" };
			},
			agent_status: (args) => ({
				id: args.worker_id,
				status: "idle",
				model: args.worker_id === "s1" ? "claude2/opus" : "openai-codex/gpt-6.3-astra",
				session: args.worker_id === "s1" ? "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0" : CODEX_SESSION,
			}),
			agent_result: (args) => `<worker_log>\nSvar fra ${args.worker_id}\n</worker_log>`,
			send_to_agent: (args) => ({ id: args.worker_id, status: "running" }),
			stop_agent: (args) => ({ id: args.worker_id, status: "stopped" }),
		},
	});
	cleanups.push(() => fake.close());
	const { t, port } = await directSetup(fake);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/direct codex"));
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "første"));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.includes("Svar fra s1")), { what: "Claude's answer" });
	const claude = fake.calls.find((call) => call.name === "start_agent" && call.args.model === "claude/opus");
	assert.equal(claude?.args.any_account, true, "Claude on the first account with room");
	assert.match(String(claude?.args.task), /^\[Codex \(GPT-6\.3 Astra\) cannot answer .*\(no Codex login\)/);
	assert.ok(!fake.calls.some((call) => call.name === "pi_session_text"), "no Codex session yet: no transcript");
	assert.ok(sentIn(port).some((text) => text.startsWith("↪ Codex cannot answer now (no Codex login). claude2/opus goes on")));
	let direct = await directOf(t);
	assert.equal(direct?.fallback?.model, "claude2/opus");
	assert.equal(direct?.session, undefined, "Claude's session is not the Codex topic's");
	assert.equal(direct?.account, undefined);

	codexOk = true;
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 3, "tilbage"));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.includes("Svar fra c1")), { what: "Codex's answer" });
	const back = fake.calls.filter((call) => call.name === "start_agent" && call.args.model === "openai-codex/gpt-6.3-astra").at(-1);
	assert.match(String(back?.args.task), /claude2\/opus answered these turns/, "Codex reads the turns Claude answered");
	assert.ok(fake.calls.some((call) => call.name === "stop_agent" && call.args.worker_id === "s1"), "the stand-in stops");
	const backs = sentIn(port).filter((text) => text === "↪ Codex has room again: back in the Codex conversation.");
	assert.equal(backs.length, 1);
	direct = await directOf(t);
	assert.equal(direct?.fallback, undefined);
});

test("direct codex: with no Claude room the next model resumes Codex's pi session, Claude gets a transcript", async () => {
	const fake = await fakeHomeAgent({
		answers: {
			make_project_dir: (args) => ({ path: args.path }),
			start_agent: (args) => {
				if (args.model === "claude/opus") throw new Error("no Claude account has room: claude: 5h 100 %; claude2: plan limit");
				// The first pick in the order has a recorded limit: the order is taken once more without it.
				if (args.model === "auto" && !(args.avoid_models as string[]).includes("agy/gemini-4-hydrogen-medium"))
					throw new Error("Error calling tool 'start_agent': agy/gemini-4-hydrogen-medium is out of room: quota");
				if (args.model === "auto") return { id: "d1", cwd: "/c", model: "deepseek/deepseek-flash", status: "running" };
				throw new Error("Error calling tool 'start_agent': openai-codex/gpt-6.3-astra is out of room until Thu 15:00: ChatGPT usage limit");
			},
			send_to_agent: () => {
				throw new Error("openai-codex/gpt-6.3-astra is out of room: limit reached: ChatGPT usage limit until Thu 15:00");
			},
			pi_session_text: (args) => ({ path: `/phone/workers/handover/pi-${args.session}.md`, turns: 3 }),
			agent_status: (args) => ({ id: args.worker_id, status: "idle", model: "deepseek/deepseek-flash", session: CODEX_SESSION }),
			agent_result: () => "<worker_log>\nSvar fra DeepSeek\n</worker_log>",
		},
	});
	cleanups.push(() => fake.close());
	const { t, port } = await directSetup(fake);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/direct codex"));
	const id = await topicId(t);
	await t.agent.harness.conversation(id, BG).then((conversation) =>
		conversation?.commit(async (tx) => {
			const doc = await tx.doc(ChatSettings, id);
			if (doc.direct !== undefined) {
				doc.direct.worker = "c1";
				doc.direct.session = CODEX_SESSION;
			}
		}, BG),
	);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "videre"));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.includes("Svar fra DeepSeek")), { what: "the stand-in's answer" });
	assert.deepEqual(fake.calls.find((call) => call.name === "pi_session_text")?.args, { session: CODEX_SESSION });
	const claude = fake.calls.find((call) => call.name === "start_agent" && call.args.model === "claude/opus");
	assert.match(String(claude?.args.task), new RegExp(`read /phone/workers/handover/pi-${CODEX_SESSION}\\.md first`));
	const auto = fake.calls.filter((call) => call.name === "start_agent" && call.args.model === "auto").at(-1);
	assert.deepEqual(auto?.args.avoid_models, ["openai-codex/gpt-6.3-astra", "agy/gemini-4-hydrogen-medium"]);
	assert.equal(auto?.args.resume_session, CODEX_SESSION, "a pi model goes on in Codex's own session");
	assert.ok(sentIn(port).some((text) => text.startsWith("↪ Codex cannot answer now (limit reached: ChatGPT usage limit")));
	const direct = await directOf(t);
	assert.equal(direct?.session, CODEX_SESSION, "Codex's session stays the topic's");
	assert.equal(direct?.fallback?.model, "deepseek/deepseek-flash");
});

test("direct codex: a Codex turn that hits the plan's limit goes on with Claude and the transcript", async () => {
	const fake = await fakeHomeAgent({
		answers: {
			make_project_dir: (args) => ({ path: args.path }),
			start_agent: (args) =>
				args.model === "claude/opus"
					? { id: "s1", cwd: "/c", model: "claude2/opus", status: "running" }
					: { id: "c1", cwd: "/c", model: "openai-codex/gpt-6.3-astra", status: "running" },
			pi_session_text: (args) => ({ path: `/phone/workers/handover/pi-${args.session}.md`, turns: 1 }),
			agent_status: (args) =>
				args.worker_id === "c1"
					? { id: "c1", status: "idle", model: "openai-codex/gpt-6.3-astra", session: CODEX_SESSION, effort: "high" }
					: { id: "s1", status: "idle", model: "claude2/opus", session: "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0" },
			agent_result: (args) =>
				args.worker_id === "c1"
					? '<worker_log>\n{"status": "ERROR", "error": "You have hit your ChatGPT usage limit."}\n' +
						"(the turn failed: You have hit your ChatGPT usage limit (plus plan). Try again in ~95 min.)\n</worker_log>"
					: "<worker_log>\nClaude tog over\n</worker_log>",
		},
	});
	cleanups.push(() => fake.close());
	const { t, port } = await directSetup(fake);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/direct codex"));
	// A long message: the stand-in gets it whole, not the progress message's cut of it.
	const long = `byg det ${"og test det ".repeat(60)}SLUT`;
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, long));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.includes("Claude tog over")), { what: "Claude's answer" });
	const claude = fake.calls.find((call) => call.name === "start_agent" && call.args.model === "claude/opus");
	assert.equal(claude?.args.effort, "high");
	assert.match(String(claude?.args.task), /ChatGPT usage limit/);
	assert.match(String(claude?.args.task), /handover\/pi-3e951103/);
	assert.match(String(claude?.args.task), /SLUT$/, "the user's message whole");
	assert.ok(sentIn(port).some((text) => text.startsWith("↪ Codex could not run the turn") && text.includes("claude2/opus goes on")));
	assert.ok(!port.textsIn(CHAT).some((text) => text.includes("Try again in ~95 min.\n")), "the refusal is not posted as an answer");
	const direct = await directOf(t);
	assert.equal(direct?.session, CODEX_SESSION);
	assert.equal(direct?.fallback?.model, "claude2/opus");
	assert.equal(direct?.worker, "s1");
});

test("direct codex: Codex back from a stand-in says so only when it answers, not when its limit stops it at once", async () => {
	let codexStarts = false;
	const fake = await fakeHomeAgent({
		answers: {
			make_project_dir: (args) => ({ path: args.path }),
			start_agent: (args) => {
				if (args.model === "claude/opus") return { id: "s1", cwd: "/c", model: "claude2/opus", status: "running" };
				if (!codexStarts) throw new Error("openai-codex/gpt-6.3-astra is out of room until Fri 08:50: ChatGPT usage limit");
				return { id: "c1", cwd: "/c", model: "openai-codex/gpt-6.3-astra", status: "running" };
			},
			pi_session_text: (args) => ({ path: `/phone/workers/handover/pi-${args.session}.md`, turns: 1 }),
			agent_status: (args) =>
				args.worker_id === "c1"
					? { id: "c1", status: "idle", model: "openai-codex/gpt-6.3-astra", session: CODEX_SESSION, effort: "high" }
					: { id: args.worker_id, status: "idle", model: "claude2/opus", session: "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0" },
			agent_result: (args) =>
				args.worker_id === "c1"
					? '<worker_log>\n{"status": "ERROR", "error": "Codex error: The usage limit has been reached"}\n' +
						"(the turn failed: Codex error: The usage limit has been reached)\n</worker_log>"
					: `<worker_log>\nSvar fra ${args.worker_id}\n</worker_log>`,
			send_to_agent: (args) => ({ id: args.worker_id, status: "running" }),
			stop_agent: (args) => ({ id: args.worker_id, status: "stopped" }),
		},
	});
	cleanups.push(() => fake.close());
	const { t, port } = await directSetup(fake);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/direct codex"));
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "første"));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.includes("Svar fra s1")), { what: "Claude's answer" });

	// The recorded limit has run out, but the plan's has not: Codex starts and fails at once.
	codexStarts = true;
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 3, "anden"));
	await waitFor(() => sentIn(port).some((text) => text.startsWith("↪ Codex could not run the turn")), {
		what: "the hand-over notice",
	});
	await waitFor(() => port.textsIn(CHAT).filter((text) => text.includes("Svar fra s")).length >= 2, { what: "the stand-in's answer" });
	assert.ok(!sentIn(port).includes("↪ Codex has room again: back in the Codex conversation."), "Codex never answered");
	assert.equal((await directOf(t))?.fallback?.model, "claude2/opus");
});
