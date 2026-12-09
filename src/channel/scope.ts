import type { Models } from "@earendil-works/pi-ai";
import type { Catalog } from "../agent/choices.ts";
import type { Conversation, Harness, ModelRef } from "@earendil-works/pi-durable";
import type { Message } from "grammy/types";
import type { CompactReportTask } from "../delivery/compact-report.ts";
import type { DeliverTask } from "../delivery/task.ts";
import type { DirectTask } from "./direct.ts";
import type { MemoryTask } from "./memory.ts";
import type { Stt } from "../media/stt.ts";
import type { PluginReport } from "../plugins/load.ts";
import type { FatalHandler } from "../runtime/fatal.ts";
import type { Logger } from "../runtime/log.ts";
import { telegramErrorSummary } from "../telegram/errors.ts";
import type { TelegramPort } from "../telegram/port.ts";
import type { Telegraph } from "../telegram/telegraph.ts";
import type { SharePages } from "./share-pages.ts";
import type { ConversationDirectory } from "./conversations.ts";
import type { ChannelHookSet } from "./hooks.ts";

/** Everything the update handlers and commands use once the channel has started. */
export type ChannelRuntime = {
	readonly harness: Harness;
	readonly directory: ConversationDirectory;
	readonly port: TelegramPort;
	readonly log: Logger;
	readonly allowed: ReadonlySet<number>;
	readonly workdir: string;
	/** The phone's projects directory: a chat's `/project` is a path inside it. */
	readonly phoneProjects: string;
	/** A direct topic's messages and /secret go through the phone's secret vault. */
	readonly phoneVault: boolean;
	readonly stt: Stt | undefined;
	/** The owner's channel hooks (`ctx.channel()` in plugins). */
	readonly hooks: ChannelHookSet;
	readonly models: Models | undefined;
	readonly contextCap: number | undefined;
	readonly model: ModelRef;
	/** The model panel's models and presets. */
	readonly catalog: Catalog;
	/** The preset order of the command menu as last set; undefined until a menu was set. */
	readonly menu: { presets: readonly string[] | undefined };
	readonly downloadLimit: number;
	readonly deliver: DeliverTask;
	readonly compactReport: CompactReportTask;
	/** A direct topic's message goes to the phone through this task instead of a model run. */
	readonly direct: DirectTask;
	/** A direct topic's memory; `/notes rebuild` starts it again. */
	readonly memory: MemoryTask;
	readonly startedAt: number;
	readonly version: string;
	/** Keep a detached operation alive until shutdown drains it. */
	readonly track: (work: Promise<unknown>) => void;
	readonly onFatal: FatalHandler;
	readonly now: () => Date;
	readonly plugins: PluginReport;
	/** Publishes shared answers (`/share`, the ✍️ reaction); absent: one account made for the process. */
	readonly telegraph?: Telegraph;
	/** The bot's own HTML pages of shared answers (SHARE_PAGES_URL); absent: shared answers go to Telegraph. */
	readonly pages?: SharePages;
};

/** One incoming message being handled. */
export type MessageScope = {
	readonly rt: ChannelRuntime;
	readonly conversation: Conversation;
	readonly message: Message;
	readonly chatId: number;
	/** Private-chat topic; absent in the general chat and in records created before topics were supported. */
	readonly threadId?: number;
	readonly messageId: number;
	/** The Telegram update that carried the message. */
	readonly updateId: number;
	/** `tg:<chat>:<message>:<date>`. */
	readonly key: string;
};

/** What a command needs; `messageId` is absent for a draft's stop button. */
export type CommandScope = Pick<MessageScope, "rt" | "conversation" | "chatId" | "threadId" | "key"> & {
	readonly messageId?: number;
	readonly updateId?: number;
};

/**
 * A direct reply to the message (or a plain message), sent at most once and without a sound: replies are status, not
 * answers. Failures are logged, never thrown.
 */
export async function reply(scope: CommandScope, text: string): Promise<void> {
	try {
		await scope.rt.port.sendMessage(scope.chatId, text, {
			...(scope.messageId === undefined ? {} : { replyTo: scope.messageId }),
			...(scope.threadId === undefined ? {} : { threadId: scope.threadId }),
			silent: true,
		});
	} catch (error) {
		scope.rt.log.warn("reply_failed", { chat: scope.chatId, ...telegramErrorSummary(error) });
	}
}
