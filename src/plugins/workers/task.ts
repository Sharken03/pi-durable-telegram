import type { Context } from "@earendil-works/chord";
import { type ConversationId, defineDoc, defineTask, type TaskRuntime, type Tx } from "@earendil-works/pi-durable";
import { ChatInfo, ChatSettings, type ChatView, type Verbose, viewOf } from "../../channel/docs.ts";
import { admitIn } from "../../channel/intake.ts";
import { DELIVER_TASK, type DeliverTask } from "../../delivery/task.ts";
import type { Logger } from "../../runtime/log.ts";
import { classifyTelegramError, telegramErrorSummary } from "../../telegram/errors.ts";
import type { TelegramPort } from "../../telegram/port.ts";
import { postAnswer, trouble, unframe } from "./direct-answer.ts";
import { directDraft, directFinal } from "./direct-view.ts";
import { formatProgress, PROGRESS_LINES, turnActive, type WorkerView } from "./progress.ts";
import type { WorkerClient } from "./rpc.ts";

/**
 * A worker the bot started and is waiting for: what `worker_status` lists and the wake removes. `direct`: the worker is
 * a direct topic's session (`/direct`), so its answer goes to the chat as it is and never to the bot's model.
 */
export type Watched = { worker: string; task: string; cwd: string; model: string; started: number; direct?: boolean };

/** The workers this chat watches, by task id. A watcher is a durable task, so a restart keeps waiting. */
export const WorkerWatch = defineDoc<{ items: Record<string, Watched> }>({
	kind: "tg.workers",
	version: 1,
	checkpointWhen: () => false,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ items: {} }),
});

export const WORKER_TASK = "tg.worker";
type Input = { id: string; worker: string };
/**
 * `chat` is read from ChatInfo on the first poll. `message` is the progress message once sent, with its `text` and the
 * time of the last send or edit, so a restart edits the same message instead of starting a new one.
 */
type State = {
	phase: "poll";
	due: number;
	chat?: { chatId: number; threadId?: number };
	message?: number;
	text?: string;
	at?: number;
	/** A direct turn: the last live draft sent, and when "typing" was last shown. */
	draft?: string;
	typed?: number;
};
type Runtime = TaskRuntime<Input, State, null, object>;

/**
 * Start a watcher for the worker inside the caller's commit, unless one runs: the watcher keeps the progress message
 * and posts the result. A rerun after a restart finds the entry and starts nothing.
 */
export async function watchIn(
	tx: Tx,
	registry: Runtime["registry"],
	conversationId: ConversationId,
	item: Omit<Watched, "started">,
): Promise<void> {
	const doc = await tx.doc(WorkerWatch, conversationId);
	if (Object.hasOwn(doc.items, item.worker)) return;
	doc.items[item.worker] = { ...item, task: item.task.slice(0, 500), started: Date.now() };
	await tx.createTask(
		registry.task(WORKER_TASK) as unknown as WorkerTask,
		{ id: item.worker, worker: item.worker },
		{ ownership: { kind: "conversation" }, background: true, conversationId },
	);
}

/** The client the plugin loaded; undefined when the plugin is off, and then a watcher only reports and stops. */
let client: WorkerClient | undefined;
export function setWorkerClient(next: WorkerClient | undefined): void {
	client = next;
}

/** The same client, for a command that talks to the phone without a worker: /cost reads the balances. */
export function phoneClient(): WorkerClient | undefined {
	return client;
}

/** How often a watcher asks the phone. Core registers the task, the plugin sets the pace. */
export const DEFAULT_POLL_MS = 15_000;
let pollMs = DEFAULT_POLL_MS;
export function setWorkerPollMs(ms: number): void {
	pollMs = ms;
}

/** A direct turn is polled at least this often, so its draft reads as live text. */
const DIRECT_POLL_MS = 2_000;
/** Telegram shows "typing" for about 5 seconds. */
const TYPING_MS = 4_000;

