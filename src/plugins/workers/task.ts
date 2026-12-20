import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import { type ConversationId, defineDoc, defineTask, type TaskRuntime, type Tx } from "@earendil-works/pi-durable";
import { appendTurn, compacted, withoutCarry, withoutSeed } from "../../channel/direct-carry.ts";
import { codexStandIn, isCodex } from "../../channel/direct-codex.ts";
import {
	AnswerMessages,
	ChatInfo,
	ChatSettings,
	type ChatView,
	chatKey,
	isDirectEffort,
	rememberAnswer,
	TopicNames,
	viewOf,
} from "../../channel/docs.ts";
import { admitIn } from "../../channel/intake.ts";
import { Memory, type MemoryTask, queueMemory } from "../../channel/memory.ts";
import { Notes, notesLines } from "../../channel/notes.ts";
import { keepNotice, takeNotices } from "../../channel/notices.ts";
import { STAND_IN, seeded } from "../../channel/seed.ts";
import { normalizeTopicName } from "../../channel/topic-names.ts";
import { recordTurn, toolLines } from "../../channel/turns.ts";
import { DELIVER_TASK, type DeliverTask } from "../../delivery/task.ts";
import type { Logger } from "../../runtime/log.ts";
import { classifyTelegramError, telegramErrorSummary } from "../../telegram/errors.ts";
import type { TelegramPort } from "../../telegram/port.ts";
import { topicNotModified } from "../../telegram/rename-topic.ts";
import { type LastSent, lostJobs, postAnswer, takeRename, trouble, unframe } from "./direct-answer.ts";
import { sendPhoneFiles, takeFiles } from "./direct-files.ts";
import { DIRECT_PRICE_TASK, type DirectPriceTask, priceDue } from "./direct-price.ts";
import { directFinal, directSpend, footerHead } from "./direct-view.ts";
import { formatProgress, PROGRESS_LINES, turnActive, type WorkerView, withAnswerSoFar } from "./progress.ts";
import type { WorkerClient } from "./rpc.ts";

/**
 * A worker the bot started and is waiting for: what `worker_status` lists and the wake removes. `direct`: the worker is
 * a direct topic's session (`/direct`), so its answer goes to the chat as it is and never to the bot's model. `task`
 * is cut to 500 characters for the progress message; `q` holds a direct turn's own words whole, for the turn's record.
 */
export type Watched = {
	worker: string;
	task: string;
	cwd: string;
	model: string;
	started: number;
	direct?: boolean;
	q?: string;
	/** A model already handed this turn on once: a dead end must not hop model to model. */
	retried?: boolean;
	/**
	 * The notice that the topic's own model is back after a stand-in. It is sent only when this turn answers: a model
	 * the phone let start can still fail at once on its limit, and then the hand-over sends its own notice.
	 */
	back?: string;
};

/** A direct turn's own words, without the blocks the bot put in front; the phone takes at most 20,000 characters. */
export function ownWords(task: string): string {
	return withoutCarry(task).slice(0, 20_000);
}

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
	/** When "typing" was last shown in the chat. */
	typed?: number;
	/**
	 * A direct turn ended while the worker still ran background jobs: its turns plus wakes then. The watcher stays and
	 * posts the next turn, which the worker starts itself when a job ends, or the user starts with a message.
	 */
	seen?: number;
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
	const known = Object.hasOwn(doc.items, item.worker) ? doc.items[item.worker] : undefined;
	if (known !== undefined) {
		// A watcher that waits for the worker's background jobs follows the new turn too.
		known.task = item.task.slice(0, 500);
		if (item.q === undefined) delete known.q;
		else known.q = item.q;
		if (item.back === undefined) delete known.back;
		else known.back = item.back;
		known.started = Date.now();
		return;
	}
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

/** The phone's Claude accounts: account 1 and account 2. */
export const CLAUDE_ACCOUNTS = new Set(["claude", "claude2"]);

/** True for a model on one of the phone's Claude accounts, such as `claude2/opus`. */
export function isClaude(model: string | undefined): boolean {
	return CLAUDE_ACCOUNTS.has(model?.split("/", 1)[0] ?? "");
}

/**
 * Whether `model` is a direct topic's own model and not a stand-in: any Claude account for a Claude topic, the same
 * provider for another (Codex).
 */
export function isOwn(topicModel: string, model: string | undefined): boolean {
	return isClaude(topicModel) ? isClaude(model) : model?.split("/", 1)[0] === topicModel.split("/", 1)[0];
}

/** The phone's error when no Claude account has room: the topic goes on with the next free model. */
export const NO_ROOM = /no Claude account has room/i;

function accountName(provider: string): string {
	return provider === "claude2" ? "account 2" : "account 1";
}

/** Claude Code's words when the account's plan is used up; only a short answer can be that refusal. */
const USED_UP = /hit your (?:[\w-]+ )?limit|usage limit|out of (?:usage )?credits/i;

export function usedUp(answer: string): boolean {
	return answer.length <= 400 && USED_UP.test(answer);
}

