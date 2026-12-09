import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { withTimeout } from "../../plugins/load.ts";
import { telegramErrorSummary } from "../../telegram/errors.ts";
import type { BotCommandSpec } from "../../telegram/port.ts";
import type { ChannelCommand, CommandReply } from "../hooks.ts";
import { recordKey } from "../intake.ts";
import { type ChannelRuntime, type MessageScope, reply } from "../scope.ts";
import { RESERVED } from "./list.ts";

/** A plugin command holds up the update handler while it runs, so it gets this long. */
const RUN_MS = 30_000;

/** The commands plugins registered through channel hooks, minus names the core, an alias or a preset uses. */
export function pluginCommands(rt: Pick<ChannelRuntime, "hooks" | "catalog">): ChannelCommand[] {
	const taken = new Set([...RESERVED, ...rt.catalog.presets.map((preset) => preset.name)]);
	return rt.hooks.commands(taken);
}

/** Plugin commands for the menu and /help. */
export function pluginMenu(rt: Pick<ChannelRuntime, "hooks" | "catalog">): BotCommandSpec[] {
	return pluginCommands(rt).map((command) => ({ command: command.command, description: command.description }));
}

/**
 * Run a plugin's command. The text never reaches the agent. When the reply asks for it, or a `sensitive` command fails,
 * the user's message is deleted first, and the reply then goes to the topic instead of quoting the deleted message.
 */
export async function runPluginCommand(scope: MessageScope, command: ChannelCommand, args: string): Promise<void> {
	if (!(await recordKey(scope.conversation, scope.key, BG, scope.updateId))) return;
	let answer: CommandReply;
	try {
		const call = {
			args: args.trim(),
			chatId: scope.chatId,
			...(scope.threadId === undefined ? {} : { threadId: scope.threadId }),
		};
		answer = await withTimeout(Promise.resolve(command.run(call)), RUN_MS, `did not finish in ${RUN_MS / 1000} s`);
	} catch (error) {
		// Only the error's type is logged: its message may quote the arguments, which may hold a secret.
		const kind = error instanceof Error ? error.name : typeof error;
		scope.rt.log.warn("plugin_command_failed", { command: command.command, error: kind });
		answer = { text: `/${command.command} failed. The log has the error type.`, deleteMessage: command.sensitive === true };
	}
	const text = typeof answer?.text === "string" && answer.text !== "" ? answer.text : "Done.";
	if (answer?.deleteMessage !== true) return reply(scope, text);
	if (await deleteCommand(scope)) return reply({ ...scope, messageId: undefined }, text);
	await reply(scope, `${text}\n\nI could not delete your message. Delete it yourself: it should not stay in the chat.`);
}

async function deleteCommand(scope: MessageScope): Promise<boolean> {
	if (scope.rt.port.deleteMessage === undefined) return false;
	try {
		await scope.rt.port.deleteMessage(scope.chatId, scope.messageId);
		return true;
	} catch (error) {
		scope.rt.log.warn("plugin_command_delete_failed", { chat: scope.chatId, ...telegramErrorSummary(error) });
		return false;
	}
}