/** Telegram allows about one edit of a message per 5 seconds; the poll is slower by default, this guards faster ones. */
const MIN_EDIT_MS = 5_000;
/** Off with PI_WORKERS_PROGRESS=off: then a worker shows only its result. */
let progressOn = true;
export function setWorkerProgress(on: boolean): void {
	progressOn = on;
}

/** Added to the wake of a worker the phone's watchdog marked stalled: the session is kept, so both ways out work. */
const STALLED_HINT =
	"The worker stopped answering and the phone marked it stalled; its session is kept. Tell the user and offer to stop " +
	"it with worker_stop, or to send it a message with worker_send to go on.";

/** The status of a worker as home-agent reports it. */
async function statusOf(worker: string): Promise<WorkerView> {
	if (client === undefined) throw new Error("the workers plugin is off");
	return client.json<WorkerView>("agent_status", { worker_id: worker });
}

/** A turn runs: the phone says running (print path) or reports an active turn (live process). */
function isActive(view: WorkerView | undefined): boolean {
	return turnActive(view);
}

/**
 * Wait for the worker, waking every `pollMs` on the harness clock: a sleeping task survives a restart, and the poll is a
 * durable sleep rather than a timer, so a service that was down resumes where it was. When the worker is done its log
 * becomes the chat's next message — in the topic that started it, since ChatInfo carries the thread.
 */
async function finish(tx: Tx, runtime: Runtime, worker: string): Promise<void> {
	const doc = await tx.doc(WorkerWatch, runtime.conversationId);
	const entry = Object.hasOwn(doc.items, worker) ? doc.items[worker] : undefined;
	const status = await statusOf(worker).catch(() => undefined);
	const log = client === undefined ? "" : await client.call("agent_result", { worker_id: worker, lines: 40 }).catch(
		(error: unknown) => `(the log could not be read: ${error instanceof Error ? error.message : String(error)})`,
	);
	// A live worker whose turn ended is idle on the phone, or still running until its next sweep; for the model it is done.
	const state = status?.status === "idle" || status?.status === "running" ? "done" : (status?.status ?? "unknown");
	const seconds = status?.seconds === undefined ? "" : `, ${Math.round(status.seconds)}s`;
	const head = entry === undefined ? `[worker ${worker} ${state}${seconds}]` : `[worker ${worker} ${state}${seconds}, ${entry.cwd}]`;
	const { chatId, threadId } = await tx.doc(ChatInfo, runtime.conversationId);
	const deliver = runtime.registry.task(DELIVER_TASK) as unknown as DeliverTask;
	await admitIn(tx, runtime.conversationId, deliver, {
		chatId,
		...(threadId === undefined ? {} : { threadId }),
		// One wake per watcher: a worker that is sent a new message gets a new watcher, and its wake must not be taken
		// for a duplicate of the first one.
		requestId: `worker:${worker}:${runtime.taskId}`,
		content: `${head}\n${state === "stalled" ? `${STALLED_HINT}\n` : ""}${log}`,
	});
	delete doc.items[worker];
}

/**
 * One background, conversation-owned task per worker. Core registers it whether or not the workers plugin is on, so a
 * watcher left by a restart never blocks startup: without the plugin it reports that and stops.
 */
