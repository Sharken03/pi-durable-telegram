import { open } from "node:fs/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Message, Update } from "grammy/types";
import { probeImage } from "../agent/tools/image-probe.ts";
import { officeKind } from "../agent/tools/office-read.ts";
import { truncate } from "../format/escape.ts";
import { contextLine } from "../format/rich.ts";
import {
	type Attachment,
	attachmentNote,
	attachmentOf,
	inboxPath,
	missingAttachmentNote,
	otherNote,
} from "../media/attachments.ts";
import { heifBrand, isPdf, isZip } from "../media/sniff.ts";
import { type Stt, SttError, type SttLanguage, sttFailureText, type Transcript } from "../media/stt.ts";
import { openZip } from "../media/zip.ts";
import { isFatalHarnessError } from "../runtime/fatal.ts";
import { errorSummary } from "../runtime/log.ts";
import { DownloadError, downloadToFile, downloadToMemory } from "../telegram/download.ts";
import { draftAge, sendLag } from "../telegram/trace.ts";
import { checkAccess } from "./access.ts";
import { classifyMessage, isTopicServiceOnly } from "./classify.ts";
import { runCompact } from "./commands/compact.ts";
import { ALIASES } from "./commands/list.ts";
import { choiceNote, runModel, runPreset, runThink } from "./commands/model.ts";
import { runNew } from "./commands/new.ts";
import { runCost } from "./commands/cost.ts";
import { runLogin } from "./commands/login.ts";
import { runFiles, runGit } from "./commands/files.ts";
import { pluginCommands, runPluginCommand } from "./commands/plugin.ts";
import { phoneClean, phoneSecretCommand } from "./phone-vault.ts";
import { runPlugins } from "./commands/plugins.ts";
import { runProject } from "./commands/project.ts";
import { runNotes } from "./commands/notes.ts";
import { runReminders } from "./commands/reminders.ts";
import { runDirect, runReasoning, runTidy, runVerbose, runVoice } from "./commands/settings.ts";
import { runHelp } from "./commands/start-help.ts";
import { runStatus } from "./commands/status.ts";
import { runStop } from "./commands/stop.ts";
import { Buttons, ChatSettings, DEFAULT_VOICE, messageKey, type VoiceLanguage } from "./docs.ts";
import { handbackText } from "./direct-carry.ts";
import { admitDirect, albumComing, directDraftScope } from "./direct.ts";
import { draftScope } from "./draft-stop.ts";
import { admit, type DuplicateReason, knownAs } from "./intake.ts";
import { forwardMarker } from "./provenance.ts";
import { type ChannelRuntime, type MessageScope, reply } from "./scope.ts";
import { runShare, shareFromReaction } from "./share.ts";
import { isStrayData, parkInNewTopic, strayTap } from "./stray-topics.ts";
import { handleTap } from "./tap.ts";
import { withTimeStamp } from "./time-stamp.ts";
import { rememberTopicName } from "./topic-names.ts";

const MB = 1024 * 1024;

/**
 * Handle one update: access gate, then a button tap, or a duplicate check and a command, text, attachment or voice
 * path that ends by admitting a delivery task. A message in a new topic from the main view waits for the user to pick
 * its topic (stray-topics.ts). A draft's stop button runs /stop. Whatever an allowed user sends reaches the model: a file is saved and named, anything
 * else is described; the model decides what to do with it. Never awaits a model run; long commands run detached.
 * Never throws.
 */
export async function handleUpdate(rt: ChannelRuntime, update: Update): Promise<void> {
	try {
		await route(rt, update);
	} catch (error) {
		if (isFatalHarnessError(error)) rt.onFatal("storage failure while handling an update", error);
		else rt.log.error("update_failed", { update_id: update.update_id, error: errorSummary(error) });
	}
}

async function route(rt: ChannelRuntime, update: Update): Promise<void> {
	const access = checkAccess(update, rt.allowed);
	if (!access.allowed) {
		rt.log.info("update_ignored", access.fields);
		return;
	}
	if (update.callback_query !== undefined) {
		if (isStrayData(update.callback_query.data)) return strayTap(rt, update.callback_query, routeMessage);
		return handleTap(rt, update.callback_query);
	}
	if (update.stopped_message_generation !== undefined) {
		const draft = update.stopped_message_generation;
		return stopFromDraft(rt, access.chatId, draft.draft_id, update.update_id);
	}
	// A reaction may share an answer; it runs detached, as it waits on Telegraph.
	if (update.message_reaction !== undefined) {
		rt.track(shareFromReaction(rt, update.message_reaction));
		return;
	}
	const message = update.message as Message;
	if (isTopicServiceOnly(message)) return rememberTopicName(rt.harness, message, BG);
	if (await parkInNewTopic(rt, message, update.update_id)) return;
	await routeMessage(rt, message, update.update_id);
}

