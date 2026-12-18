import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import {
	ChatMap,
	ChatSettings,
	DEFAULT_VOICE,
	DIRECT_MODELS,
	type DirectEffort,
	type DirectMode,
	isDirectEffort,
	type PausedDirect,
	type StoredSettings,
	TIDY_KEYS,
	TidyDefault,
	type Tidy,
	VERBOSE_LEVELS,
	VOICE_LANGUAGES,
	type Verbose,
	type VoiceLanguage,
	viewOf,
} from "../docs.ts";
import { backDirect, pauseDirect } from "../direct.ts";
import { isCodex } from "../direct-codex.ts";
import { recordKey } from "../intake.ts";
import { type ChannelRuntime, type CommandScope, type MessageScope, reply } from "../scope.ts";
import type { InlineButton } from "../../telegram/port.ts";
import { telegramErrorSummary } from "../../telegram/errors.ts";

const VERBOSE_HELP =
	"off: the answer only; on: tool calls in the draft, steps and changes folds, and a progress message per agent on " +
	"the phone with its newest thoughts and tool call; full: also arguments and results, and the agent's tool calls in its progress " +
	"message and answer";

/**
 * /verbose [off|on|full] [all]: set how much of a run this chat shows, or show the current level. With `all`: every
 * topic of this Telegram chat and the chat itself, whose level new topics take.
 */
export async function runVerbose(scope: MessageScope, args: string): Promise<void> {
	if (!(await recordKey(scope.conversation, scope.key, BG, scope.updateId))) return;
	const words = args.trim().toLowerCase().split(/\s+/).filter(Boolean);
	const all = words.length === 2 && words[1] === "all";
	const wanted = all ? (words[0] ?? "") : words.join(" ");
	if (wanted === "") {
		const current = viewOf(await stored(scope)).verbose;
		await reply(scope, `Verbose: ${current}. Use /verbose off|on|full [all] (${VERBOSE_HELP}; all: every topic).`);
		return;
	}
	if (!VERBOSE_LEVELS.includes(wanted as Verbose)) {
		await reply(scope, `Unknown level "${wanted.slice(0, 20)}". Use /verbose off|on|full [all].`);
		return;
	}
	if (all) {
		const count = await verboseEverywhere(scope, wanted as Verbose);
		await reply(scope, `Verbose: ${wanted} in ${count} topic(s) of this chat.`);
		return;
	}
	await save(scope, (doc) => {
		doc.verbose = wanted as Verbose;
	});
	await reply(scope, `Verbose: ${wanted}.`);
}

/** Set the level in every conversation of the scope's Telegram chat (its topics and the chat itself); how many. */
function verboseEverywhere(scope: MessageScope, level: Verbose): Promise<number> {
	return everywhere(scope, (doc) => {
		doc.verbose = level;
	});
}

/**
 * Change the settings of every conversation of the scope's Telegram chat: its topics and the chat itself, whose
 * settings new topics take. How many conversations changed.
 */
function everywhere(scope: MessageScope, change: (doc: StoredSettings) => void): Promise<number> {
	return inChat(scope.rt, scope.chatId, change);
}

/** `everywhere` for a Telegram chat by its id; with `chatId` undefined, every conversation of every chat. */
async function inChat(rt: ChannelRuntime, chatId: number | undefined, change: (doc: StoredSettings) => void): Promise<number> {
	const chats = (await rt.harness.snapshot(ChatMap, BG))?.chats ?? {};
	const own = String(chatId);
	let count = 0;
	for (const [key, id] of Object.entries(chats)) {
		if (chatId !== undefined && key !== own && !key.startsWith(`${own}:`)) continue;
		const conversation = await rt.harness.conversation(id as ConversationId, BG);
		if (conversation === undefined) continue;
		await conversation.commit(async (tx) => change(await tx.doc(ChatSettings, conversation.id)), BG);
		count += 1;
	}
	return count;
}

/** /reasoning [show|hide]: show the model's reasoning in a fold above each answer, or hide it (the default). */
export async function runReasoning(scope: MessageScope, args: string): Promise<void> {
	if (!(await recordKey(scope.conversation, scope.key, BG, scope.updateId))) return;
	const wanted = args.trim().toLowerCase();
	if (wanted === "") {
		const shown = viewOf(await stored(scope)).reasoning;
		await reply(scope, `Reasoning: ${shown ? "show" : "hide"}. Use /reasoning show|hide.`);
		return;
	}
	if (wanted !== "show" && wanted !== "hide") {
		await reply(scope, `Unknown value "${wanted.slice(0, 20)}". Use /reasoning show|hide.`);
		return;
	}
	await save(scope, (doc) => {
		doc.reasoning = wanted === "show";
	});
	await reply(scope, `Reasoning: ${wanted}.`);
}