export function createWorkerTask(deps: { port: () => TelegramPort; log: Logger; rich?: boolean }) {
	/**
	 * Send or edit the worker's progress message and return the new checkpoint. A phone without `worker_progress` (an
	 * older home-agent) gives no lines; a Telegram error is logged and the next poll tries again. Never throws.
	 */
	async function showProgress(
		state: State,
		worker: string,
		view: WorkerView,
		now: number,
		final: boolean,
		verbose: "off" | "on" | "full",
	): Promise<State> {
		if (!progressOn || state.chat === undefined || client === undefined) return state;
		if (final && state.message === undefined) return state; // a worker done before the first poll needs no message
		// /verbose off shows no progress; a message sent before the switch still gets its end state.
		if (!final && verbose === "off") return state;
		let lines: readonly string[] = [];
		if (!final && verbose !== "off") {
			const count = PROGRESS_LINES[verbose];
			const read = await client.json<{ progress?: unknown }>("worker_progress", { worker_id: worker, lines: count }).catch(() => undefined);
			lines = Array.isArray(read?.progress)
				? read.progress.filter((line): line is string => typeof line === "string").slice(-count)
				: [];
		}
		const text = formatProgress(worker, view, final ? [] : lines, verbose === "full");
		if (text === state.text || (!final && state.at !== undefined && now - state.at < MIN_EDIT_MS)) return state;
		const { chatId, threadId } = state.chat;
		try {
			if (state.message === undefined) {
				const message = await deps
					.port()
					.sendMessage(chatId, text, { html: true, silent: true, ...(threadId === undefined ? {} : { threadId }) });
				return { ...state, message, text, at: now };
			}
			await deps.port().editMessageText(chatId, state.message, text, { html: true });
			return { ...state, text, at: now };
		} catch (error) {
			const kind = classifyTelegramError(error).kind;
			if (kind === "not_modified") return { ...state, text, at: now };
			deps.log.warn("worker_progress_failed", { worker, ...telegramErrorSummary(error) });
			// A deleted message is not edited again; the next poll sends a new one.
			return kind === "message_gone" ? { ...state, message: undefined, text: undefined } : state;
		}
	}

	/** This turn's progress lines and the text being written; a phone without the fields gives the newest lines. */
	async function turnOf(worker: string): Promise<{ lines: string[]; partial: string }> {
		const first = await client
			?.json<{ progress?: unknown; turn_events?: unknown; partial?: unknown }>("worker_progress", { worker_id: worker, lines: 200 })
			.catch(() => undefined);
		const all = Array.isArray(first?.progress) ? first.progress.filter((line): line is string => typeof line === "string") : [];
		const count = typeof first?.turn_events === "number" ? first.turn_events : all.length;
		return { lines: count <= 0 ? [] : all.slice(-count), partial: typeof first?.partial === "string" ? first.partial : "" };
	}

	/**
	 * A direct turn that runs: "typing" in the chat, and in a rich chat one live draft with the steps and the text being
	 * written, as the bot's own runs show. The draft id is this watcher's task id, so its stop button finds the worker.
	 */
	async function showDirect(state: State, runtime: Runtime, worker: string, verbose: Verbose): Promise<State> {
		if (state.chat === undefined) return state;
		const { chatId, threadId } = state.chat;
		const now = runtime.now();
		let next = state;
		if (state.typed === undefined || now - state.typed >= TYPING_MS) {
			await deps
				.port()
				.sendChatAction(chatId, "typing", undefined, threadId)
				.catch(() => undefined);
			next = { ...next, typed: now };
		}
		if (deps.rich !== true) return next;
		const turn = await turnOf(worker);
		const draft = directDraft(turn.lines, turn.partial, verbose);
		if (draft === state.draft) return next;
		try {
			await deps.port().sendDraft(chatId, Number(runtime.taskId), draft, undefined, threadId);
			return { ...next, draft };
		} catch (error) {
			deps.log.warn("direct_draft_failed", { worker, ...telegramErrorSummary(error) });
			return next;
		}
	}

	/** A direct topic's answer: the turn's last text as the bot's own answers look, with folds and a footer. Never throws. */
	async function postDirect(
		state: State,
		runtime: Runtime,
		worker: string,
		entry: Watched,
		status: WorkerView | undefined,
		view: ChatView,
	): Promise<void> {
		if (state.chat === undefined || state.chat.chatId === 0 || client === undefined) return;
		const log = await client.call("agent_result", { worker_id: worker, lines: 200, last_only: true }).catch(
			(error: unknown) => `(the answer could not be read: ${error instanceof Error ? error.message : String(error)})`,
		);
		const turn = await turnOf(worker);
		const rich = deps.rich === true;
		const { markdown, document } = directFinal(
			{
				answer: unframe(log),
				lines: turn.lines,
				problem: trouble(status?.status),
				model: status?.model ?? entry.model,
				effort: status?.effort,
				ms: runtime.now() - entry.started,
				context: status?.usage?.used,
			},
			view,
			rich,
		);
		try {
			await postAnswer(deps.port(), rich, state.chat, markdown, document);
		} catch (error) {
			deps.log.warn("direct_answer_failed", { worker, ...telegramErrorSummary(error) });
		}
	}

	return defineTask<Input, State, null>({
		name: WORKER_TASK,
		version: 1,
		initial: () => ({ phase: "poll", due: 0 }),
		phases: {
			poll: async (task, runtime, context: Context) => {
				if (client === undefined) {
					runtime.report(new Error(`worker ${task.input.worker} is no longer watched: the workers plugin is off`));
					await runtime.commit(async (tx) => {
						delete (await tx.doc(WorkerWatch, runtime.conversationId)).items[task.input.worker];
					}, context);
					return;
				}
				let state = task.state.checkpoint;
				if (state.chat === undefined) {
					const found: { chat?: NonNullable<State["chat"]> } = {};
					await runtime.commit(async (tx) => {
						const info = await tx.doc(ChatInfo, runtime.conversationId);
						found.chat = { chatId: info.chatId, ...(info.threadId === undefined ? {} : { threadId: info.threadId }) };
						return undefined;
					}, context);
					if (found.chat !== undefined && found.chat.chatId !== 0) state = { ...state, chat: found.chat };
				}
				const status = await statusOf(task.input.worker).catch(() => undefined);
				// Read each poll, so a /verbose change shows from the next poll.
				const view = viewOf(await runtime.snapshot(ChatSettings, runtime.conversationId, context));
				const verbose = view.verbose;
				const watched = (await runtime.snapshot(WorkerWatch, runtime.conversationId, context))?.items ?? {};
				const entry = Object.hasOwn(watched, task.input.worker) ? watched[task.input.worker] : undefined;
				// A direct topic in a rich chat shows its turn as a live draft; the HTML progress message is for the rest.
				const draft = entry?.direct === true && deps.rich === true;
				if (status !== undefined && isActive(status)) {
					if (entry?.direct === true) state = await showDirect(state, runtime, task.input.worker, verbose);
					if (!draft) state = await showProgress(state, task.input.worker, status, runtime.now(), false, verbose);
					const pace = entry?.direct === true ? Math.min(pollMs, DIRECT_POLL_MS) : pollMs;
					await runtime.sleepUntil(runtime.now() + pace, state, context);
					return;
				}
				if (status !== undefined && !draft) await showProgress(state, task.input.worker, status, runtime.now(), true, verbose);
				if (entry?.direct === true) {
					// A crash between the post and the commit posts the answer again on the rerun: twice, never lost.
					await postDirect(state, runtime, task.input.worker, entry, status, view);
					await runtime.commit(async (tx) => {
						delete (await tx.doc(WorkerWatch, runtime.conversationId)).items[task.input.worker];
						return { status: "terminal", outcome: { status: "completed", result: null } };
					}, context);
					return;
				}
				await runtime.commit(async (tx) => {
					await finish(tx, runtime, task.input.worker);
					return { status: "terminal", outcome: { status: "completed", result: null } };
				}, context);
			},
		},
		abort: async (task, runtime, context) => {
			await runtime.commit(async (tx) => {
				delete (await tx.doc(WorkerWatch, runtime.conversationId)).items[task.input.worker];
				return { status: "terminal", outcome: { status: "aborted" } };
			}, context);
		},
	});
}

export type WorkerTask = ReturnType<typeof createWorkerTask>;