/**
 * Words a model or its provider use when *it* cannot run the turn at all: its own quota, a rate limit, no capacity.
 * Only the tail of a log is read, so an answer that merely talks about quotas does not count.
 */
const MODEL_TROUBLE =
	/individual quota reached|quota reached|rate limit|usage limit|hit your .{0,14}limit|out of (?:usage )?credits|no capacity available|\b(?:429|503)\b|out of room/i;

export function modelTrouble(answer: string): string | undefined {
	const tail = (answer ?? "").slice(-600);
	for (const line of tail.split("\n").reverse()) {
		const clean = line.trim();
		if (clean !== "" && MODEL_TROUBLE.test(clean)) return clean.slice(0, 160);
	}
	return undefined;
}

/**
 * The turn's own result envelope saying it failed, as the live transports send it: one JSON line with
 * `"status": "ERROR"`. The phone reports such a worker as idle (the process stays alive for the next turn),
 * so the envelope is the only failing signal there is. The line must parse as JSON, so an answer that only
 * quotes such an envelope while explaining it is not taken for one.
 */
export function errorEnvelope(answer: string): boolean {
	for (const line of (answer ?? "").slice(-600).split("\n").slice(-8).reverse()) {
		const text = line.trim();
		if (!text.startsWith("{") || !text.endsWith("}")) continue;
		try {
			const parsed: unknown = JSON.parse(text);
			const status =
				typeof parsed === "object" && parsed !== null ? (parsed as { status?: unknown }).status : undefined;
			if (typeof status === "string" && status.toLowerCase() === "error") return true;
		} catch {
			// a prose line that happens to start with a brace
		}
	}
	return false;
}

/** A failed notice with one of these kinds is sent again at the next poll: twice at worst, never lost. */
const LATER: ReadonlySet<string> = new Set(["retry_after", "unknown", "unavailable"]);

/** The task a direct turn has when the worker started it itself, after a background job ended. */
const BACKGROUND_TASK = "[A background job ended]";

/** What the other account gets for a turn the worker started itself, when the first account ran out in it. */
const CONTINUE_TASK =
	"Your Claude account ran out of usage in the middle of your turn. You now run on the other account, in the same " +
	"conversation. Go on with the task from where you stopped.";

/**
 * The phone moved the worker to the other Claude account during this watch, because its own was used up: one line
 * above the answer.
 */
export function switchNote(status: WorkerView | undefined, entry: Watched): string | undefined {
	const at = status?.switched_at;
	if (typeof at !== "number" || at * 1000 < entry.started || typeof status?.switched !== "string") return undefined;
	const [from, to] = status.switched.split(":", 1)[0]?.split(" → ") ?? [];
	const name = (model: string | undefined) => accountName((model ?? "").split("/", 1)[0] ?? "");
	return `↪ Claude ${name(from)} was used up; ${name(to)} went on in the same conversation.`;
}

/** Every turn of a worker: the ones a message started and the ones it started itself. */
export function turnsOf(status: WorkerView | undefined): number {
	return (status?.turns ?? 0) + (status?.wakes ?? 0);
}

/** Two notes about one answer, each on its own line; an empty list is no note at all. */
function notes(...lines: (string | undefined)[]): string | undefined {
	const kept = lines.filter((line): line is string => line !== undefined && line.trim() !== "");
	return kept.length === 0 ? undefined : kept.join("\n\n");
}

/** A direct turn is polled at least this often, so its message reads as live text. */
const DIRECT_POLL_MS = 2_000;
/** Telegram shows "typing" for about 5 seconds. */
const TYPING_MS = 4_000;
/**
 * The longest a watcher waits in memory before it stores its checkpoint: each store is two commits of about nine
 * database pages on the host's SD card. `mustStore` stores at once what a restart needs, so this can be long.
 */
export const STORE_MS = 10 * 60_000;

/** Whether a restart needs `next` and not `stored`: the rest (text, times) only paces edits and "typing". */
function mustStore(stored: State, next: State): boolean {
	return (
		stored.message !== next.message ||
		stored.seen !== next.seen ||
		stored.chat?.chatId !== next.chat?.chatId ||
		stored.chat?.threadId !== next.chat?.threadId
	);
}

/** Wait inside a phase on the harness timer; rejects when the invocation is aborted or the service stops. */
function pause(runtime: Runtime, ms: number): Promise<void> {
	return new Promise((resolve, reject) => {
		const { signal } = runtime;
		if (signal.aborted) return reject(signal.reason);
		const stop = () => {
			disarm();
			reject(signal.reason);
		};
		const disarm = runtime.setTimer(() => {
			signal.removeEventListener("abort", stop);
			resolve();
		}, ms);
		signal.addEventListener("abort", stop, { once: true });
	});
}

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
	return client.json<WorkerView>("agent_status", { worker_id: worker }, undefined, { idempotent: true });
}

/** A turn runs: the phone says running (print path) or reports an active turn (live process). */
function isActive(view: WorkerView | undefined): boolean {
	return turnActive(view);
}

/**
 * When the worker is done its log becomes the chat's next message — in the topic that started it, since ChatInfo
 * carries the thread.
 */
