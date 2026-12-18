import { readFile, stat } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { basename, dirname, posix } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { defineTask, type TaskId, type TaskRuntime } from "@earendil-works/pi-durable";
import type { WorkerClient } from "../plugins/workers/rpc.ts";
import { PUT_LIMIT_BYTES } from "../plugins/workers/save-to-phone.ts";
import { CLAUDE_ACCOUNTS, isClaude, NO_ROOM, ownWords, phoneClient, WORKER_TASK, watchIn } from "../plugins/workers/task.ts";
import { errorSummary, type Logger } from "../runtime/log.ts";
import { telegramErrorSummary } from "../telegram/errors.ts";
import type { TelegramPort } from "../telegram/port.ts";
import { sendLag } from "../telegram/trace.ts";
import { talkSince, withBack, withCarry, withNotes } from "./direct-carry.ts";
import { codexStandIn, isCodex, outOfRoom } from "./direct-codex.ts";
import { type AlbumPart, ChatInfo, ChatSettings, DirectAlbums, type DirectMode, touchAlbum } from "./docs.ts";
import { recordIn } from "./intake.ts";
import { keepNotice } from "./notices.ts";
import { Memory, memoryLines } from "./memory.ts";
import { Notes, notesLines } from "./notes.ts";
import {
	PROJECT_RULES,
	SEED_FACT_CHARS,
	STAND_IN,
	type Seed,
	type SeedSource,
	seeded,
	seedFor,
	withSeed,
	writeSeed,
} from "./seed.ts";
import { type ChannelRuntime, type CommandScope, type MessageScope, reply } from "./scope.ts";

/** The folder of a direct topic without a project, inside the phone's projects directory. */
export const DIRECT_HOME = "chats/telegram-main";
export const DIRECT_TASK = "tg.direct";

/**
 * One message of a direct topic. `file`: an attachment saved in the bot's inbox, copied to the phone first. `album`:
 * Telegram's `media_group_id`; the album's first task sends all its parts as one message (DirectAlbums).
 */
export type DirectInput = {
	chatId: number;
	threadId?: number;
	messageId: number;
	text: string;
	file?: { path: string; kind: string };
	album?: string;
};

/** Telegram sends the photos of an album close together: the album is complete when none came for this long. */
export const ALBUM_QUIET_MS = 2_000;
/** The longest wait for an album's parts; later parts go to the phone on their own. */
const ALBUM_WAIT_MS = 15_000;
type State = { phase: "send" };
type Runtime = TaskRuntime<DirectInput, State, null, object>;

/** `delivery`: what the phone did with a message sent while a session exists (steer, redirect or next_turn). */
type Sent = { id?: string; cwd?: string; model?: string; delivery?: string };
/**
 * `fallback`: the next free model took over (its name), or the topic's own model is back (null); `why` the own model
 * could not answer, when the phone said. `rotated`: the session that a new one from the seed replaced, because its
 * account had no room.
 */
type Delivered = Sent & { id: string; fallback?: string | null; why?: string; rotated?: string };

/** A short, silent reply when a message went into a running turn, as Claude Code shows a message sent mid-turn. */
export const DELIVERY_NOTES: Record<string, string> = {
	steer: "↪ Added to the running turn.",
	redirect: "↪ The running turn was stopped; this message starts a new one.",
};

/**
 * Admit a direct topic's message: its key and its task in one commit, as a normal message is admitted, so a redelivered
 * update never sends it twice. No model run starts.
 */
export async function admitDirect(
	scope: MessageScope,
	input: { text: string; file?: DirectInput["file"]; album?: string },
): Promise<boolean> {
	const task: DirectInput = {
		chatId: scope.chatId,
		...(scope.threadId === undefined ? {} : { threadId: scope.threadId }),
		messageId: scope.messageId,
		text: input.text,
		...(input.file === undefined ? {} : { file: input.file }),
		...(input.album === undefined || input.file === undefined ? {} : { album: input.album }),
	};
	const admitted = await scope.conversation.commit(async (tx) => {
		if (!(await recordIn(tx, scope.conversation.id, scope.key, scope.updateId))) return false;
		if (task.album !== undefined && task.file !== undefined) {
			const album = touchAlbum(await tx.doc(DirectAlbums, scope.conversation.id), task.album, Date.now());
			album.parts.push({ messageId: task.messageId, text: task.text, file: task.file });
		}
		await tx.createTask(scope.rt.direct, task, {
			ownership: { kind: "conversation" },
			background: true,
			conversationId: scope.conversation.id,
		});
		return true;
	}, BG);
	if (admitted)
		scope.rt.log.info("direct_admitted", { chat: scope.chatId, message: scope.messageId, ...sendLag(scope.message) });
	return admitted;
}