const TIDY_HELP =
	"status: delete Claude Code's progress message when its answer is there; fold: show a long answer's start and " +
	"fold the rest; notes: delete passing notices (account moves, steer) when the next answer comes";

/** `status on · fold on · notes off`. */
function tidyLine(tidy: Tidy): string {
	return TIDY_KEYS.map((key) => `${key} ${tidy[key] ? "on" : "off"}`).join(" · ");
}

/** Callback data of the /tidy ui buttons: the prefix, then the key to turn on or off. */
export const TIDY_DATA = "ork:tidy:";

const TIDY_LABELS: Record<keyof Tidy, string> = {
	status: "Status: delete the progress message",
	fold: "Fold: fold a long answer",
	notes: "Notes: delete passing notices",
};

/** The /tidy ui message: one button per key, which shows the key's state and turns it on or off. */
function tidyPanel(tidy: Tidy): { text: string; buttons: InlineButton[][] } {
	return {
		text: `Tidy for every chat and topic, and new ones: ${tidyLine(tidy)}. Tap a setting to turn it on or off.`,
		buttons: TIDY_KEYS.map((key) => [{ text: `${tidy[key] ? "✅" : "⬜"} ${TIDY_LABELS[key]}`, data: `${TIDY_DATA}${key}` }]),
	};
}

/**
 * Set /tidy `keys` to `on` in every conversation of every chat and in the bot's settings for new chats; how many
 * conversations changed.
 */
async function tidyEverywhere(rt: ChannelRuntime, keys: readonly (keyof Tidy)[], on: boolean): Promise<number> {
	const count = await inChat(rt, undefined, (doc) => {
		const tidy = { ...doc.tidy };
		for (const each of keys) tidy[each] = on;
		doc.tidy = tidy;
	});
	await rt.harness.commit(async (tx) => {
		const doc = await tx.doc(TidyDefault);
		const tidy = { ...doc.tidy };
		for (const each of keys) tidy[each] = on;
		doc.tidy = tidy;
	}, BG);
	return count;
}

/** A tap on a /tidy ui button: the key turns over in every chat, and the message shows the new settings. */
export async function handleTidyTap(
	rt: ChannelRuntime,
	conversation: { id: ConversationId },
	tap: { chatId: number; messageId: number; data: string },
): Promise<void> {
	const key = TIDY_KEYS.find((each) => `${TIDY_DATA}${each}` === tap.data);
	if (key === undefined) return;
	const value = !viewOf(await rt.harness.snapshot(ChatSettings, conversation.id, BG)).tidy[key];
	await tidyEverywhere(rt, [key], value);
	const panel = tidyPanel(viewOf(await rt.harness.snapshot(ChatSettings, conversation.id, BG)).tidy);
	await rt.port.editMessageText(tap.chatId, tap.messageId, panel.text, { buttons: panel.buttons }).catch((error: unknown) => {
		rt.log.warn("tidy_panel_failed", { chat: tap.chatId, ...telegramErrorSummary(error) });
	});
}

/**
 * /tidy [status|fold|notes|all on|off|ui]: what the chat keeps out of its topics, or show it; `ui` shows it with a
 * button per key. A change holds in every chat and topic and in new ones; `all` sets the three at once;
 * every key is on by default.
 */
