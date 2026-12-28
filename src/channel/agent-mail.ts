import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { phoneClient } from "../plugins/workers/task.ts";
import type { WorkerClient } from "../plugins/workers/rpc.ts";
import { errorSummary } from "../runtime/log.ts";
import { telegramErrorSummary } from "../telegram/errors.ts";
import type { DirectInput } from "./direct.ts";
import { ChatMap, ChatSettings, TopicNames } from "./docs.ts";
import { knownAs, recordIn } from "./intake.ts";
import type { ChannelRuntime } from "./scope.ts";

/** How often the bot asks the phone for messages from other agents. */
const POLL_MS = 10_000;
/** The pause after a failed call: the phone is away, or its home-agent does not have the tool. */
const RETRY_MS = 60_000;
const CALL_TIMEOUT_MS = 20_000;
/** A topic that nobody used for this long is no agent that others can write to. */
const TOPIC_AGE_MS = 7 * 24 * 3600_000;
/** A message that fails this often is dropped, for example because its topic was deleted. */
const MAX_POSTS = 5;
const SHOWN_CHARS = 3500;

/** A direct topic as the phone's `agent_inbox_sync` takes it. */
export type MailTopic = { topic: string; name: string; model: string; worker?: string; session?: string; last?: number };
/** `text`: what the other agent wrote; `prompt`: the same with the sender and how to reply, for the session. */
export type AgentMail = { key: string; topic: string; from: string; text: string; prompt: string };

/** Where a conversation's messages go: `<chat>` or `<chat>:<thread>` (`chatKey`). */
function placeOf(key: string): { chatId: number; threadId?: number } {
	const [chat, thread] = key.split(":");
	return { chatId: Number(chat), ...(thread === undefined ? {} : { threadId: Number(thread) }) };
}

/** The direct topics with a session on the phone; one that is open in the Claude app has its own inbox there. */
export async function mailTopics(rt: ChannelRuntime, now: number): Promise<{ topics: MailTopic[]; keys: Map<string, string> }> {
	const chats = (await rt.harness.snapshot(ChatMap, BG))?.chats ?? {};
	const names = (await rt.harness.snapshot(TopicNames, BG))?.topics ?? {};
	const topics: MailTopic[] = [];
	const keys = new Map<string, string>();
	for (const [key, id] of Object.entries(chats)) {
		const { chatId, threadId } = placeOf(key);
		if (!rt.allowed.has(chatId)) continue;
		const direct = (await rt.harness.snapshot(ChatSettings, id as ConversationId, BG))?.direct;
		if (direct === undefined || direct.app === true) continue;
		if (direct.worker === undefined && direct.session === undefined) continue;
		if (direct.lastTurnAt !== undefined && now - direct.lastTurnAt > TOPIC_AGE_MS) continue;
		topics.push({
			topic: String(id),
			name: names[key]?.name ?? (threadId === undefined ? "Telegram main chat" : `Telegram topic ${threadId}`),
			model: direct.model,
			...(direct.worker === undefined ? {} : { worker: direct.worker }),
			...(direct.session === undefined ? {} : { session: direct.session }),
			...(direct.lastTurnAt === undefined ? {} : { last: direct.lastTurnAt }),
		});
		keys.set(String(id), key);
	}
	return { topics, keys };
}

/**
 * Show the message in its topic and send it to the topic's session, as if the user had written it there. The post comes
 * first, so the session's answer is a reply to it. False when the post failed.
 */