/** Handle one message in its chat or topic: its conversation, the duplicate check, then its kind's handler. */
async function routeMessage(rt: ChannelRuntime, message: Message, updateId: number): Promise<void> {
	const scope = await scopeFor(rt, message, updateId);
	const reason = await knownAs(rt.harness, scope.conversation, scope.key, updateId, BG);
	if (reason !== undefined) return logDuplicate(scope, reason);
	await dispatch(scope);
}

async function scopeFor(rt: ChannelRuntime, message: Message, updateId: number): Promise<MessageScope> {
	const chatId = message.chat.id;
	const threadId = message.message_thread_id;
	const conversation = await rt.directory.get(chatId, BG, threadId);
	return {
		rt,
		conversation,
		message,
		chatId,
		...(threadId === undefined ? {} : { threadId }),
		messageId: message.message_id,
		updateId,
		key: messageKey(chatId, message.message_id, message.date),
	};
}

/** A redelivery is routine; a known key under another update means a message was dropped that may be new. */
function logDuplicate(scope: MessageScope, reason: DuplicateReason | "admitted_concurrently"): void {
	const fields = { update_id: scope.updateId, chat: scope.chatId, message: scope.messageId, reason };
	if (reason === "other_update") scope.rt.log.warn("update_duplicate", fields);
	else scope.rt.log.info("update_duplicate", fields);
}

async function dispatch(scope: MessageScope): Promise<void> {
	const classified = classifyMessage(scope.message);
	switch (classified.kind) {
		case "command":
			// A forwarded "/new" is someone else's text, not the user's command.
			if (forwardMarker(scope.message) === undefined) return runCommand(scope, classified.name, classified.args);
			await admitContent(scope, scope.message.text ?? "");
			return;
		case "text":
			await admitContent(scope, classified.text);
			return;
		case "file":
			return handleAttachment(scope);
		case "voice":
			return handleVoice(scope);
		default:
			await admitContent(scope, otherNote(scope.message));
			return;
	}
}

async function runCommand(scope: MessageScope, typed: string, args: string): Promise<void> {
	const name = ALIASES[typed] ?? typed;
	switch (name) {
		case "start":
		case "help":
			return runHelp(scope);
		case "status":
			return runStatus(scope);
		case "cost":
			return runCost(scope);
		case "login":
			return runLogin(scope, args);
		case "plugins":
			return runPlugins(scope);
		case "files":
			return runFiles(scope, args);
		case "git":
			return runGit(scope);
		case "reminders":
			return runReminders(scope);
		case "notes":
			return runNotes(scope, args);
		case "new":
			return detach(scope, "new", () => runNew(scope));
		case "stop":
			return detach(scope, "stop", () => runStop(scope));
		case "share":
			return detach(scope, "share", () => runShare(scope));
		case "project":
			return runProject(scope, args);
		case "compact":
			return detach(scope, "compact", () => runCompact(scope, args));
		case "verbose":
			return runVerbose(scope, args);
		case "voice":
			return runVoice(scope, args);
		case "direct":
			return runDirect(scope, args);
		case "reasoning":
			return runReasoning(scope, args);
		case "tidy":
			return runTidy(scope, args);
		case "model":
			return runModel(scope, args);
		case "think":
			return runThink(scope, args);
		default: {
			const preset = scope.rt.catalog.presets.find((each) => each.name === name);
			if (preset !== undefined) return runPreset(scope, preset);
			// A direct topic's secrets live on the phone, where Claude Code's hooks use them.
			if (name === "secret" && scope.rt.phoneVault && (await isDirect(scope)))
				return runPluginCommand(scope, phoneSecretCommand(scope), args);
			const plugin = pluginCommands(scope.rt).find((each) => each.command === name);
			if (plugin !== undefined) return runPluginCommand(scope, plugin, args);
			// A plugin command that was skipped (bad menu text, say) may carry a secret, so the agent must not get it.
			if (scope.rt.hooks.claims(name)) {
				await reply(scope, `/${name} is not available: the plugin's command is not valid. The log has the reason.`);
				return;
			}
			// Unknown commands go to the model as text: skills and prompts often use their own slash words.
			await admitContent(scope, scope.message.text ?? `/${name}`);
			return;
		}
	}
}

