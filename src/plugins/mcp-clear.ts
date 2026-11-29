import type { Message } from "@earendil-works/pi-ai";
import { GenerationTask, type HookRegistration, hook } from "@earendil-works/pi-durable";

/** Default number of recent user turns whose MCP results the model sees in full; `PI_MCP_KEEP_TURNS` changes it. */
export const DEFAULT_MCP_KEEP_TURNS = 2;
/** The clear boundary moves in steps of this many user turns, so the request prefix changes only once per step. */
export const CLEAR_STEP_TURNS = 4;
/** Results shorter than this stay whole: a placeholder would save little. */
export const CLEAR_MIN_CHARS = 1500;

/**
 * The messages with old, large tool results replaced by a short note. `keepFor` gives the number of recent user turns
 * whose results stay whole for a tool, or undefined to never clear that tool. The boundary depends only on the count
 * of user messages, in steps of `CLEAR_STEP_TURNS`: between steps every request has the same prefix, so the provider's
 * prompt cache still hits. Returns the same array when nothing is cleared.
 */
export function clearOldResults(messages: readonly Message[], keepFor: (tool: string) => number | undefined): readonly Message[] {
	const users = messages.filter((message) => message.role === "user").length;
	let turn = 0;
	let changed = false;
	const out = messages.map((message) => {
		if (message.role === "user") turn++;
		if (message.role !== "toolResult") return message;
		const keep = keepFor(message.toolName);
		if (keep === undefined) return message;
		const boundary = CLEAR_STEP_TURNS * Math.floor((users - keep) / CLEAR_STEP_TURNS);
		if (turn > boundary || message.content.some((part) => part.type !== "text")) return message;
		const chars = message.content.reduce((sum, part) => sum + (part.type === "text" ? part.text.length : 0), 0);
		if (chars < CLEAR_MIN_CHARS) return message;
		changed = true;
		const note = `[Old result of ${message.toolName} removed to save context (${chars} characters). The call shows what it asked for; call the tool again if you need the content.]`;
		return { ...message, content: [{ type: "text" as const, text: note }] };
	});
	return changed ? out : messages;
}

/** Generation hook that clears old MCP results in each request; the stored history keeps them whole. */
export function createClearHook(keepFor: (tool: string) => number | undefined): HookRegistration {
	return hook(GenerationTask, {
		beforeRequest: (request) => {
			const messages = clearOldResults(request.messages, keepFor);
			return messages === request.messages ? undefined : { messages };
		},
	});
}
