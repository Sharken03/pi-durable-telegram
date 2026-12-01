import { readFile, stat } from "node:fs/promises";
import { basename, dirname, posix } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { defineTask, type TaskId, type TaskRuntime } from "@earendil-works/pi-durable";
import type { WorkerClient } from "../plugins/workers/rpc.ts";
import { PUT_LIMIT_BYTES } from "../plugins/workers/save-to-phone.ts";
import { phoneClient, WORKER_TASK, watchIn } from "../plugins/workers/task.ts";
import { errorSummary, type Logger } from "../runtime/log.ts";
import { telegramErrorSummary } from "../telegram/errors.ts";
import type { TelegramPort } from "../telegram/port.ts";
import { talkSince, withCarry } from "./direct-carry.ts";
import { ChatInfo, ChatSettings, type DirectMode } from "./docs.ts";
import { recordIn } from "./intake.ts";
import { type ChannelRuntime, type CommandScope, type MessageScope, reply } from "./scope.ts";

/** The folder of a direct topic without a project, inside the phone's projects directory. */
export const DIRECT_HOME = "chats/telegram-main";
export const DIRECT_TASK = "tg.direct";

/** One message of a direct topic. `file`: an attachment saved in the bot's inbox, copied to the phone first. */
export type DirectInput = {
	chatId: number;
	threadId?: number;
	messageId: number;
	text: string;
	file?: { path: string; kind: string };
};
type State = { phase: "send" };
type Runtime = TaskRuntime<DirectInput, State, null, object>;

/** `delivery`: what the phone did with a message sent while a session exists (steer, redirect or next_turn). */
type Sent = { id?: string; cwd?: string; model?: string; delivery?: string };

/** A short, silent reply when a message went into a running turn, as Claude Code shows a message sent mid-turn. */
export const DELIVERY_NOTES: Record<string, string> = {
	steer: "↪ Added to the running turn.",
	redirect: "↪ The running turn was stopped; this message starts a new one.",
};

/**
 * Admit a direct topic's message: its key and its task in one commit, as a normal message is admitted, so a redelivered
 * update never sends it twice. No model run starts.
 */
export async function admitDirect(scope: MessageScope, input: { text: string; file?: DirectInput["file"] }): Promise<boolean> {
	const task: DirectInput = {
		chatId: scope.chatId,
		...(scope.threadId === undefined ? {} : { threadId: scope.threadId }),
		messageId: scope.messageId,
		text: input.text,
		...(input.file === undefined ? {} : { file: input.file }),
	};
	const admitted = await scope.conversation.commit(async (tx) => {
		if (!(await recordIn(tx, scope.conversation.id, scope.key, scope.updateId))) return false;
		await tx.createTask(scope.rt.direct, task, {
			ownership: { kind: "conversation" },
			background: true,
			conversationId: scope.conversation.id,
		});
		return true;
	}, BG);
	if (admitted) scope.rt.log.info("direct_admitted", { chat: scope.chatId, message: scope.messageId });
	return admitted;
}

/** The phone's words for a worker it no longer knows: then the topic starts a new session. */
const UNKNOWN_WORKER = /unknown worker/i;

/**
 * Send one message to the topic's Claude Code session: `send_to_agent` while a session exists (the phone steers it into
 * a running turn, or starts the next turn), else `start_agent`. A watcher then posts the answer into the topic.
 */