/**
 * An album part arrived and is still being downloaded: the album's first task waits for it. Only for direct topics,
 * before the download, so a slow download does not split the album.
 */
export function albumComing(scope: MessageScope, group: string): Promise<void> {
	return scope.conversation.commit(async (tx) => {
		touchAlbum(await tx.doc(DirectAlbums, scope.conversation.id), group, Date.now());
	}, BG);
}

/**
 * The parts of `input`'s album to send now, once no part came for ALBUM_QUIET_MS: all parts not sent yet, the input's
 * own among them. Empty when an earlier task of the album sent this part already. Without the album's entry, the input
 * alone.
 */
async function albumParts(runtime: Runtime, input: DirectInput & { album: string }, context: Context): Promise<AlbumPart[]> {
	const own: AlbumPart[] = input.file === undefined ? [] : [{ messageId: input.messageId, text: input.text, file: input.file }];
	const started = Date.now();
	for (;;) {
		const album = (await runtime.snapshot(DirectAlbums, runtime.conversationId, context))?.albums[input.album];
		if (album === undefined) return own;
		if (album.sent.includes(input.messageId)) return [];
		const now = Date.now();
		if (now - album.at >= ALBUM_QUIET_MS || now - started >= ALBUM_WAIT_MS) {
			const parts = album.parts.filter((part) => !album.sent.includes(part.messageId));
			return parts.some((part) => part.messageId === input.messageId) ? parts : [...own, ...parts];
		}
		await sleep(250);
	}
}

/** Telegram shows "typing" for about 5 seconds; the send phase repeats it this often while the phone starts a turn. */
const TYPING_MS = 4_000;

/** The phone's words for a worker it no longer knows: then the topic starts a new session. */
const UNKNOWN_WORKER = /unknown worker/i;

/** After this pause the prompt cache has expired, so the next turn writes the session's whole context again. */
export const IDLE_RESET_MS = 60 * 60_000;
/** A new session pays off when the old one would write at least this much more than the seed into a cold cache. */
export const ROTATE_MARGIN = 10_000;
/** Above this the next message starts a new session from the seed, warm cache or not. */
export const ROTATE_MAX = 200_000;
/** What the phone says about a worker, as far as the rotation reads it. */
type WorkerView = { turn_active?: boolean; background?: number; last_used_s?: number | null; usage?: { used?: number | null } | null };

/**
 * Whether the topic's session may start over from the seed before this message: why, its context, and whether its
 * cache is cold (then the caller compares the context with the seed). Not with `/direct keep on`, in the Claude app,
 * or while a turn or a background job runs. The phone's view wins over the stored values, which are the fallback when
 * the phone no longer knows the worker.
 */
export function rotation(
	direct: DirectMode,
	view: WorkerView | undefined,
	now: number,
): { why: string; context: number; cold: boolean } | undefined {
	if (direct.keep === true || direct.session === undefined || direct.app === true) return undefined;
	if (view?.turn_active === true || (view?.background ?? 0) > 0) return undefined;
	const seen = view?.usage?.used;
	const context = typeof seen === "number" ? seen : direct.context;
	if (context === undefined) return undefined;
	const size = `${Math.round(context / 1000)}k tokens of context`;
	if (context > ROTATE_MAX) return { why: `had grown to ${size}`, context, cold: false };
	const usedS = view?.last_used_s;
	const idleMs = typeof usedS === "number" ? usedS * 1000 : direct.lastTurnAt === undefined ? undefined : now - direct.lastTurnAt;
	if (idleMs !== undefined && idleMs > IDLE_RESET_MS)
		return { why: `was idle for ${Math.round(idleMs / 60_000)} min with ${size}`, context, cold: true };
	if (direct.cold === true) return { why: `had ${size} at another effort level`, context, cold: true };
	return undefined;
}

/** A new session from the seed costs less than the old session's cold cache, or the old one is too large. */
export function seedPays(due: { context: number; cold: boolean }, seed: Pick<Seed, "tokens">): boolean {
	return !due.cold || due.context > seed.tokens + ROTATE_MARGIN;
}

