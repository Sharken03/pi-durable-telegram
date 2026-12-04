import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { recordKey } from "../intake.ts";
import { clearMemory, Memory, memoryText, rebuildMemory } from "../memory.ts";
import { clearNotes, Notes, notesText } from "../notes.ts";
import { type MessageScope, reply } from "../scope.ts";

const PART_CHARS = 4_000;

/**
 * `/notes`: this topic's memory, or its old notebook while the memory is empty. `/notes clear`: empty both; the topic's
 * Claude Code session does not change. `/notes rebuild`: the memory starts over from the notebook and all the turns.
 */
export async function runNotes(scope: MessageScope, args: string): Promise<void> {
	if (!(await recordKey(scope.conversation, scope.key, BG, scope.updateId))) return;
	const id = scope.conversation.id;
	if (args.trim().toLowerCase() === "clear") {
		await scope.conversation.commit(async (tx) => {
			await clearNotes(tx, id);
			await clearMemory(tx, id);
		}, BG);
		await reply(scope, "The notebook is empty now.");
		return;
	}
	if (args.trim().toLowerCase() === "rebuild") {
		await scope.conversation.commit((tx) => rebuildMemory(tx, scope.rt.memory, id, scope.rt.now().getTime()), BG);
		await reply(scope, "The memory starts over: it reads the notebook and all of this topic's turns again.");
		return;
	}
	if (args.trim() !== "") {
		await reply(
			scope,
			"Use /notes to show this topic's notebook, /notes clear to empty it, or /notes rebuild to build it again.",
		);
		return;
	}
	const memory = memoryText(await scope.rt.harness.snapshot(Memory, id, BG));
	const text = memory ?? notesText(await scope.rt.harness.snapshot(Notes, id, BG));
	for (const part of parts(text)) await reply(scope, part);
}

/** The text in messages of at most PART_CHARS, cut between lines (an item is far shorter than a part). */
export function parts(text: string): string[] {
	const out: string[] = [];
	let current = "";
	for (const line of text.split("\n")) {
		if (current !== "" && current.length + 1 + line.length > PART_CHARS) {
			out.push(current);
			current = "";
		}
		current = current === "" ? line : `${current}\n${line}`;
	}
	if (current !== "") out.push(current);
	return out;
}