/**
 * The stop button of a draft does what /stop does, and only for the run the draft belongs to: the update id keeps a
 * redelivered stop from running twice. A draft that cannot be identified (a stale id, or an update that arrives before
 * the draft's delivery task is recorded) is a stale tap: nothing runs, and the log says why.
 */
async function stopFromDraft(rt: ChannelRuntime, chatId: number, draftId: number, updateId: number): Promise<void> {
	const draft = await draftScope(rt, chatId, draftId, updateId);
	if (draft === undefined) {
		const direct = await directDraftScope(rt, chatId, draftId, updateId);
		if (direct !== undefined) return detach(direct, "stop", () => runStop(direct));
		rt.log.info("draft_stop_idle_ignored", { chat: chatId, updateId, draft: draftId, ...draftAge(draftId) });
		return;
	}
	rt.log.info("draft_stop", { chat: chatId, updateId, draft: draftId, ...draftAge(draftId) });
	detach(draft.scope, "stop", () => runStop(draft.scope, draft.submissionId));
}

/** Commands that wait on durable work run outside the update handler, so polling (and a later /stop) continues. */
function detach(scope: Pick<MessageScope, "rt">, name: string, work: () => Promise<void>): void {
	scope.rt.track(
		work().catch((error: unknown) => {
			if (isFatalHarnessError(error)) scope.rt.onFatal(`storage failure in /${name}`, error);
			else scope.rt.log.error("command_failed", { command: name, error: errorSummary(error) });
		}),
	);
}

/** The last direct turns for the bot's model, once after `/direct off`; undefined when there are none to hand back. */
async function handbackOf(scope: MessageScope): Promise<string | undefined> {
	const paused = (await scope.rt.harness.snapshot(ChatSettings, scope.conversation.id, BG))?.pausedDirect;
	if (paused === undefined || paused.handedBack === true || (paused.log?.length ?? 0) === 0) return undefined;
	return handbackText(paused.model, paused.log ?? []);
}

/** Admit the message for a model run, with its send time first; true when this call admitted it (false: a duplicate). */
async function admitContent(scope: MessageScope, text: string): Promise<boolean> {
	const marker = forwardMarker(scope.message);
	const body = (marker === undefined ? text : `${marker}\n${text}`) + (await replyContext(scope));
	if (await isDirect(scope)) {
		const text = await directText(scope, body);
		return text === undefined ? false : admitDirect(scope, { text });
	}
	const note = await choiceNote(scope.rt, scope.conversation);
	const handback = await handbackOf(scope);
	const stamped = withTimeStamp(handback === undefined ? body : `${handback}\n\n${body}`, new Date(scope.message.date * 1000), {
		note,
	});
	// Plugins clean the text before the conversation stores it; a failed check keeps the message out.
	const content = scope.rt.hooks.prepareInput(stamped);
	if (content === undefined) {
		scope.rt.log.warn("message_refused", { chat: scope.chatId, message: scope.messageId, reason: "prepareInput" });
		await reply(scope, "A plugin could not check this message, so the agent did not get it.");
		return false;
	}
	const input = {
		chatId: scope.chatId,
		messageId: scope.messageId,
		requestId: scope.key,
		content,
		...(scope.threadId === undefined ? {} : { threadId: scope.threadId }),
	};
	const result = await admit(scope.conversation, scope.rt.deliver, input, BG, scope.updateId);
	if (handback !== undefined && result === "admitted") {
		await scope.conversation.commit(async (tx) => {
			const paused = (await tx.doc(ChatSettings, scope.conversation.id)).pausedDirect;
			if (paused !== undefined) paused.handedBack = true;
		}, BG);
	}
	if (result === "admitted")
		scope.rt.log.info("message_admitted", { chat: scope.chatId, message: scope.messageId, ...sendLag(scope.message) });
	else logDuplicate(scope, "admitted_concurrently");
	return result === "admitted";
}

/**
 * A direct topic's text before the bot stores it: with `PHONE_VAULT=on` the phone's vault turns values into references.
 * Undefined: the phone could not check it, the user is told, and the text must not go.
 */
async function directText(scope: MessageScope, text: string): Promise<string | undefined> {
	if (!scope.rt.phoneVault) return text;
	const clean = await phoneClean(scope, text);
	if (clean === undefined) {
		scope.rt.log.warn("message_refused", { chat: scope.chatId, message: scope.messageId, reason: "phone_vault" });
		await reply(scope, "The phone's secret vault could not check this message, so Claude Code did not get it.");
	}
	return clean;
}

/** The topic talks straight to Claude Code on the phone (`/direct`). */
async function isDirect(scope: MessageScope): Promise<boolean> {
	return (await scope.rt.harness.snapshot(ChatSettings, scope.conversation.id, BG))?.direct !== undefined;
}

