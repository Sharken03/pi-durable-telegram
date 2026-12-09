import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { recordKey } from "../intake.ts";
import { type MessageScope, reply } from "../scope.ts";
import type { Preset } from "../../agent/choices.ts";
import type { BotCommandSpec } from "../../telegram/port.ts";
import { commandsFor } from "./list.ts";
import { pluginMenu } from "./plugin.ts";

export function helpText(voice: boolean, presets: readonly Preset[] = [], plugins: readonly BotCommandSpec[] = []): string {
	return [
		"I am a personal coding agent running on your server. Write a task and I work on it in the working directory.",
		"",
		...commandsFor(presets, plugins).map((command) => `/${command.command} - ${command.description}`),
		"",
		"/m is short for /model and /t for /think. /model provider/model and /think <level> choose directly.",
		"/model default: new chats and topics start with this topic's model (also Claude Code); /model default off.",
		"Photos and documents are saved to inbox/ and I can look at them. I can send files back.",
		voice ? "Voice messages are transcribed." : "Voice messages are off (no DEEPGRAM_API_KEY).",
		"Messages sent while I work join the running turn at its next step; one sent while I write the answer comes next.",
		"An error has Retry and Stop buttons. A long answer folds its rest (/tidy); a long diff has a Full diff button.",
	].join("\n");
}

/** /start and /help: record the key, then reply once. */
export async function runHelp(scope: MessageScope): Promise<void> {
	if (!(await recordKey(scope.conversation, scope.key, BG, scope.updateId))) return;
	await reply(scope, helpText(scope.rt.stt !== undefined, scope.rt.catalog.presets, pluginMenu(scope.rt)));
}