export async function runTidy(scope: MessageScope, args: string): Promise<void> {
	if (!(await recordKey(scope.conversation, scope.key, BG, scope.updateId))) return;
	const words = args.trim().toLowerCase().split(/\s+/).filter(Boolean);
	if (words.length === 1 && words[0] === "ui") {
		const panel = tidyPanel(viewOf(await stored(scope)).tidy);
		await scope.rt.port
			.sendMessage(scope.chatId, panel.text, {
				buttons: panel.buttons,
				silent: true,
				...(scope.threadId === undefined ? {} : { threadId: scope.threadId }),
			})
			.catch((error: unknown) => scope.rt.log.warn("reply_failed", { chat: scope.chatId, ...telegramErrorSummary(error) }));
		return;
	}
	if (words.length === 0) {
		const current = viewOf(await stored(scope)).tidy;
		await reply(scope, `Tidy: ${tidyLine(current)}. Use /tidy status|fold|notes|all on|off, or /tidy ui for buttons (${TIDY_HELP}).`);
		return;
	}
	const [key = "", value = ""] = words;
	const keys = key === "all" ? TIDY_KEYS : TIDY_KEYS.filter((each) => each === key);
	// A key without on or off shows the settings, as /tidy alone does.
	if (words.length === 1 && keys.length > 0) {
		const current = viewOf(await stored(scope)).tidy;
		await reply(scope, `Tidy: ${tidyLine(current)}. Use /tidy ${key} on|off (${TIDY_HELP}).`);
		return;
	}
	if (words.length !== 2 || keys.length === 0 || (value !== "on" && value !== "off")) {
		await reply(scope, `Unknown choice "${args.trim().slice(0, 30)}". Use /tidy status|fold|notes|all on|off.`);
		return;
	}
	// Tidy holds for the whole bot: every chat and topic, and through TidyDefault every new one.
	const count = await tidyEverywhere(scope.rt, keys, value === "on");
	const next = viewOf(await stored(scope)).tidy;
	await reply(scope, `Tidy: ${tidyLine(next)} in ${count} chat(s) and topic(s), and in new ones.`);
}

const VOICE_HELP = "da: Danish; da-en: Danish or English, detected per message; en: English";

/** /voice [da|da-en|en]: set the language of this chat's voice messages, or show it. */
export async function runVoice(scope: MessageScope, args: string): Promise<void> {
	if (!(await recordKey(scope.conversation, scope.key, BG, scope.updateId))) return;
	const wanted = args.trim().toLowerCase();
	if (wanted === "") {
		const current = (await stored(scope))?.voice ?? DEFAULT_VOICE;
		await reply(scope, `Voice: ${current}. Use /voice da|da-en|en (${VOICE_HELP}).`);
		return;
	}
	if (!VOICE_LANGUAGES.includes(wanted as VoiceLanguage)) {
		await reply(scope, `Unknown language "${wanted.slice(0, 20)}". Use /voice da|da-en|en.`);
		return;
	}
	await save(scope, (doc) => {
		doc.voice = wanted as VoiceLanguage;
	});
	await reply(scope, `Voice: ${wanted}.`);
}

const DIRECT_HELP =
	"/direct opus|sonnet|codex [low|medium|high|xhigh|max] [rc], /direct off, /direct back or /direct keep on|off " +
	"(codex: GPT-6.3 Astra on the ChatGPT plan, Claude stands in when it cannot; rc: also in the Claude app; " +
	"back: the earlier session; keep on: never a new session from the topic's memory)";

/** `Direct: claude/opus, effort high, session w…`, or that the bot's model answers. */
export function directLine(direct: DirectMode | undefined): string {
	if (direct === undefined) return "Direct: off (the bot's model answers)";
	const parts: string[] = [direct.model, `effort ${direct.effort ?? "phone default"}`];
	if (direct.worker !== undefined) parts.push(`session ${direct.worker}`);
	if (direct.account !== undefined) parts.push(`account ${direct.account === "claude2" ? 2 : 1}`);
	if (direct.rc === true) parts.push("Remote Control: also in the Claude app between answers");
	if (direct.keep === true) parts.push("keep on: the session keeps its context");
	return `Direct: ${parts.join(", ")}`;
}

/**
 * /direct [opus|sonnet [low|medium|high|xhigh|max] | off]: this topic's messages go to a Claude Code session on the
 * phone, or back to the bot's model. A new model drops the session id, so the next message starts a new session; a new
 * effort keeps it.
 */
export async function runDirect(scope: MessageScope, args: string): Promise<void> {
	if (!(await recordKey(scope.conversation, scope.key, BG, scope.updateId))) return;
	const [name = "", ...options] = args.trim().toLowerCase().split(/\s+/).filter(Boolean);
	const levels = options.filter(isDirectEffort);
	const level = levels[0];
	const rc = options.includes("rc");
	const rest = options.filter((each) => each !== "rc" && !isDirectEffort(each));
	if (name === "") {
		await reply(scope, `${directLine((await stored(scope))?.direct)}. Use ${DIRECT_HELP}.`);
		return;
	}
	if (name === "off") {
		await reply(scope, await directOff(scope));
		return;
	}
	if (name === "back") {
		await reply(scope, await backDirect(scope));
		return;
	}
	if (name === "keep") {
		await reply(scope, await keepDirect(scope, options));
		return;
	}
	const model = Object.hasOwn(DIRECT_MODELS, name) ? DIRECT_MODELS[name as keyof typeof DIRECT_MODELS] : undefined;
	if (model === undefined || levels.length > 1 || rest.length > 0) {
		await reply(scope, `Unknown choice "${args.trim().slice(0, 30)}". Use ${DIRECT_HELP}.`);
		return;
	}
	const next = await chooseDirect(scope, model, level, rc);
	const who = isCodex(model) ? "Codex" : "Claude Code";
	await reply(scope, `${directLine(next)}. Messages in this topic go to ${who} on the phone.`);
}