/** A reply carries the selected quote, or the original message using the same snapshot and limit as a tap. */
async function replyContext(scope: MessageScope): Promise<string> {
	const original = scope.message.reply_to_message;
	if (original === undefined) return "";
	const quote = scope.message.quote;
	if (quote !== undefined) return `\n\n(reply quoting: «${contextLine(quote.text, 1500)}»)`;
	const sent = original.from?.is_bot
		? (await scope.rt.harness.snapshot(Buttons, scope.conversation.id, BG))?.messages[String(original.message_id)]
		: undefined;
	const context = contextLine(sent ?? original.text ?? original.caption ?? "", 1500);
	if (context === "") return "";
	const name = contextLine(
		original.from === undefined ? "unknown" : `${original.from.first_name} ${original.from.last_name ?? ""}`,
		64,
	);
	const source = original.from?.is_bot ? "your message" : `message from ${name}`;
	return `\n\n(reply to ${source}: «${context}»)`;
}

/** Save the file and tell the model where it is; a file that cannot be fetched is still reported to the model. */
async function handleAttachment(scope: MessageScope, note?: string): Promise<void> {
	const attachment = attachmentOf(scope.message);
	if (attachment === undefined) {
		await admitContent(scope, otherNote(scope.message));
		return;
	}
	const caption = scope.message.caption;
	const limit = scope.rt.downloadLimit;
	if ((attachment.fileSize ?? 0) > limit) {
		const reason = `bots can download files up to ${Math.round(limit / MB)} MB`;
		await admitContent(scope, missingAttachmentNote({ attachment, reason, caption }));
		return;
	}
	const direct = await isDirect(scope);
	const album = scope.message.media_group_id;
	if (direct && album !== undefined) await albumComing(scope, album);
	const path = inboxPath(scope.rt.workdir, scope.rt.now(), scope.messageId, attachment.name);
	const failure = await saveAttachment(scope, attachment, path);
	if (failure !== undefined) {
		await admitContent(scope, missingAttachmentNote({ attachment, reason: failure, caption }));
		return;
	}
	const kind = attachment.kind;
	if (direct) {
		const marker = forwardMarker(scope.message);
		const raw = [marker, caption?.trim() ? `Caption: ${caption}` : undefined, note].filter(Boolean).join("\n");
		const text = await directText(scope, raw + (await replyContext(scope)));
		if (text === undefined) return;
		const file = { path, kind };
		await admitDirect(scope, { text, file, ...(album === undefined ? {} : { album }) });
		return;
	}
	const sniffed = attachment.kind === "photo" ? "image" : await sniffFile(path);
	await admitContent(
		scope,
		attachmentNote({
			kind,
			workdir: scope.rt.workdir,
			path,
			isImage: sniffed === "image",
			isDocument: sniffed === "document",
			caption,
			...(note === undefined ? {} : { note }),
		}),
	);
}

/** Download into the inbox; returns the reason when it fails. */
async function saveAttachment(scope: MessageScope, attachment: Attachment, path: string): Promise<string | undefined> {
	try {
		await downloadToFile(downloadSource(scope, attachment.fileId), path);
		return undefined;
	} catch (error) {
		scope.rt.log.warn("download_failed", { chat: scope.chatId, error: errorSummary(error), ...downloadDetail(error) });
		return error instanceof DownloadError ? error.message : "the download failed";
	}
}

/** A download of the file with the chat's limit; a second attempt after a network error goes to the log only. */
function downloadSource(scope: MessageScope, fileId: string) {
	const onRetry = (error: DownloadError) =>
		scope.rt.log.info("download_retry", { chat: scope.chatId, error: error.message, ...downloadDetail(error) });
	return { port: scope.rt.port, fileId, limit: scope.rt.downloadLimit, onRetry };
}

function downloadDetail(error: unknown): { detail?: string } {
	return error instanceof DownloadError && error.detail !== undefined ? { detail: error.detail } : {};
}

/**
 * What the read tool makes of a saved file: an image (PNG, JPEG, WebP, GIF; HEIC, HEIF and AVIF are converted), a
 * document (PDF, docx, xlsx, pptx), or undefined for anything else.
 */
async function sniffFile(path: string): Promise<"image" | "document" | undefined> {
	const head = await readHead(path);
	if (probeImage(head) !== undefined || heifBrand(head) !== undefined) return "image";
	if (isPdf(head)) return "document";
	if (!isZip(head)) return undefined;
	const zip = await openZip(path).catch(() => undefined);
	return zip !== undefined && officeKind(zip) !== undefined ? "document" : undefined;
}

