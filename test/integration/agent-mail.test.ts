import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { type AgentMail, type MailTopic, startAgentMail } from "../../src/channel/agent-mail.ts";
import { createDirectTask } from "../../src/channel/direct.ts";
import { ChatMap, ChatSettings, chatKey, type DirectMode, TopicNames } from "../../src/channel/docs.ts";
import type { ChannelRuntime } from "../../src/channel/scope.ts";
import type { WorkerClient } from "../../src/plugins/workers/rpc.ts";
import { setWorkerClient } from "../../src/plugins/workers/task.ts";
import { createLogger } from "../../src/runtime/log.ts";
import { CHAT, newFaux, startTestAgent, tempDir } from "../helpers/agent.ts";
import { waitFor } from "../helpers/env.ts";
import { FakeTelegram } from "../helpers/fake-telegram.ts";
import { textUpdate } from "../helpers/updates.ts";

const THREAD = 42;
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	setWorkerClient(undefined);
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A phone that offers `waiting` until it is taken, and records what the topic's worker gets. */
function fakePhone(options: { loseTaken?: number; broken?: boolean } = {}) {
	const state = { waiting: [] as AgentMail[], sent: [] as string[], topics: [] as MailTopic[], syncs: 0, lose: options.loseTaken ?? 0 };
	const answer = (name: string, args: Record<string, unknown>): unknown => {
		if (name === "agent_inbox_sync") {
			state.syncs++;
			if (options.broken === true) throw new Error("unknown tool");
			state.topics = args.topics as MailTopic[];
			const taken = args.taken as string[];
			if (taken.length > 0 && state.lose-- > 0) throw new Error("connection lost");
			state.waiting = state.waiting.filter((mail) => !taken.includes(mail.key));
			return { messages: state.waiting };
		}
		if (name === "send_to_agent") {
			state.sent.push(`${String(args.worker_id)}: ${String(args.text)}`);
			return { delivery: "next_turn", model: "claude/opus" };
		}
		return { turn_active: false };
	};
	const client: WorkerClient = {
		call: async (name, args) => JSON.stringify(answer(name, args)),
		json: async <T>(name: string, args: Record<string, unknown>) => answer(name, args) as T,
	};
	return { state, client };
}

async function setup(phone: ReturnType<typeof fakePhone>, direct: Partial<DirectMode> = {}) {
	const { dir, cleanup } = await tempDir();
	const port = new FakeTelegram();
	const t = await startTestAgent({ dir, faux: newFaux(), port });
	cleanups.push(cleanup, () => t.close());
	const { harness } = t.agent;
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/direct opus high", { threadId: THREAD }));
	const id = (await harness.snapshot(ChatMap, BG))?.chats[chatKey(CHAT, THREAD)] as ConversationId;
	const conversation = await harness.conversation(id, BG);
	assert.ok(conversation !== undefined);
	await conversation.commit(async (tx) => {
		const doc = await tx.doc(ChatSettings, id);
		Object.assign(doc.direct ?? {}, { worker: "w1", session: "s-1", lastTurnAt: Date.now(), ...direct });
		(await tx.doc(TopicNames)).topics[chatKey(CHAT, THREAD)] = { name: "AI: Agents", implicit: false };
	}, BG);
	setWorkerClient(phone.client);
	const logs: string[] = [];
	const log = createLogger({ level: "debug", sink: (_level, line) => logs.push(line) });
	const task = createDirectTask({ port: () => port, log, phoneProjects: "/p" });
	const rt = { harness, port, log, allowed: new Set([CHAT]), direct: task } as unknown as ChannelRuntime;
	const stop = startAgentMail(rt, { pollMs: 5, retryMs: 5 });
	cleanups.push(stop);
	return { port, logs, id: String(id), stop };
}

const mail = (topic: string, key = "1-a"): AgentMail => ({ key, topic, from: "Pi chat", text: "The build is green", prompt: "PROMPT green" });
const posts = (port: FakeTelegram) => port.created(CHAT).filter((message) => message.text.startsWith("✉️"));

test("agent mail: a message shows in its topic and goes to the topic's worker once, also when the confirmation is lost", async () => {
	const phone = fakePhone({ loseTaken: 2 });
	const { port, id } = await setup(phone);
	await waitFor(() => phone.state.topics.find((topic) => topic.topic === id), { what: "the topic list" });
	const [topic] = phone.state.topics;
	assert.deepEqual({ ...topic, last: 0 }, { topic: id, name: "AI: Agents", model: "claude/opus", worker: "w1", session: "s-1", last: 0 });
	phone.state.waiting = [mail(id)];
	await waitFor(() => (phone.state.waiting.length === 0 && phone.state.sent.length > 0 ? true : undefined), { what: "the message" });
	assert.deepEqual(phone.state.sent, ["w1: PROMPT green"]);
	assert.deepEqual(posts(port).map((post) => [post.text, post.threadId]), [['✉️ From agent "Pi chat":\nThe build is green', THREAD]]);
});

test("agent mail: a topic in the Claude app, or without use for a week, is not an agent", async () => {
	for (const direct of [{ app: true }, { lastTurnAt: Date.now() - 8 * 24 * 3600_000 }]) {
		const phone = fakePhone();
		await setup(phone, direct);
		await waitFor(() => (phone.state.syncs > 1 ? true : undefined), { what: "a call" });
		assert.deepEqual(phone.state.topics, []);
	}
});

test("agent mail: a phone without the tool gives one warning, and the polling goes on; stop ends it", async () => {
	const phone = fakePhone({ broken: true });
	const { logs, stop } = await setup(phone);
	await waitFor(() => (phone.state.syncs > 3 ? true : undefined), { what: "more calls" });
	await stop();
	assert.equal(logs.filter((line) => line.includes("agent_mail_failed")).length, 1);
	const { syncs } = phone.state;
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.equal(phone.state.syncs, syncs);
});