export function createDirectTask(deps: { port: () => TelegramPort; log: Logger; phoneProjects: string }) {
	async function upload(client: WorkerClient, cwd: string, file: NonNullable<DirectInput["file"]>): Promise<string> {
		const info = await stat(file.path);
		if (info.size > PUT_LIMIT_BYTES) throw new Error(`the ${file.kind} is larger than ${PUT_LIMIT_BYTES} bytes`);
		// inbox/<date>/<message>-<name> in the bot, the same under the session's folder on the phone.
		const target = posix.join(cwd, "inbox", basename(dirname(file.path)), basename(file.path));
		const put = await client.json<{ path: string }>("put_project_file", {
			path: target,
			content_base64: (await readFile(file.path)).toString("base64"),
		});
		return put.path;
	}

	async function deliver(client: WorkerClient, direct: DirectMode, cwd: string, text: string): Promise<Sent & { id: string }> {
		// A window that is gone already is fine: the session file is what the start below resumes.
		if (direct.app === true && direct.session !== undefined)
			await client.json("close_in_app", { session: direct.session }).catch(() => undefined);
		if (direct.worker !== undefined) {
			try {
				const sent = await client.json<Sent>("send_to_agent", { worker_id: direct.worker, text });
				return { ...sent, id: direct.worker };
			} catch (error) {
				if (!(error instanceof Error && UNKNOWN_WORKER.test(error.message))) throw error;
			}
		}
		await client.json("make_project_dir", { path: cwd });
		// The phone picks the first Claude account with room, and goes on with the topic's session when it has one.
		const started = await client.json<Sent & { id: string }>("start_agent", {
			task: text,
			cwd,
			model: direct.model,
			any_account: true,
			...(direct.effort === undefined ? {} : { effort: direct.effort }),
			...(direct.session === undefined ? {} : { resume_session: direct.session }),
		});
		// A new session's first turn: the phone may call it "steer" while it starts, but nothing ran before it.
		const { delivery: _first, ...fresh } = started;
		return fresh;
	}

	async function tell(input: DirectInput, text: string): Promise<void> {
		try {
			await deps.port().sendMessage(input.chatId, text, {
				replyTo: input.messageId,
				silent: true,
				...(input.threadId === undefined ? {} : { threadId: input.threadId }),
			});
		} catch (error) {
			deps.log.warn("direct_notice_failed", { chat: input.chatId, ...telegramErrorSummary(error) });
		}
	}

	return defineTask<DirectInput, State, null>({
		name: DIRECT_TASK,
		version: 1,
		initial: () => ({ phase: "send" }),
		phases: {
			send: async (task, runtime: Runtime, context: Context) => {
				const input = task.input;
				const settings = await runtime.snapshot(ChatSettings, runtime.conversationId, context);
				const direct = settings?.direct;
				const cwd = settings?.project ?? posix.join(deps.phoneProjects, DIRECT_HOME);
				const client = phoneClient();
				let done: (Sent & { id: string }) | undefined;
				let text = input.text;
				if (client === undefined) await tell(input, "Direct mode needs the workers plugin, and it is off. Use /plugins.");
				else if (direct === undefined) await tell(input, "Direct mode is off in this topic; send the message again.");
				else {
					try {
						if (input.file !== undefined) {
							const path = await upload(client, cwd, input.file);
							text = `[attachment] ${input.file.kind} saved on the phone at ${path}\n${text}`.trim();
						}
						// The first message after /direct again also tells what was said with the bot's model meanwhile.
						if (direct.carryFrom !== undefined)
							text = withCarry(await talkSince(runtime, direct.carryFrom, context), text);
						done = await deliver(client, direct, cwd, text);
						const note = DELIVERY_NOTES[done.delivery ?? ""];
						if (note !== undefined) await tell(input, note);
					} catch (error) {
						const reason = error instanceof Error ? error.message : errorSummary(error);
						deps.log.warn("direct_send_failed", { chat: input.chatId, error: reason.slice(0, 300) });
						await tell(input, `Claude Code on the phone did not get the message: ${reason.slice(0, 300)}`);
					}
				}
				await runtime.commit(async (tx) => {
					if (done !== undefined && direct !== undefined) {
						const doc = await tx.doc(ChatSettings, runtime.conversationId);
						// Kept only while the topic still has the same model and effort: /direct with a new choice starts over.
						if (doc.direct?.model === direct.model && doc.direct.effort === direct.effort) {
							doc.direct.worker = done.id;
							delete doc.direct.app;
							delete doc.direct.carryFrom;
							if (done.model !== undefined) doc.direct.account = done.model.split("/", 1)[0];
						}
						await watchIn(tx, runtime.registry, runtime.conversationId, {
							worker: done.id,
							task: text,
							cwd: done.cwd ?? cwd,
							model: done.model ?? direct.model,
							direct: true,
						});
					}
					return { status: "terminal", outcome: { status: "completed", result: null } };
				}, context);
			},
		},
		abort: async (_task, runtime, context) => {
			await runtime.commit(async () => ({ status: "terminal", outcome: { status: "aborted" } }), context);
		},
	});
}

export type DirectTask = ReturnType<typeof createDirectTask>;

/** The topic's direct setting when it has a session on the phone and the workers plugin is on. */
async function session(scope: CommandScope): Promise<{ client: WorkerClient; worker: string } | undefined> {
	const direct = (await scope.rt.harness.snapshot(ChatSettings, scope.conversation.id, BG))?.direct;
	const client = phoneClient();
	return direct?.worker === undefined || client === undefined ? undefined : { client, worker: direct.worker };
}

/**
 * /stop in a direct topic: stop the turn Claude Code runs and keep its session, so the next message goes on in it.
 * False when the topic is not direct; then /stop stops the bot's own run.
 */
export async function stopDirect(scope: CommandScope): Promise<boolean> {
	if ((await scope.rt.harness.snapshot(ChatSettings, scope.conversation.id, BG))?.direct === undefined) return false;
	const found = await session(scope);
	if (found === undefined) {
		await reply(scope, "Nothing is running.");
		return true;
	}
	try {
		const done = await found.client.json<{ stop_reason?: string }>("worker_interrupt", { worker_id: found.worker });
		await reply(scope, done.stop_reason === "no_turn" ? "Nothing is running." : "Stopped. The Claude Code session is kept.");
	} catch (error) {
		const reason = error instanceof Error ? error.message : errorSummary(error);
		await reply(scope, `Could not stop Claude Code: ${reason.slice(0, 300)}`);
	}
	return true;
}