async function admit(rt: ChannelRuntime, mail: AgentMail, place: { chatId: number; threadId?: number }): Promise<boolean> {
	const conversation = await rt.harness.conversation(Number(mail.topic) as ConversationId, BG);
	if (conversation === undefined) {
		rt.log.warn("agent_mail_no_conversation", { topic: mail.topic });
		return true;
	}
	const key = `agent:${mail.key}`;
	if ((await knownAs(rt.harness, conversation, key, undefined, BG)) !== undefined) return true;
	const text = mail.text.length > SHOWN_CHARS ? `${mail.text.slice(0, SHOWN_CHARS)}…` : mail.text;
	let messageId: number;
	try {
		messageId = await rt.port.sendMessage(place.chatId, `✉️ From agent "${mail.from}":\n${text}`, {
			silent: true,
			...(place.threadId === undefined ? {} : { threadId: place.threadId }),
		});
	} catch (error) {
		rt.log.warn("agent_mail_post_failed", { chat: place.chatId, ...telegramErrorSummary(error) });
		return false;
	}
	const input: DirectInput = { ...place, messageId, text: mail.prompt };
	await conversation.commit(async (tx) => {
		if (!(await recordIn(tx, conversation.id, key))) return;
		await tx.createTask(rt.direct, input, {
			ownership: { kind: "conversation" },
			background: true,
			conversationId: conversation.id,
		});
	}, BG);
	rt.log.info("agent_mail_admitted", { chat: place.chatId, message: messageId, chars: mail.text.length });
	return true;
}

/**
 * Pass messages that other agents on the phone send to a direct topic's session on to that topic. The phone cannot
 * call the bot, so the bot asks. The phone offers a message until the bot says that it has it (`taken`). Returns a
 * function that stops the polling and waits for the call that runs.
 */
export function startAgentMail(rt: ChannelRuntime, options: { pollMs?: number; retryMs?: number } = {}): () => Promise<void> {
	const pollMs = options.pollMs ?? POLL_MS;
	const failedPosts = new Map<string, number>();
	const stopping = new AbortController();
	let timer: NodeJS.Timeout | undefined;
	let running: Promise<void> = Promise.resolve();
	let failure: string | undefined;

	const check = async (client: WorkerClient): Promise<void> => {
		const { topics, keys } = await mailTopics(rt, Date.now());
		const sync = async (taken: string[]) => {
			const signal = AbortSignal.any([stopping.signal, AbortSignal.timeout(CALL_TIMEOUT_MS)]);
			const answer = await client.json<{ messages?: AgentMail[] }>("agent_inbox_sync", { topics, taken }, signal);
			return answer.messages ?? [];
		};
		const taken: string[] = [];
		for (const mail of await sync([])) {
			if (stopping.signal.aborted) break;
			const key = keys.get(mail.topic);
			if (key === undefined) continue;
			// One message that fails must not hold back the others.
			const admitted = await admit(rt, mail, placeOf(key)).catch((error: unknown) => {
				rt.log.warn("agent_mail_admit_failed", { topic: mail.topic, error: errorSummary(error) });
				return false;
			});
			if (admitted) taken.push(mail.key);
			else {
				const failed = (failedPosts.get(mail.key) ?? 0) + 1;
				failedPosts.set(mail.key, failed);
				if (failed < MAX_POSTS) continue;
				rt.log.warn("agent_mail_dropped", { topic: mail.topic });
				taken.push(mail.key);
			}
			failedPosts.delete(mail.key);
		}
		// A lost confirmation is harmless: the phone offers the message again, and its key is known.
		if (taken.length > 0) await sync(taken);
	};

	const run = async (): Promise<void> => {
		let pause = pollMs;
		const client = phoneClient();
		try {
			if (client !== undefined) await check(client);
			if (failure !== undefined) rt.log.info("agent_mail_back");
			failure = undefined;
		} catch (error) {
			pause = options.retryMs ?? RETRY_MS;
			const reason = errorSummary(error).slice(0, 200);
			if (!stopping.signal.aborted && reason !== failure) rt.log.warn("agent_mail_failed", { error: reason });
			failure = reason;
		}
		if (!stopping.signal.aborted) next(pause);
	};
	const next = (pause: number) => {
		timer = setTimeout(() => {
			running = run();
		}, pause);
		timer.unref();
	};
	next(pollMs);
	return () => {
		stopping.abort();
		clearTimeout(timer);
		return running;
	};
}
