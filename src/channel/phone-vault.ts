/**
 * The phone's secret vault for direct topics (`PHONE_VAULT=on`). A direct topic talks to Claude Code on the phone,
 * and Claude Code's hooks use the vault there, so the bot's own vault plugin cannot serve it: a value stored here would
 * be unknown to the phone. The phone's `vault_prepare` cleans each message before the bot stores or sends it, and
 * `vault_command` runs /secret. Nothing here logs the text, which can hold a value.
 */
import { posix } from "node:path";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { withTimeout } from "../plugins/load.ts";
import type { WorkerClient } from "../plugins/workers/rpc.ts";
import { phoneClient } from "../plugins/workers/task.ts";
import { DIRECT_HOME } from "./direct.ts";
import { ChatSettings } from "./docs.ts";
import type { ChannelCommand } from "./hooks.ts";
import type { MessageScope } from "./scope.ts";

/** The phone starts its vault daemon on the first call, which can take some seconds. */
const CALL_MS = 25_000;

/** The topic's folder on the phone: the vault reads project settings from it. */
async function phoneCwd(scope: MessageScope): Promise<string> {
	const settings = await scope.rt.harness.snapshot(ChatSettings, scope.conversation.id, BG);
	return settings?.project ?? posix.join(scope.rt.phoneProjects, DIRECT_HOME);
}

/** The text with values as references, or undefined when the phone could not check it. Throws when the call fails. */
export async function vaultPrepare(client: WorkerClient, text: string, cwd: string): Promise<string | undefined> {
	// Nothing to check, and the tool need not see an empty message.
	if (text.trim() === "") return text;
	const answer = await withTimeout(client.json<{ text?: unknown }>("vault_prepare", { text, cwd }), CALL_MS, "timeout");
	return typeof answer.text === "string" ? answer.text : undefined;
}

/** The text with values as references; undefined when the phone could not check it, so it must not go. */
export async function phoneClean(scope: MessageScope, text: string): Promise<string | undefined> {
	const client = phoneClient();
	if (client === undefined) return undefined;
	try {
		return await vaultPrepare(client, text, await phoneCwd(scope));
	} catch (error) {
		scope.rt.log.warn("phone_vault_failed", { call: "vault_prepare", error: error instanceof Error ? error.name : typeof error });
		return undefined;
	}
}

/** /secret for a direct topic, as a plugin-style command: the bot deletes the message as the phone asks. */
export function phoneSecretCommand(scope: MessageScope): ChannelCommand {
	return {
		command: "secret",
		description: "Secrets for Claude Code on the phone: list, add, rm, test, status",
		sensitive: true,
		run: async (call) => {
			const client = phoneClient();
			if (client === undefined) throw new Error("the workers plugin is off");
			const cwd = await phoneCwd(scope);
			const answer = await withTimeout(
				client.json<{ text?: unknown; delete_message?: unknown }>("vault_command", { args: call.args, cwd }),
				CALL_MS,
				"timeout",
			);
			return {
				text: typeof answer.text === "string" ? answer.text : "",
				deleteMessage: answer.delete_message === true,
			};
		},
	};
}