/**
 * /new in a direct topic: end the Claude Code session; the next message starts a new one. False when the topic is not
 * direct; then /new resets the bot's own context.
 */
export async function newDirect(scope: CommandScope): Promise<boolean> {
	if ((await scope.rt.harness.snapshot(ChatSettings, scope.conversation.id, BG))?.direct === undefined) return false;
	const found = await session(scope);
	if (found !== undefined) {
		await found.client.json("stop_agent", { worker_id: found.worker }).catch((error: unknown) => {
			scope.rt.log.warn("direct_stop_failed", { worker: found.worker, error: errorSummary(error) });
		});
	}
	const settings = (await scope.rt.harness.snapshot(ChatSettings, scope.conversation.id, BG))?.direct;
	const client = phoneClient();
	if (settings?.app === true && settings.session !== undefined && client !== undefined) {
		await client.json("close_in_app", { session: settings.session }).catch((error: unknown) => {
			scope.rt.log.warn("direct_app_close_failed", { error: errorSummary(error) });
		});
	}
	await scope.conversation.commit(async (tx) => {
		const doc = await tx.doc(ChatSettings, scope.conversation.id);
		if (doc.direct !== undefined) {
			delete doc.direct.worker;
			delete doc.direct.session;
			delete doc.direct.account;
			delete doc.direct.app;
			delete doc.direct.appUrl;
			delete doc.direct.log;
			delete doc.direct.carryFrom;
		}
		delete doc.pausedDirect;
	}, BG);
	await reply(scope, "New Claude Code session: the next message starts it. The old session is kept on the phone.");
	return true;
}

/**
 * The stop button of a direct turn's draft: the draft id is the id of the task that watches the worker. A scope for
 * /stop when that watcher runs in this chat; undefined otherwise.
 */
export async function directDraftScope(
	rt: ChannelRuntime,
	chatId: number,
	draftId: number,
	updateId: number,
): Promise<CommandScope | undefined> {
	if (!Number.isSafeInteger(draftId) || draftId <= 0) return undefined;
	const task = await rt.harness.getTask(draftId as TaskId, BG);
	if (task?.kind !== WORKER_TASK || task.state.status === "terminal") return undefined;
	const info = await rt.harness.snapshot(ChatInfo, task.conversationId, BG);
	if (info?.chatId !== chatId) return undefined;
	const conversation = await rt.harness.conversation(task.conversationId, BG);
	if (conversation === undefined) return undefined;
	return {
		rt,
		conversation,
		chatId,
		updateId,
		key: `tg:${chatId}:stop:${updateId}`,
		...(info.threadId === undefined ? {} : { threadId: info.threadId }),
	};
}

/**
 * /direct off: stop the topic's Claude Code worker, close its Claude app session, and keep the mode as paused: its
 * choices for the panel's Claude Code button, and its session, so `/direct` again goes on with it and the bot's model
 * can read its last turns. True when there was a session to keep.
 */
export async function pauseDirect(scope: CommandScope): Promise<boolean> {
	const direct = (await scope.rt.harness.snapshot(ChatSettings, scope.conversation.id, BG))?.direct;
	const client = phoneClient();
	if (direct?.worker !== undefined && client !== undefined) {
		await client.json("stop_agent", { worker_id: direct.worker }).catch((error: unknown) => {
			scope.rt.log.warn("direct_stop_failed", { worker: direct.worker, error: errorSummary(error) });
		});
	}
	if (direct?.app === true && direct.session !== undefined && client !== undefined) {
		await client.json("close_in_app", { session: direct.session }).catch((error: unknown) => {
			scope.rt.log.warn("direct_app_close_failed", { error: errorSummary(error) });
		});
	}
	const last = (await scope.conversation.entries({ order: "descending" }, 1, undefined, BG)).items[0];
	let kept = false;
	await scope.conversation.commit(async (tx) => {
		const doc = await tx.doc(ChatSettings, scope.conversation.id);
		const now = doc.direct;
		delete doc.direct;
		if (now === undefined) return;
		const { worker: _worker, app: _app, appUrl: _url, carryFrom: _carry, ...paused } = now;
		// Without a session only the choices are kept, for the panel's Claude Code button.
		if (now.session === undefined) {
			doc.pausedDirect = paused;
			return;
		}
		// No entry yet: the talk after it starts at the first entry.
		doc.pausedDirect = { ...paused, afterEntry: last === undefined ? 0 : Number(last.id) };
		kept = true;
	}, BG);
	return kept;
}