/**
 * /direct keep on|off: whether the topic's session always keeps its context (on), or may start over from the topic's
 * memory and last turns when its cache is cold or its context is large (off, the default). The reply text.
 */
async function keepDirect(scope: MessageScope, options: string[]): Promise<string> {
	const [choice] = options;
	if (options.length !== 1 || (choice !== "on" && choice !== "off")) return "Use /direct keep on or /direct keep off.";
	let on = false;
	await save(scope, (doc) => {
		if (doc.direct === undefined) return;
		on = true;
		delete doc.direct.reset;
		if (choice === "on") doc.direct.keep = true;
		else delete doc.direct.keep;
	});
	if (!on) return "Direct mode is off in this topic.";
	return choice === "on"
		? "Keep: on. The session keeps its context, also after a long pause."
		: "Keep: off. After a pause of over 1 hour, a new effort or another account, and above 200k tokens, the next " +
				"message starts a new session from the topic's memory and last turns. /direct back goes on in " +
				"the old one.";
}

/** Direct mode off, as `/direct off`; the reply text. */
export async function directOff(scope: CommandScope): Promise<string> {
	return (await pauseDirect(scope))
		? "Direct: off. The bot's model answers in this topic again and reads Claude Code's last turns. /direct opus goes on with the same Claude Code session."
		: "Direct: off. The bot's model answers in this topic again.";
}

/**
 * Direct mode on with this model, effort and rc, as `/direct`: the same model keeps the session, a paused session goes
 * on, another model starts a new one. The stored mode.
 */
export async function chooseDirect(
	scope: CommandScope,
	model: DirectMode["model"],
	effort: DirectEffort | undefined,
	rc: boolean,
): Promise<DirectMode> {
	const wanted: DirectMode = { model, ...(effort === undefined ? {} : { effort }), ...(rc ? { rc } : {}) };
	let next = wanted;
	await save(scope, (doc) => {
		// The same model keeps the session; rc only changes where it is between answers.
		const kept = doc.direct?.model === wanted.model ? { ...doc.direct } : undefined;
		// A new effort goes on in the same session: the next message starts a worker at that level that resumes it. The
		// prompt cache does not carry over to another level, so a large session may start over from the seed instead.
		if (kept !== undefined && kept.effort !== wanted.effort) {
			delete kept.worker;
			if (kept.session !== undefined) kept.cold = true;
			if (wanted.effort === undefined) delete kept.effort;
			else kept.effort = wanted.effort;
		}
		next = kept ?? (doc.direct === undefined ? resumed(wanted, doc.pausedDirect) : wanted);
		// keep on belongs to the topic, not to the model: it stays when the model or effort changes.
		delete next.reset;
		if (doc.direct?.keep === true || doc.pausedDirect?.keep === true) next.keep = true;
		delete doc.pausedDirect;
		// The Claude app (rc) opens Claude Code sessions only.
		if (rc && !isCodex(next.model)) next.rc = true;
		else delete next.rc;
		doc.direct = next;
	});
	return next;
}

function stored(scope: CommandScope) {
	return scope.rt.harness.snapshot(ChatSettings, scope.conversation.id, BG);
}

/**
 * Direct mode again after `/direct off`: the paused session goes on, also with another model or effort, and its first
 * message carries what was said with the bot's model since.
 */
function resumed(wanted: DirectMode, paused: PausedDirect | undefined): DirectMode {
	if (paused?.session === undefined) return wanted;
	// A Claude session and a Codex (pi) session cannot go on in each other's program: the other starts from the seed.
	if (isCodex(paused.model) !== isCodex(wanted.model)) return wanted;
	return {
		...wanted,
		session: paused.session,
		...(paused.account === undefined ? {} : { account: paused.account }),
		...(paused.log === undefined ? {} : { log: paused.log }),
		...(paused.afterEntry === undefined ? {} : { carryFrom: paused.afterEntry }),
	};
}

async function save(scope: CommandScope, change: (doc: StoredSettings) => void) {
	await scope.conversation.commit(async (tx) => change(await tx.doc(ChatSettings, scope.conversation.id)), BG);
}
