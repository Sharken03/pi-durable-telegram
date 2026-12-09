import { defineTask, type TaskRuntime } from "@earendil-works/pi-durable";
import { ChatSettings } from "../../channel/docs.ts";
import type { Logger } from "../../runtime/log.ts";
import { classifyTelegramError, telegramErrorSummary } from "../../telegram/errors.ts";
import type { TelegramPort } from "../../telegram/port.ts";
import type { LastSent } from "./direct-answer.ts";
import { directSpend } from "./direct-view.ts";
import type { WorkerView } from "./progress.ts";
import { phoneClient, turnsOf } from "./task.ts";

/**
 * A Claude turn's price comes after its answer: OpenRouter counts a call 30-60 s late, so the phone reads the
 * providers' spend 90 s after the turn. This task asks the phone then, adds the price to the chat's spend and puts it
 * into the footer of the answer's last message.
 */
export const DIRECT_PRICE_TASK = "tg.direct-price";

/** When to ask the phone after the turn ended: its reading waits 90 s, and takes a few seconds. */
let priceDueMs = 95_000;
let priceRetryMs = 5_000;
const PRICE_TRIES = 6;

/** The wait before asking and between tries; tests shorten them. */
export function setPriceTiming(dueMs: number, retryMs: number): void {
	priceDueMs = dueMs;
	priceRetryMs = retryMs;
}

/** When a turn that ends now is asked for its price. */
export function priceDue(now: number): number {
	return now + priceDueMs;
}

type Input = {
	id: string;
	worker: string;
	chatId: number;
	/** The answer's last message as sent, its footer up to the spend (footerHead), and the spend it was sent with. */
	last: LastSent;
	head: string;
	spend?: string;
	/** The worker's turns when the answer was sent: the phone's price is for its last ended turn only. */
	turns: number;
	due: number;
};
type State = { phase: "wait"; due: number; tries: number } | { phase: "edit"; spend: string };
type Runtime = TaskRuntime<Input, State, null, object>;

/**
 * The sent text with the new spend right after the footer's head, in place of the spend it was sent with (`sent`);
 * undefined when the head is not in it. A task from before the footer always had a spend has no `sent`: the spend
 * goes in after the head.
 */
export function withSpend(text: string, head: string, spend: string, sent?: string): string | undefined {
	const at = text.lastIndexOf(head);
	if (head === "" || at < 0) return undefined;
	const end = at + head.length;
	const old = sent === undefined ? "" : ` · ${sent}`;
	const rest = old !== "" && text.startsWith(old, end) ? text.slice(end + old.length) : text.slice(end);
	return `${text.slice(0, end)} · ${spend}${rest}`;
}

export function createDirectPriceTask(deps: { port: () => TelegramPort; log: Logger }) {
	async function priceOf(worker: string, turns: number): Promise<{ cost?: number; pending: boolean }> {
		// The workers plugin sets the client after a restart: ask again, as when the price is pending.
		const client = phoneClient();
		if (client === undefined) return { pending: true };
		try {
			const view = await client.json<WorkerView>("agent_status", { worker_id: worker }, undefined, { idempotent: true });
			// A later turn began: its price carries this turn's spend on, and is its own answer's.
			if (turnsOf(view) !== turns) return { pending: false };
			const cost = typeof view.turn_cost === "number" && view.turn_cost > 0 ? view.turn_cost : undefined;
			return { ...(cost === undefined ? {} : { cost }), pending: view.turn_cost_pending === true };
		} catch {
			// The phone may restart: ask again, as when the price is pending.
			return { pending: true };
		}
	}

	const done = { status: "terminal", outcome: { status: "completed", result: null } } as const;

	return defineTask<Input, State, null>({
		name: DIRECT_PRICE_TASK,
		version: 1,
		initial: (input) => ({ phase: "wait", due: input.due, tries: 0 }),
		phases: {
			wait: async (task, runtime: Runtime, context) => {
				const state = task.state.checkpoint;
				if (state.phase !== "wait") return;
				if (runtime.now() < state.due) {
					await runtime.sleepUntil(state.due, state, context);
					return;
				}
				const { cost, pending } = await priceOf(task.input.worker, task.input.turns);
				if (cost === undefined) {
					if (pending && state.tries + 1 < PRICE_TRIES) {
						const next = { phase: "wait", due: runtime.now() + priceRetryMs, tries: state.tries + 1 } as const;
						await runtime.sleepUntil(next.due, next, context);
						return;
					}
					await runtime.commit(() => done, context);
					return;
				}
				await runtime.commit(async (tx) => {
					const settings = await tx.doc(ChatSettings, runtime.conversationId);
					const chat = (settings.directCost ?? 0) + cost;
					settings.directCost = chat;
					return { status: "running", checkpoint: { phase: "edit", spend: directSpend(cost, chat) } };
				}, context);
			},
			edit: async (task, runtime: Runtime, context) => {
				const state = task.state.checkpoint;
				if (state.phase !== "edit") return;
				const { chatId, last, head } = task.input;
				const text = withSpend(last.text, head, state.spend, task.input.spend);
				if (text === undefined) deps.log.warn("direct_price_no_footer", { chat: chatId });
				else {
					const options = last.rich === true ? { rich: true } : last.html === true ? { html: true } : {};
					await deps
						.port()
						.editMessageText(chatId, last.id, text, options)
						.catch((error: unknown) => {
							if (classifyTelegramError(error).kind !== "message_gone")
								deps.log.warn("direct_price_edit_failed", { chat: chatId, ...telegramErrorSummary(error) });
						});
				}
				await runtime.commit(() => done, context);
			},
		},
		abort: (_task, runtime, context) =>
			runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
	});
}

export type DirectPriceTask = ReturnType<typeof createDirectPriceTask>;
