import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { recordKey } from "../intake.ts";
import { type MessageScope, reply } from "../scope.ts";

/**
 * /compact [instructions]: record the key first (a redelivered update must not start a second, paid compaction), then
 * start a manual compaction and a durable task that reports its outcome.
 */
export async function runCompact(scope: MessageScope, instructions: string): Promise<void> {
	const { conversation, rt } = scope;
	if (!(await recordKey(conversation, scope.key, BG, scope.updateId))) return;
	// The instructions reach the model like a message, so plugins check them like one.
	const checked = instructions === "" ? "" : rt.hooks.prepareInput(instructions);
	if (checked === undefined) {
		rt.log.warn("message_refused", { chat: scope.chatId, message: scope.messageId, reason: "prepareInput", command: "compact" });
		await reply(scope, "A plugin could not check these instructions, so the agent did not get them.");
		return;
	}
	const compactionTaskId = await conversation.compact(checked === "" ? undefined : checked, BG);
	await conversation.commit(async (tx) => {
		const input = {
			chatId: scope.chatId,
			replyTo: scope.messageId,
			compactionTaskId,
			...(scope.threadId === undefined ? {} : { threadId: scope.threadId }),
		};
		await tx.createTask(rt.compactReport, input, { ownership: { kind: "conversation" }, background: true });
	}, BG);
	await reply(scope, "Compacting…");
}