/** The end of the notice when a new session starts from the seed. */
const FROM_SEED = "It starts from the topic's memory and last turns. /direct back goes on in the old one.";

/** The other Claude accounts, for a start that must go on with the session on its own account. */
function otherAccounts(account: string): string[] {
	return [...CLAUDE_ACCOUNTS].filter((each) => each !== account);
}

/**
 * Send one message to the topic's Claude Code session: `send_to_agent` while a session exists (the phone steers it into
 * a running turn, or starts the next turn), else `start_agent`. A watcher then posts the answer into the topic.
 */
export function createDirectTask(deps: { port: () => TelegramPort; log: Logger; phoneProjects: string }) {
	/**
	 * The last send of each topic: a topic sends one message at a time, so a message right after another (the second
	 * photo of an album) sees the worker the first one started, and steers it, instead of starting a second session.
	 */
	const sending = new Map<string, Promise<void>>();
	function oneAtATime(topic: string, run: () => Promise<void>): Promise<void> {
		const mine = (sending.get(topic) ?? Promise.resolve()).then(run);
		const tail = mine.catch(() => undefined);
		sending.set(topic, tail);
		void tail.then(() => {
			if (sending.get(topic) === tail) sending.delete(topic);
		});
		return mine;
	}

	/**
	 * Show at once that the message was taken, before the phone answers (a start takes some seconds): "typing", repeated
	 * until the returned function is called. The watcher shows it while the turn runs.
	 */
	function showTaken(input: DirectInput): () => void {
		const port = deps.port();
		const typing = () => {
			port.sendChatAction(input.chatId, "typing", undefined, input.threadId).catch(() => undefined);
		};
		typing();
		const timer = setInterval(typing, TYPING_MS);
		return () => clearInterval(timer);
	}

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

	/**
	 * The message to the topic's worker. With no Claude account with room, the next free model in the phone's order
	 * answers from the seed; each later message tries Claude first, and Claude goes on in its session with the turns it
	 * missed. A session whose worker is gone goes on on its own account; when that account has no room and the session
	 * is large, a new session starts from the seed (`rotated`). `seedWith` gives the user's message behind the seed, or
	 * undefined when the topic has none or `pays` says no.
	 */
	async function deliver(
		client: WorkerClient,
		direct: DirectMode,
		cwd: string,
		text: string,
		seedWith: (why: string, pays?: (seed: Seed) => boolean) => Promise<string | undefined>,
		ruleRides = false,
	): Promise<Delivered> {
		// The rules ride along on the phone's task only, never on the turn's own words.
		const phone = ruleRides ? `${text}\n\n${PROJECT_RULES}` : text;
		// A window that is gone already is fine: the session file is what the start below resumes.
		if (direct.app === true && direct.session !== undefined)
			await client.json("close_in_app", { session: direct.session }).catch(() => undefined);
		const send = async (): Promise<Delivered | undefined> => {
			if (direct.worker === undefined) return undefined;
			try {
				const sent = await client.json<Sent>("send_to_agent", { worker_id: direct.worker, text: phone });
				return { ...sent, id: direct.worker };
			} catch (error) {
				if (!(error instanceof Error && UNKNOWN_WORKER.test(error.message))) throw error;
				return undefined;
			}
		};
		const start = async (args: Record<string, unknown>): Promise<Delivered> => {
			await client.json("make_project_dir", { path: cwd });
			const started = await client.json<Sent & { id: string }>("start_agent", { cwd, ...args });
			// A new session's first turn: the phone may call it "steer" while it starts, but nothing ran before it.
			const { delivery: _first, ...fresh } = started;
			return fresh;
		};
		// The phone picks the first Claude account with room that is not in `avoid`, and goes on with the topic's session
		// unless `resume` is false.
		const claude = (task: string, avoid: string[] = [], resume = true) =>
			start({
				task,
				model: direct.model,
				any_account: true,
				...(avoid.length === 0 ? {} : { avoid }),
				...(direct.effort === undefined ? {} : { effort: direct.effort }),
				...(direct.session === undefined || !resume ? {} : { resume_session: direct.session }),
			});
		const next = async (avoid: string[] = []): Promise<Delivered> => {
			const seed = (await seedWith(STAND_IN)) ?? phone;
			const startAuto = (leaving: string[]) =>
				start({
					task: seed,
					model: "auto",
					...(leaving.length === 0 ? {} : { avoid_models: leaving }),
					// The topic's level goes to the stand-in too: the phone turns it into the model that has it.
					...(direct.effort === undefined ? {} : { effort: direct.effort }),
				});
			let started: Delivered;
			try {
				started = await startAuto(avoid);
			} catch (error) {
				// The phone refuses a model whose limit it has recorded (agy's own quota) before any worker
				// is made: take the order once more without it, so the topic still gets an answer.
				// The phone's error arrives wrapped ("Error calling tool 'start_agent': …"), so the
				// model id is taken from anywhere in the text, never from the start of it.
				const out = /(\S+\/\S+) is out of room/i.exec(error instanceof Error ? error.message : "")?.[1];
				if (out === undefined || avoid.includes(out)) throw error;
				deps.log.info("direct_out_of_room", { model: out });
				started = await startAuto([...avoid, out]);
			}
			// Claude in the order means an account got room meanwhile: a new Claude session, not a stand-in.
			return { ...started, fallback: isClaude(started.model) ? null : (started.model ?? "auto") };
		};
		const roomless = (error: unknown) => error instanceof Error && NO_ROOM.test(error.message);
		if (isCodex(direct.model)) return await codex();
		if (direct.fallback !== undefined) {
			try {
				const back = await claude(withBack(direct.fallback.model, direct.log, direct.fallback.turns, phone));
				if (direct.worker !== undefined)
					await client.json("stop_agent", { worker_id: direct.worker }).catch(() => undefined);
				return { ...back, fallback: null };
			} catch (error) {
				if (!roomless(error)) throw error;
			}
			return (await send()) ?? (await next());
		}
		const sent = await send();
		if (sent !== undefined) return sent;
		try {
			const { session, account, context } = direct;
			if (session !== undefined && account !== undefined && context !== undefined && CLAUDE_ACCOUNTS.has(account) &&
				direct.keep !== true && direct.app !== true) {
				// Another account would write the session's whole context again, uncached.
				try {
					return await claude(phone, otherAccounts(account));
				} catch (error) {
					if (!roomless(error)) throw error;
				}
				const fresh = await seedWith(
					`This topic's previous session (${session}) is on a Claude account that has no room now, and another ` +
						`account would read its ${Math.round(context / 1000)}k tokens of context again uncached, so the bot ` +
						"started this one.",
					(seed) => seedPays({ context, cold: true }, seed),
				);
				if (fresh !== undefined) return { ...(await claude(fresh, [], false)), rotated: session };
			}
			return await claude(phone);
		} catch (error) {
			if (!roomless(error)) throw error;
			return await next();
		}

		/**
		 * A Codex topic: Codex goes on in its pi session (`direct.session`). When the phone refuses it at once (no Codex
		 * login, or the plan's limit), a stand-in goes on with the conversation: Claude first, then the model after Codex.
		 * Each later message tries Codex first; it goes on in its session with the turns the stand-in answered, unless
		 * the stand-in was a pi model in the same session, which has them already.
		 */
		async function codex(): Promise<Delivered> {
			const level = direct.effort;
			const own = (task: string) =>
				start({
					task,
					model: direct.model,
					...(level === undefined ? {} : { effort: level }),
					...(direct.session === undefined ? {} : { resume_session: direct.session }),
				});
			const standIn = async (why: string, task = phone): Promise<Delivered> => {
				const started = await codexStandIn(client, {
					cwd,
					task,
					why,
					...(direct.session === undefined ? {} : { session: direct.session }),
					...(direct.effort === undefined ? {} : { effort: direct.effort }),
				});
				return { ...started, fallback: started.model, why };
			};
			if (direct.fallback !== undefined) {
				const stoodIn = direct.fallback.model;
				const shared = direct.session !== undefined && !isClaude(stoodIn) && !stoodIn.startsWith("agy/");
				try {
					const back = await own(shared ? phone : withBack(stoodIn, direct.log, direct.fallback.turns, phone));
					if (direct.worker !== undefined)
						await client.json("stop_agent", { worker_id: direct.worker }).catch(() => undefined);
					return { ...back, fallback: null };
				} catch (error) {
					if (outOfRoom(error) === undefined) throw error;
				}
				// The stand-in goes on in its own conversation. A lost one is started again with the turns it answered,
				// unless they are in Codex's pi session, which the new stand-in reads or resumes.
				const missed = shared ? phone : withBack(stoodIn, direct.log, direct.fallback.turns, phone);
				return (await send()) ?? (await standIn("still no room", missed));
			}
			try {
				const sent = await send();
				if (sent !== undefined) return sent;
				return await own(phone);
			} catch (error) {
				const why = outOfRoom(error);
				if (why === undefined) throw error;
				return await standIn(why);
			}
		}
	}

	/** Send a notice to the topic; a `passing` one goes when the next answer comes, with /tidy notes on. */
	async function tell(input: DirectInput, text: string, passing = false): Promise<void> {
		try {
			const port = deps.port();
			const id = await port.sendMessage(input.chatId, text, {
				replyTo: input.messageId,
				silent: true,
				...(input.threadId === undefined ? {} : { threadId: input.threadId }),
			});
			if (passing) keepNotice(port, input.chatId, input.threadId, id);
		} catch (error) {
			deps.log.warn("direct_notice_failed", { chat: input.chatId, ...telegramErrorSummary(error) });
		}
	}

	/**
	 * Start the topic over from the seed when `rotation` says so and the seed costs less: the old worker stops, the topic
	 * forgets its session and keeps it as `previous` for `/direct back`, and the user gets a notice. The claim is one
	 * commit that checks the session is still the same, so two messages after one pause start over once. The topic's new
	 * setting, the seed and the reason, or undefined when the session goes on.
	 */
	async function rotateIfDue(
		client: WorkerClient,
		direct: DirectMode,
		input: DirectInput,
		runtime: Runtime,
		context: Context,
		seedNow: () => Promise<Seed | undefined>,
	): Promise<{ direct: DirectMode; seed: Seed; why: string } | undefined> {
		const session = direct.session;
		if (session === undefined || direct.keep === true || direct.app === true) return undefined;
		let view: WorkerView | undefined;
		if (direct.worker !== undefined)
			view = await client.json<WorkerView>("agent_status", { worker_id: direct.worker }).catch(() => undefined);
		const due = rotation(direct, view, Date.now());
		if (due === undefined) return undefined;
		const seed = await seedNow();
		if (seed === undefined || !seedPays(due, seed)) return undefined;
		let next: DirectMode | undefined;
		await runtime.commit(async (tx) => {
			const doc = await tx.doc(ChatSettings, runtime.conversationId);
			if (doc.direct === undefined || doc.direct.session !== session) return undefined;
			doc.direct.previous = { session, ...(doc.direct.account === undefined ? {} : { account: doc.direct.account }) };
			delete doc.direct.worker;
			delete doc.direct.session;
			delete doc.direct.lastTurnAt;
			delete doc.direct.context;
			delete doc.direct.cold;
			// The doc is a tracked proxy that structuredClone refuses; the topic's setting is plain JSON.
			next = JSON.parse(JSON.stringify(doc.direct)) as DirectMode;
			return undefined;
		}, context);
		if (next === undefined) return undefined;
		if (direct.worker !== undefined) {
			const worker = direct.worker;
			await client.json("stop_agent", { worker_id: worker }).catch((error: unknown) => {
				deps.log.warn("direct_stop_failed", { worker, error: errorSummary(error) });
			});
		}
		// Only the log tells of it: the answer is the same, and /direct back goes on in the old session.
		deps.log.info("direct_rotated", { chat: input.chatId, session, why: due.why, context: due.context, seed: seed.tokens });
		return { direct: next, seed, why: `This topic's previous session (${session}) ${due.why}, so the bot started this one.` };
	}

	return defineTask<DirectInput, State, null>({
		name: DIRECT_TASK,
		version: 1,
		initial: () => ({ phase: "send" }),
		phases: {
			send: (task, runtime: Runtime, context: Context) =>
				oneAtATime(String(runtime.conversationId), async () => {
					const input = task.input;
					const album = input.album;
					const parts = album === undefined ? undefined : await albumParts(runtime, { ...input, album }, context);
					if (parts?.length === 0) {
						// An earlier photo's task sent this one with the album.
						return runtime.commit(async () => ({ status: "terminal", outcome: { status: "completed", result: null } }), context);
					}
					const settings = await runtime.snapshot(ChatSettings, runtime.conversationId, context);
					let direct = settings?.direct;
					const cwd = settings?.project ?? posix.join(deps.phoneProjects, DIRECT_HOME);
					const client = phoneClient();
					let done: Delivered | undefined;
					// A topic with no seed still gets the project rules on its first phone task.
					let ruleRides = false;
					let text = input.text;
					if (client === undefined) await tell(input, "Direct mode needs the workers plugin, and it is off. Use /plugins.");
					else if (direct === undefined) await tell(input, "Direct mode is off in this topic; send the message again.");
					else {
						const shown = showTaken(input);
						try {
							if (parts !== undefined) {
								// An album: all its files first, then the captions, as one message.
								const lines: string[] = [];
								for (const part of parts)
									lines.push(`[attachment] ${part.file.kind} saved on the phone at ${await upload(client, cwd, part.file)}`);
								text = [...lines, ...parts.map((part) => part.text.trim())].filter(Boolean).join("\n");
							} else if (input.file !== undefined) {
								const path = await upload(client, cwd, input.file);
								text = `[attachment] ${input.file.kind} saved on the phone at ${path}\n${text}`.trim();
							}
							// The first message after /direct again also tells what was said with the bot's model meanwhile.
							if (direct.carryFrom !== undefined)
								text = withCarry(await talkSince(runtime, direct.carryFrom, context), text);
							const message = text;
							const source: SeedSource = {
								reader: runtime,
								// The memory before its first update is the old notebook.
								memory: async () => ({
									doc: await runtime.snapshot(Memory, runtime.conversationId, context),
									fallback: notesLines(await runtime.snapshot(Notes, runtime.conversationId, context)),
								}),
								topic: Number(runtime.conversationId),
								phone: client,
								phoneProjects: deps.phoneProjects,
								log: deps.log,
								chat: input.chatId,
								context,
							};
							const fresh = await rotateIfDue(client, direct, input, runtime, context, () => seedFor(source, message));
							if (fresh !== undefined) {
								direct = fresh.direct;
								const path = await writeSeed(source, fresh.seed);
								text = withSeed(fresh.seed, fresh.why, path, source.topic, message);
							} else if (direct.worker === undefined && direct.session === undefined) {
								// The first message, a new model, or /new.
								const seededText = await seeded(source, "", message);
								text = seededText ?? message;
								ruleRides = seededText === undefined;
							} else if (direct.notes === true) {
								// The session just compacted: it reads the topic's memory once.
								const { doc, fallback } = await source.memory();
								const items = memoryLines(doc, { guide: true, facts: SEED_FACT_CHARS }) ?? fallback;
								if (items !== undefined) {
									text = withNotes(items, message, source.topic);
									deps.log.info("direct_notes_sent", { chat: input.chatId, chars: items.length });
								}
							}
							done = await deliver(client, direct, cwd, text, (why, pays) => seeded(source, why, message, pays), ruleRides);
							if (done.rotated !== undefined) {
								deps.log.info("direct_rotated", { chat: input.chatId, session: done.rotated, why: "account" });
								await tell(
									input,
									"🔄 New session: the old one's account has no room, and the other account would read " +
										`its whole context again. ${FROM_SEED}`,
									true,
								);
							}
							if (typeof done.fallback === "string") {
								deps.log.info("direct_fallback", { chat: input.chatId, model: done.fallback });
								await tell(
									input,
									isCodex(direct.model)
										? `↪ Codex cannot answer now (${done.why ?? "no room"}). ${done.fallback} goes on with the ` +
												"conversation until it can."
										: `↪ No Claude account has room. ${done.fallback} answers until one has; ` +
												"it read the topic's memory and last turns.",
									true,
								);
							} else if (done.fallback === null) {
								// Told with the answer, by the watcher: the started model can still fail at once on its limit.
								deps.log.info("direct_fallback_back", { chat: input.chatId, model: done.model });
							}
							const note = DELIVERY_NOTES[done.delivery ?? ""];
							if (note !== undefined) await tell(input, note, true);
						} catch (error) {
							const reason = error instanceof Error ? error.message : errorSummary(error);
							deps.log.warn("direct_send_failed", { chat: input.chatId, error: reason.slice(0, 300) });
							await tell(input, `The worker on the phone did not get the message: ${reason.slice(0, 300)}`);
						} finally {
							shown();
						}
					}
					await runtime.commit(async (tx) => {
						// The album's parts count as sent also when the send failed: the topic was told, as for one message.
						if (album !== undefined && parts !== undefined) {
							const entry = (await tx.doc(DirectAlbums, runtime.conversationId)).albums[album];
							if (entry !== undefined) entry.sent.push(...parts.map((part) => part.messageId));
						}
						if (done !== undefined && direct !== undefined) {
							const doc = await tx.doc(ChatSettings, runtime.conversationId);
							// Kept only while the topic still has the same model and effort: /direct with a new choice starts over.
							if (doc.direct?.model === direct.model && doc.direct.effort === direct.effort) {
								// A new session replaced the old one: /direct back goes on in it.
								if (done.rotated !== undefined && doc.direct.session === done.rotated) {
									const account = doc.direct.account;
									doc.direct.previous = { session: done.rotated, ...(account === undefined ? {} : { account }) };
									delete doc.direct.session;
									delete doc.direct.lastTurnAt;
									delete doc.direct.context;
								}
								doc.direct.worker = done.id;
								delete doc.direct.app;
								delete doc.direct.carryFrom;
								delete doc.direct.notes;
								delete doc.direct.cold;
								const account = done.model?.split("/", 1)[0];
								// A Claude stand-in of a Codex topic is not the topic's account.
								if (account !== undefined && isClaude(done.model) && isClaude(direct.model)) doc.direct.account = account;
								// The stored context is the other model's: compared with this one's, it would look like a compaction
								// and send the notebook again, which the stand-in's seed (or Claude's own session) already holds.
								if (done.fallback !== undefined) delete doc.direct.context;
								// A new stand-in after the old one was lost keeps the count of turns Claude missed.
								if (typeof done.fallback === "string")
									doc.direct.fallback = { model: done.fallback, turns: doc.direct.fallback?.turns ?? 0 };
								else if (done.fallback === null) delete doc.direct.fallback;
							}
							await watchIn(tx, runtime.registry, runtime.conversationId, {
								worker: done.id,
								task: text,
								cwd: done.cwd ?? cwd,
								model: done.model ?? direct.model,
								direct: true,
								q: ownWords(text),
								...(done.fallback === null
									? {
											back: isCodex(direct.model)
												? "↪ Codex has room again: back in the Codex conversation."
												: "↪ Claude has room again: back in the Claude session.",
										}
									: {}),
							});
						}
						return { status: "terminal", outcome: { status: "completed", result: null } };
					}, context);
				}),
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
		await reply(scope, done.stop_reason === "no_turn" ? "Nothing is running." : "Stopped. The session is kept.");
	} catch (error) {
		const reason = error instanceof Error ? error.message : errorSummary(error);
		await reply(scope, `Could not stop the worker: ${reason.slice(0, 300)}`);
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
			// `/direct back` goes on with the session /new left.
			if (doc.direct.session !== undefined)
				doc.direct.previous = { session: doc.direct.session, ...(doc.direct.account === undefined ? {} : { account: doc.direct.account }) };
			delete doc.direct.lastTurnAt;
			delete doc.direct.context;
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
	await reply(scope, "New session: the next message starts it. The old session is kept on the phone.");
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

/**
 * /direct back: the topic goes on with the session the idle reset or /new left; the session it has now becomes the one
 * to go back to. The next message resumes it, and its first turn reads the whole context again. The reply text.
 */
export async function backDirect(scope: CommandScope): Promise<string> {
	const direct = (await scope.rt.harness.snapshot(ChatSettings, scope.conversation.id, BG))?.direct;
	if (direct === undefined) return "Direct mode is off in this topic.";
	if (direct.previous === undefined) return "There is no earlier session to go back to.";
	const client = phoneClient();
	if (direct.worker !== undefined && client !== undefined) {
		const worker = direct.worker;
		await client.json("stop_agent", { worker_id: worker }).catch((error: unknown) => {
			scope.rt.log.warn("direct_stop_failed", { worker, error: errorSummary(error) });
		});
	}
	let back: string | undefined;
	await scope.conversation.commit(async (tx) => {
		const doc = await tx.doc(ChatSettings, scope.conversation.id);
		const now = doc.direct;
		if (now?.previous === undefined) return;
		const { previous } = now;
		if (now.session !== undefined)
			now.previous = { session: now.session, ...(now.account === undefined ? {} : { account: now.account }) };
		else delete now.previous;
		now.session = previous.session;
		if (previous.account === undefined) delete now.account;
		else now.account = previous.account;
		delete now.worker;
		delete now.lastTurnAt;
		delete now.context;
		back = previous.session;
	}, BG);
	scope.rt.log.info("direct_back", { chat: scope.chatId, session: back });
	return back === undefined
		? "There is no earlier session to go back to."
		: `The next message goes on in the earlier session (${back.slice(0, 8)}). Its first turn reads its whole context again.`;
}