async function finish(tx: Tx, runtime: Runtime, worker: string): Promise<void> {
	const doc = await tx.doc(WorkerWatch, runtime.conversationId);
	const entry = Object.hasOwn(doc.items, worker) ? doc.items[worker] : undefined;
	const status = await statusOf(worker).catch(() => undefined);
	const log =
		client === undefined
			? ""
			: await client
					.call("agent_result", { worker_id: worker, lines: 40 }, undefined, { idempotent: true })
					.catch(
						(error: unknown) =>
							`(the log could not be read: ${error instanceof Error ? error.message : String(error)})`,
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
export function createWorkerTask(deps: {
	port: () => TelegramPort;
	log: Logger;
	rich?: boolean;
	/** Whether a rich answer streams as a native draft; this watch no longer sends one, but the plugin passes it. */
	drafts?: boolean;
	/** The topic's memory reads each recorded direct turn. */
	memory?: MemoryTask;
	/** The projects folder on the phone, where a stand-in's seed file goes. */
	phoneProjects?: string;
}) {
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
		writing = false,
	): Promise<State> {
		if (!progressOn || state.chat === undefined || client === undefined) return state;
		if (final && state.message === undefined) return state; // a worker done before the first poll needs no message
		// /verbose off shows no progress; a message sent before the switch still gets its end state.
		if (!final && verbose === "off") return state;
		let lines: readonly string[] = [];
		let partial = "";
		if (!final && verbose !== "off") {
			const count = PROGRESS_LINES[verbose];
			const read = await client
				.json<{ progress?: unknown; turn_events?: unknown; partial?: unknown }>(
					"worker_progress",
					{ worker_id: worker, lines: count },
					undefined,
					{ idempotent: true },
				)
				.catch(() => undefined);
			if (writing && typeof read?.partial === "string") partial = read.partial;
			const all = Array.isArray(read?.progress)
				? read.progress.filter((line): line is string => typeof line === "string")
				: [];
			// `turn_events` is how much of the log the current turn wrote: an older turn's lines stay out of the message.
			const fresh = typeof read?.turn_events === "number" ? Math.max(0, read.turn_events) : all.length;
			lines = fresh === 0 ? [] : all.slice(-Math.min(fresh, all.length)).slice(-count);
		}
		// A direct turn also shows the answer as it is written; the finished answer comes as its own message.
		const text = withAnswerSoFar(formatProgress(worker, view, final ? [] : lines, verbose === "full"), partial);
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
			?.json<{ progress?: unknown; turn_events?: unknown; partial?: unknown }>(
				"worker_progress",
				{ worker_id: worker, lines: 200 },
				undefined,
				{ idempotent: true },
			)
			.catch(() => undefined);
		const all = Array.isArray(first?.progress) ? first.progress.filter((line): line is string => typeof line === "string") : [];
		const count = typeof first?.turn_events === "number" ? first.turn_events : all.length;
		return { lines: count <= 0 ? [] : all.slice(-count), partial: typeof first?.partial === "string" ? first.partial : "" };
	}

	/** "typing" in the chat, unless it was shown less than TYPING_MS ago. Never throws. */
	async function showTyping(state: State, now: number): Promise<State> {
		if (state.chat === undefined) return state;
		if (state.typed !== undefined && now - state.typed < TYPING_MS) return state;
		const { chatId, threadId } = state.chat;
		await deps
			.port()
			.sendChatAction(chatId, "typing", undefined, threadId)
			.catch(() => undefined);
		return { ...state, typed: now };
	}

	/**
	 * A direct turn that runs: "typing" in the chat, so the topic looks busy even before the progress message is there.
	 * The steps and the turn time come from the progress message, which every client shows.
	 */
	async function showDirect(state: State, runtime: Runtime): Promise<State> {
		if (state.chat === undefined) return state;
		return showTyping(state, runtime.now());
	}

	/**
	 * A turn refused because its Claude account is used up: the phone starts the same turn on the other account, which
	 * resumes the session. With no Claude account with room, the next free model in the phone's order takes the turn,
	 * with the topic's seed (`fallback` makes that message). The new worker, or the reason it could not start.
	 *
	 * A stand-in that could not run the turn at all — agy's own quota, a rate limit, no capacity — hands it to the next
	 * model in the order once, with the model that just died left out (`avoid_models`), so a topic whose first model is
	 * spent still gets an answer instead of the failure log.
	 */
	async function otherAccount(
		entry: Watched,
		status: WorkerView | undefined,
		answer: string,
		fallback: (task: string) => Promise<string>,
	): Promise<{ id: string; model: string; note: string; retried?: boolean } | { failed: string } | undefined> {
		const provider = (status?.model ?? entry.model ?? "").split("/", 1)[0] ?? "";
		const session = typeof status?.session === "string" ? status.session : undefined;
		if (client === undefined) return undefined;
		// A turn the worker started itself has no message to send again.
		const task = entry.task === BACKGROUND_TASK ? CONTINUE_TASK : entry.task;
		if (!CLAUDE_ACCOUNTS.has(provider)) return await nextModel();
		if (!usedUp(answer)) return undefined;
		const why = answer.split("\n")[0]?.trim().slice(0, 160) ?? "";
		try {
			const name = (entry.model ?? "claude/opus").split("/").slice(1).join("/") || "opus";
			const started = await client.json<{ id: string; model?: string }>("start_agent", {
				task,
				cwd: entry.cwd,
				model: `claude/${name}`,
				any_account: true,
				avoid: [provider],
				...(typeof status?.effort === "string" ? { effort: status.effort } : {}),
				...(session === undefined ? {} : { resume_session: session }),
			});
			const model = started.model ?? `claude/${name}`;
			return {
				id: started.id,
				model,
				note: `↪ Claude ${accountName(provider)} is used up (${why}). Going on with ${accountName(model.split("/", 1)[0] ?? "")} in the same conversation.`,
			};
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			if (!NO_ROOM.test(reason)) return { failed: reason };
		}
		try {
			const started = await client.json<{ id: string; model?: string }>("start_agent", {
				task: await fallback(task),
				cwd: entry.cwd,
				model: "auto",
				// A level the user chose for the topic follows the turn: a lower one would go quietly.
				...(typeof status?.effort === "string" ? { effort: status.effort } : {}),
			});
			const model = started.model ?? "auto";
			return {
				id: started.id,
				model,
				note:
					`↪ Claude ${accountName(provider)} is used up (${why}), and no Claude account has room. ${model} answers ` +
					"until one has; it read the topic's memory and last turns.",
			};
		} catch (error) {
			return { failed: error instanceof Error ? error.message : String(error) };
		}

		/**
		 * The turn a worker could not run at all goes to the next model in the phone's order, once. The model that
		 * failed is left out, so the order cannot hand back the same wall; `retried` on the watcher stops the chain.
		 */
		async function nextModel(): Promise<{ id: string; model: string; note: string; retried: true } | { failed: string } | undefined> {
			const phone = client;
			const failed = (status?.model ?? entry.model ?? "").trim();
			const why = modelTrouble(answer);
			// A finished turn is never a hop, however its answer talks about quotas: the phone must call the
			// worker failed/stalled/timeout — or its own result envelope must say ERROR, which is how the live
			// transports report a spent quota, the process stays alive and the worker reads as idle.
			if (phone === undefined || failed === "" || why === undefined || entry.retried === true) return undefined;
			if (trouble(status?.status) === undefined && !errorEnvelope(answer)) return undefined;
			try {
				if (entry.direct === true && isCodex(failed)) {
					// Codex's conversation goes on: Claude reads it as a transcript, a pi model resumes its session.
					const effort = typeof status?.effort === "string" && isDirectEffort(status.effort) ? status.effort : undefined;
					// The progress task is cut to 500 characters; `q` keeps the user's words whole.
					const words = entry.task === BACKGROUND_TASK ? task : (entry.q ?? task);
					const started = await codexStandIn(phone, {
						cwd: entry.cwd,
						task: words,
						why,
						...(session === undefined ? {} : { session }),
						...(effort === undefined ? {} : { effort }),
					});
					return {
						id: started.id,
						model: started.model,
						retried: true,
						note: `↪ Codex could not run the turn (${why}). ${started.model} goes on with the conversation until it can.`,
					};
				}
				const started = await phone.json<{ id: string; model?: string }>("start_agent", {
					task: await fallback(task),
					cwd: entry.cwd,
					model: "auto",
					avoid_models: [failed],
					// A level the user chose for the topic follows the turn: a lower one would go quietly.
					...(typeof status?.effort === "string" ? { effort: status.effort } : {}),
				});
				const model = started.model ?? "auto";
				return {
					id: started.id,
					model,
					retried: true,
					note:
						`↪ ${failed} could not run the turn (${why}). ${model} answers instead, ` +
						"on the topic's memory and last turns.",
				};
			} catch (error) {
				return { failed: error instanceof Error ? error.message : String(error) };
			}
		}
	}

	/**
	 * `/direct … rc`: after a turn that ended normally, the session moves to the Claude app, where the user can go on.
	 * The link is told once per session. The next message in the topic brings the session back. Never throws.
	 */
	async function toApp(
		state: State,
		runtime: Runtime,
		worker: string,
		status: WorkerView | undefined,
		context: Context,
	): Promise<{ session: string; url?: string } | undefined> {
		const direct = (await runtime.snapshot(ChatSettings, runtime.conversationId, context))?.direct;
		if (direct?.rc !== true || direct.worker !== worker || client === undefined || trouble(status?.status) !== undefined)
			return undefined;
		const names = (await runtime.snapshot(TopicNames, context))?.topics ?? {};
		const title = state.chat === undefined ? undefined : names[chatKey(state.chat.chatId, state.chat.threadId)]?.name;
		try {
			const opened = await client.json<{ session: string; url?: string | null }>("open_in_app", {
				worker_id: worker,
				name: `Telegram: ${title ?? "main"}`.slice(0, 60),
			});
			const url = opened.url ?? undefined;
			if (url !== undefined && url !== direct.appUrl && state.chat !== undefined) {
				const where = state.chat.threadId === undefined ? {} : { threadId: state.chat.threadId };
				await deps
					.port()
					.sendMessage(state.chat.chatId, `📱 Also in the Claude app: ${url}`, { silent: true, ...where })
					.catch(() => undefined);
			}
			return { session: opened.session, ...(url === undefined ? {} : { url }) };
		} catch (error) {
			deps.log.warn("direct_app_failed", { worker, error: error instanceof Error ? error.message.slice(0, 200) : String(error) });
			return undefined;
		}
	}

	/**
	 * A direct topic's answer: the turn's last text as the bot's own answers look, with folds and a footer. When the
	 * account was used up, the turn goes on with the other account instead. Never throws.
	 */
	async function postDirect(
		state: State,
		runtime: Runtime,
		worker: string,
		entry: Watched,
		status: WorkerView | undefined,
		view: ChatView,
		/** The chat's priced direct turns so far, in USD. */
		chatCost: number,
	): Promise<{
		moved?: { id: string; model: string; retried?: boolean };
		answer?: string;
		lines?: readonly string[];
		/** The answer's Telegram messages. */
		sent?: number[];
		/** The turn's price in USD, when the phone priced it. */
		cost?: number;
		/** A Claude turn whose price the phone reads later: the last message and its footer's head, for DirectPriceTask. */
		late?: { last: LastSent; head: string; spend: string; turns: number };
	}> {
		if (state.chat === undefined || state.chat.chatId === 0 || client === undefined) return {};
		// The answer is written to the worker's log before the turn ends, so the live text is the answer when the
		// phone cannot hand it over: a restart, or a tunnel that broke at the last moment. The note says which one.
		const read = await client
			.call("agent_result", { worker_id: worker, lines: 200, last_only: true }, undefined, { idempotent: true })
			.catch((error: unknown) => error as Error);
		const turn = await turnOf(worker);
		const missed = read instanceof Error ? read : undefined;
		const live = read instanceof Error ? undefined : read;
		const fromLog = live ?? (turn.partial.trim() === "" ? undefined : turn.partial);
		const log = fromLog ?? `(the answer could not be read: ${missed?.message ?? String(read)})`;
		const lost =
			missed !== undefined && fromLog !== undefined
				? `⚠️ The phone could not hand over the finished answer (${missed.message.slice(0, 120)}); the text below is from its live log.`
				: undefined;
		const where = state.chat.threadId === undefined ? {} : { threadId: state.chat.threadId };
		const chatId = state.chat.chatId;
		const phone = client;
		const fallback = async (task: string) => {
			// A seed or notebook block of Claude's turn gives way to the stand-in's own seed.
			const text = withoutSeed(task);
			if (deps.phoneProjects === undefined) return text;
			const source = {
				reader: runtime,
				memory: async () => ({
					doc: await runtime.snapshot(Memory, runtime.conversationId, BG),
					fallback: notesLines(await runtime.snapshot(Notes, runtime.conversationId, BG)),
				}),
				topic: Number(runtime.conversationId),
				phone,
				phoneProjects: deps.phoneProjects,
				log: deps.log,
				chat: chatId,
				context: BG,
			};
			return (await seeded(source, STAND_IN, text)) ?? text;
		};
		const moved = await otherAccount(entry, status, unframe(log), fallback);
		if (moved !== undefined && "id" in moved) {
			const port = deps.port();
			const id = await port.sendMessage(state.chat.chatId, moved.note, { silent: true, ...where }).catch(() => undefined);
			if (id !== undefined) keepNotice(port, state.chat.chatId, state.chat.threadId, id);
			return {
				moved: { id: moved.id, model: moved.model, ...(moved.retried === true ? { retried: true } : {}) },
			};
		}
		// Only over an answer, not a failed turn; it stays when /tidy clears the passing notices, as it is news.
		const failedTurn = moved !== undefined || trouble(status?.status) !== undefined || errorEnvelope(unframe(log));
		if (entry.back !== undefined && !failedTurn)
			await deps.port().sendMessage(chatId, entry.back, { silent: true, ...where }).catch(() => undefined);
		const rich = deps.rich === true;
		const renamed = takeRename(unframe(log));
		const { answer, files } = takeFiles(renamed.answer);
		const name = renamed.name;
		const model = status?.model ?? entry.model;
		const cost = typeof status?.turn_cost === "number" && status.turn_cost > 0 ? status.turn_cost : undefined;
		const turnView = {
			answer,
			lines: turn.lines,
			problem: notes(
				moved !== undefined && "failed" in moved
					? `⚠️ No other account could take over: ${moved.failed.slice(0, 200)}`
					: (trouble(status?.status) ?? switchNote(status, entry)),
				lost,
			),
			model,
			effort: status?.effort,
			ms: runtime.now() - entry.started,
			context: status?.usage?.used,
			spend: directSpend(cost, chatCost + (cost ?? 0)),
		};
		const { markdown } = directFinal(turnView, view, rich);
		const sent: number[] = [];
		const last: { sent?: LastSent } = {};
		try {
			await postAnswer(deps.port(), rich, state.chat, markdown, sent, last);
		} catch (error) {
			deps.log.warn("direct_answer_failed", { worker, ...telegramErrorSummary(error) });
		}
		await sendPhoneFiles(files, { client: phone, port: deps.port(), log: deps.log }, state.chat);
		if (name !== undefined) await renameDirectTopic(runtime, state.chat, name);
		// The phone reads a Claude turn's price after the answer (OpenRouter counts late): DirectPriceTask adds it then.
		const late = cost === undefined && status?.turn_cost_pending === true && last.sent !== undefined
			? { last: last.sent, head: footerHead(turnView), spend: turnView.spend, turns: turnsOf(status) }
			: undefined;
		return { answer, lines: turn.lines, sent, ...(cost === undefined ? {} : { cost }), ...(late === undefined ? {} : { late }) };
	}

	/**
	 * After a direct turn's answer, or its move to another worker: delete its progress message with /tidy status on,
	 * since the answer's footer holds the same facts. After an answer also the topic's passing notices, with /tidy
	 * notes on; a move keeps them, as its own notice was just sent. A message already gone is fine. Never throws.
	 */
	async function tidyUp(state: State, view: ChatView, answered: boolean): Promise<void> {
		const port = deps.port();
		if (state.chat === undefined || port.deleteMessage === undefined) return;
		const { chatId, threadId } = state.chat;
		const notices = answered ? takeNotices(port, chatId, threadId) : [];
		const gone = [
			...(view.tidy.status && state.message !== undefined ? [state.message] : []),
			...(view.tidy.notes ? notices : []),
		];
		for (const id of gone) {
			await port.deleteMessage(chatId, id).catch((error: unknown) => {
				if (classifyTelegramError(error).kind !== "message_gone")
					deps.log.warn("direct_tidy_failed", { chat: chatId, ...telegramErrorSummary(error) });
			});
		}
	}

	/**
	 * Rename the topic as a direct answer's `<tg-rename-topic>` tag asks, and remember the name as the user's own, so
	 * automatic naming leaves it. A rerun renames again, which Telegram answers with TOPIC_NOT_MODIFIED. Never throws.
	 */
	async function renameDirectTopic(runtime: Runtime, chat: NonNullable<State["chat"]>, wanted: string): Promise<void> {
		const name = normalizeTopicName(wanted);
		const port = deps.port();
		const { chatId, threadId } = chat;
		if (name === undefined || threadId === undefined || threadId <= 0 || port.renameTopic === undefined) {
			deps.log.warn("direct_rename_skipped", { chat: chatId, thread: threadId ?? 0 });
			return;
		}
		try {
			await port.renameTopic(chatId, threadId, name);
		} catch (error) {
			if (!topicNotModified(error)) {
				deps.log.warn("direct_rename_failed", { chat: chatId, thread: threadId, ...telegramErrorSummary(error) });
				return;
			}
		}
		await runtime.commit(async (tx) => {
			(await tx.doc(TopicNames)).topics[chatKey(chatId, threadId)] = { name, implicit: false, attempted: true };
		}, BG);
		deps.log.info("direct_rename", { chat: chatId, thread: threadId });
	}

	/**
	 * Ask the phone once and show what it says. The new state and the wait before the next poll, or undefined when the
	 * poll committed the next state itself (the watch ended, or it goes on for a background job).
	 */
	async function pollOnce(
		worker: string,
		state: State,
		runtime: Runtime,
		context: Context,
	): Promise<{ state: State; wait: number } | undefined> {
		if (client === undefined) {
			runtime.report(new Error(`worker ${worker} is no longer watched: the workers plugin is off`));
			await runtime.commit(async (tx) => {
				delete (await tx.doc(WorkerWatch, runtime.conversationId)).items[worker];
			}, context);
			return;
		}
				if (state.chat === undefined) {
			const found: { chat?: NonNullable<State["chat"]> } = {};
			await runtime.commit(async (tx) => {
				const info = await tx.doc(ChatInfo, runtime.conversationId);
				found.chat = { chatId: info.chatId, ...(info.threadId === undefined ? {} : { threadId: info.threadId }) };
				return undefined;
			}, context);
			if (found.chat !== undefined && found.chat.chatId !== 0) state = { ...state, chat: found.chat };
		}
		const status = await statusOf(worker).catch(() => undefined);
		// Read each poll, so a /verbose change shows from the next poll.
		const chatSettings = await runtime.snapshot(ChatSettings, runtime.conversationId, context);
		const view = viewOf(chatSettings);
		const verbose = view.verbose;
		const watched = (await runtime.snapshot(WorkerWatch, runtime.conversationId, context))?.items ?? {};
		const entry = Object.hasOwn(watched, worker) ? watched[worker] : undefined;
		// A worker's turn shows as the silent progress message, in every chat: a native draft cannot be read back,
		// and most clients and topics do not render it, so it would leave the chat looking dead between polls.
		if (state.seen !== undefined && entry?.direct === true && status === undefined) {
			// The phone did not answer: ask again later rather than end or post.
			return { state, wait: pollMs };
		}
		if (state.seen !== undefined && entry?.direct === true && status !== undefined && !isActive(status)) {
			const settings = await runtime.snapshot(ChatSettings, runtime.conversationId, context);
			const mine = settings?.direct?.worker === worker;
			const lost = mine ? (status.background_lost ?? 0) : 0;
			if (lost > 0) {
				// Before the turn count: a restarted phone counts the worker's own turns from zero again.
				if (state.chat !== undefined) {
					const { chatId, threadId } = state.chat;
					try {
						await deps.port().sendMessage(chatId, lostJobs(lost), threadId === undefined ? {} : { threadId });
					} catch (error) {
						deps.log.warn("direct_lost_jobs_failed", { chat: chatId, ...telegramErrorSummary(error) });
						if (LATER.has(classifyTelegramError(error).kind)) {
							return { state, wait: pollMs };
						}
					}
				}
				deps.log.info("direct_lost_jobs", { worker, jobs: lost });
				await runtime.commit(async (tx) => {
					delete (await tx.doc(WorkerWatch, runtime.conversationId)).items[worker];
					return { status: "terminal", outcome: { status: "completed", result: null } };
				}, context);
				return;
			}
			const left = mine && (status?.background ?? 0) > 0;
			if (turnsOf(status) === state.seen) {
				if (left) {
					// The worker still waits for its background jobs: keep "typing" up, so the chat shows it is busy.
					state = await showTyping(state, runtime.now());
					return { state, wait: Math.min(pollMs, TYPING_MS) };
				}
				// The jobs ended without a new turn, or the topic moved on: nothing more comes.
				await runtime.commit(async (tx) => {
					delete (await tx.doc(WorkerWatch, runtime.conversationId)).items[worker];
					return { status: "terminal", outcome: { status: "completed", result: null } };
				}, context);
				return;
			}
		}
		if (status !== undefined && isActive(status)) {
			// "typing" while any worker runs, direct or started by the bot, so the topic looks busy until the answer.
			state = entry?.direct === true ? await showDirect(state, runtime) : await showTyping(state, runtime.now());
			const before = state.message;
			state = await showProgress(state, worker, status, runtime.now(), false, verbose, entry?.direct === true);
			// A new message clears "typing" in Telegram: show it again at once.
			if (state.message !== before) state = await showTyping({ ...state, typed: undefined }, runtime.now());
			// The Telegram app hides "typing" about 6 s after the last one, and a poll itself takes some seconds: a
			// worker with a chat is polled every DIRECT_POLL_MS, so "typing" (sent at most every TYPING_MS) never lapses.
			const fast = state.chat === undefined && entry?.direct !== true ? pollMs : DIRECT_POLL_MS;
			const pace = Math.min(pollMs, fast);
			return { state, wait: pace };
		}
		if (status !== undefined) await showProgress(state, worker, status, runtime.now(), true, verbose);
		if (entry?.direct === true) {
			// A crash between the post and the commit posts the answer again on the rerun: twice, never lost.
			const chatCost = chatSettings?.directCost ?? 0;
			const { moved, answer, lines, sent, cost, late } = await postDirect(
				state,
				runtime,
				worker,
				entry,
				status,
				view,
				chatCost,
			);
			if (answer !== undefined || moved !== undefined) await tidyUp(state, view, answer !== undefined);
			const session = typeof status?.session === "string" ? status.session : undefined;
			const app = moved === undefined ? await toApp(state, runtime, worker, status, context) : undefined;
			// Background jobs that will wake the worker: keep watching for the answer they bring. Also when they
			// are lost already: the next poll says so.
			const jobs = (status?.background ?? 0) + (status?.background_lost ?? 0);
			const waits = moved === undefined && app === undefined && jobs > 0;
			// An entry from before `q` was kept has the cut task only.
			const q = entry.q ?? withoutCarry(entry.task);
			await runtime.commit(async (tx) => {
				const items = (await tx.doc(WorkerWatch, runtime.conversationId)).items;
				const kept = waits ? items[worker] : undefined;
				if (kept !== undefined) {
					kept.task = BACKGROUND_TASK;
					delete kept.q;
					delete kept.back; // told with this answer: a wake turn is no return
					kept.started = Date.now();
				}
				else delete items[worker];
				const settings = await tx.doc(ChatSettings, runtime.conversationId);
				// A priced turn was paid also when the topic has moved on since.
				if (cost !== undefined && cost > 0) settings.directCost = (settings.directCost ?? 0) + cost;
				if (late !== undefined && state.chat !== undefined)
					await tx.createTask(
						runtime.registry.task(DIRECT_PRICE_TASK) as unknown as DirectPriceTask,
						{
							id: `${worker}-${late.last.id}`,
							worker,
							chatId: state.chat.chatId,
							...late,
							due: priceDue(runtime.now()),
						},
						{ ownership: { kind: "conversation" }, background: true, conversationId: runtime.conversationId },
					);
				// Every answered turn is kept whole, also when the topic has moved on since: it was said.
				if (answer !== undefined && trouble(status?.status) === undefined) {
					const model = status?.model ?? entry.model;
					const account = model.split("/", 1)[0];
					const used = status?.usage?.used;
					const turnId = await recordTurn(tx, runtime.conversationId, {
						at: runtime.now(),
						started: entry.started,
						q,
						a: answer,
						model,
						...(account !== undefined && isClaude(model) ? { account } : {}),
						...(typeof status?.effort === "string" ? { effort: status.effort } : {}),
						...(session === undefined ? {} : { session }),
						worker,
						...(typeof used === "number" ? { context: used } : {}),
						...(lines === undefined || lines.length === 0 ? {} : { tools: toolLines(lines) }),
						source: "live",
					});
					// `/share` and the ✍️ reaction find the answer's text by any of its messages.
					if (sent !== undefined && sent.length > 0)
						rememberAnswer(await tx.doc(AnswerMessages, runtime.conversationId), sent, turnId);
					if (deps.memory !== undefined)
						await queueMemory(tx, deps.memory, runtime.conversationId, runtime.now(), { q, a: answer });
				}
				// Only while the topic still talks to this worker: /new or a new /direct choice has moved on.
				if (settings.direct?.worker === worker) {
					// The topic's own session (Claude's, or Codex's pi session) stays while a stand-in answers.
					const own = isOwn(settings.direct.model, status?.model ?? entry.model);
					if (session !== undefined && own) settings.direct.session = session;
					// The idle reset reads these when the phone no longer knows the worker.
					settings.direct.lastTurnAt = Date.now();
					const used = status?.usage?.used;
					if (typeof used === "number") {
						if (compacted(settings.direct.context, used)) settings.direct.notes = true;
						settings.direct.context = used;
					}
					else delete settings.direct.context;
					// The phone may have moved the worker to the other account.
					const account = status?.model?.split("/", 1)[0];
					if (account !== undefined && CLAUDE_ACCOUNTS.has(account) && isClaude(settings.direct.model))
						settings.direct.account = account;
					// The bot's model reads these turns after /direct off.
					if (answer !== undefined && trouble(status?.status) === undefined) {
						appendTurn(settings.direct, q, answer);
						if (!own && settings.direct.fallback !== undefined) settings.direct.fallback.turns++;
					}
					if (app !== undefined) {
						delete settings.direct.worker;
						settings.direct.session = app.session;
						settings.direct.account = "claude2";
						settings.direct.app = true;
						if (app.url !== undefined) settings.direct.appUrl = app.url;
					}
					if (moved !== undefined) {
						settings.direct.worker = moved.id;
						if (isOwn(settings.direct.model, moved.model)) {
							if (isClaude(moved.model)) settings.direct.account = moved.model.split("/", 1)[0] ?? "claude";
						} else {
							settings.direct.fallback = { model: moved.model, turns: settings.direct.fallback?.turns ?? 0 };
							// Claude's context compared with the stand-in's would look like a compaction (see direct.ts).
							delete settings.direct.context;
						}
						await watchIn(tx, runtime.registry, runtime.conversationId, {
							worker: moved.id,
							task: entry.task,
							cwd: entry.cwd,
							model: moved.model,
							direct: true,
							q,
							...(entry.retried === true || moved.retried === true ? { retried: true } : {}),
						});
					}
				}
				if (kept !== undefined) return undefined;
				return { status: "terminal", outcome: { status: "completed", result: null } };
			}, context);
			if (waits && Object.hasOwn((await runtime.snapshot(WorkerWatch, runtime.conversationId, context))?.items ?? {}, worker)) {
				const next: State = { phase: "poll", due: 0, seen: turnsOf(status), ...(state.chat === undefined ? {} : { chat: state.chat }) };
				await runtime.sleepUntil(runtime.now() + Math.min(pollMs, TYPING_MS), next, context);
			}
			return;
		}
		await runtime.commit(async (tx) => {
			await finish(tx, runtime, worker);
			return { status: "terminal", outcome: { status: "completed", result: null } };
		}, context);
	}

	return defineTask<Input, State, null>({
		name: WORKER_TASK,
		version: 1,
		initial: () => ({ phase: "poll", due: 0 }),
		phases: {
			// The watcher waits in memory between polls and stores its checkpoint when a restart needs the change, or after
			// STORE_MS. A restart goes on from the stored one: at worst it edits the progress message once too often. The
			// first poll after a cut-off stores too: that clears the count of cut-offs, which ends the task at a limit.
			poll: async (task, runtime, context: Context) => {
				const stored = task.state.checkpoint;
				const cutOff = (task.restarts ?? 0) > 0;
				const began = runtime.now();
				let state = stored;
				for (;;) {
					const next = await pollOnce(task.input.worker, state, runtime, context);
					if (next === undefined) return;
					if (cutOff || mustStore(stored, next.state) || runtime.now() + next.wait - began >= STORE_MS) {
						await runtime.sleepUntil(runtime.now() + next.wait, next.state, context);
						return;
					}
					state = next.state;
					await pause(runtime, next.wait);
				}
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