async function readHead(path: string): Promise<Buffer> {
	const handle = await open(path, "r");
	try {
		const header = Buffer.alloc(4096);
		const { bytesRead } = await handle.read(header, 0, header.length, 0);
		return header.subarray(0, bytesRead);
	} finally {
		await handle.close();
	}
}

/**
 * Speech becomes text when speech-to-text is configured and works. Otherwise the audio is saved like any other file
 * and the model is told why there is no transcript.
 */
async function handleVoice(scope: MessageScope): Promise<void> {
	const voice = attachmentOf(scope.message);
	const stt = scope.rt.stt;
	if (voice === undefined || stt === undefined) {
		return handleAttachment(
			scope,
			"No transcript: speech-to-text is not configured (OPENAI_STT_API_KEY or DEEPGRAM_API_KEY).",
		);
	}
	if ((voice.fileSize ?? 0) > scope.rt.downloadLimit) return handleAttachment(scope);
	const result = await transcribe(scope, stt, voice.fileId, voice.mime ?? "audio/ogg");
	if (typeof result === "string") return handleAttachment(scope, `No transcript: ${result}`);
	const lang = result.language === undefined ? "" : `, lang=${result.language}`;
	// Echo only once admitted: a redelivered voice message (shutdown or crash before admit) is not echoed twice.
	if (await admitContent(scope, `[voice transcript${lang}] ${result.text}`)) {
		// The echo is a new chat message, so plugins check it like the admitted text; a failed check sends no echo.
		const heard =
			scope.rt.phoneVault && (await isDirect(scope))
				? await phoneClean(scope, result.text)
				: scope.rt.hooks.prepareInput(result.text);
		if (heard !== undefined) await reply(scope, `🎙 ${truncate(heard, 4000)}`);
	}
}

/** What the speech service is asked for, per `/voice`: Danish (the default), Danish or English, or English. */
export function sttLanguage(voice: VoiceLanguage | undefined): SttLanguage {
	const wanted = voice ?? DEFAULT_VOICE;
	return wanted === "da-en" ? { detect: ["da", "en"] } : { fixed: wanted };
}

/** Pause before the second download attempt of a voice message. */
export const VOICE_RETRY_MS = 3000;

/**
 * The transcript, or the reason there is none. A failed Bot API download (not one that is too big) is tried once more;
 * when both fail, or the speech service fails, the `voiceFallback` hooks get the same message.
 */
async function transcribe(scope: MessageScope, stt: Stt, fileId: string, mime: string) {
	let lastError: unknown;
	for (let attempt = 1; attempt <= 2; attempt++) {
		const result = await transcribeOnce(scope, stt, fileId, mime, attempt);
		if (result.ok) return result.value;
		lastError = result.error;
		if (!result.retry || attempt === 2) break;
		await new Promise((resolve) => setTimeout(resolve, VOICE_RETRY_MS));
	}
	const fallback = await voiceFallback(scope);
	if (fallback !== undefined) return fallback;
	return lastError instanceof SttError ? sttFailureText(lastError.kind) : "the audio could not be downloaded.";
}

type Attempted = { ok: true; value: Transcript | string } | { ok: false; error: unknown; retry: boolean };

async function transcribeOnce(
	scope: MessageScope,
	stt: Stt,
	fileId: string,
	mime: string,
	attempt: number,
): Promise<Attempted> {
	try {
		const bytes = await downloadToMemory(downloadSource(scope, fileId));
		const settings = await scope.rt.harness.snapshot(ChatSettings, scope.conversation.id, BG);
		const transcript = await stt.transcribe(bytes, mime, AbortSignal.timeout(90_000), sttLanguage(settings?.voice));
		return { ok: true, value: transcript.text === "" ? "no speech was recognized." : transcript };
	} catch (error) {
		scope.rt.log.warn("voice_failed", { chat: scope.chatId, attempt, error: errorSummary(error) });
		const retry = error instanceof DownloadError && !/too big/.test(error.message);
		return { ok: false, error, retry };
	}
}

async function voiceFallback(scope: MessageScope): Promise<Transcript | undefined> {
	const message = scope.message;
	if (message === undefined || scope.rt.hooks.size === 0) return undefined;
	const voice = { chatId: scope.chatId, messageId: message.message_id, date: message.date };
	const fallback = await scope.rt.hooks.voiceFallback(voice);
	if (fallback !== undefined)
		scope.rt.log.info("voice_fallback_ok", { chat: scope.chatId, message: message.message_id });
	return fallback;
}
