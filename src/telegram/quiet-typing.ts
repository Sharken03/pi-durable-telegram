import type { TelegramPort } from "./port.ts";

/**
 * The same port without "typing" (TELEGRAM_TYPING=off): the bot keeps its own progress message in the chat, and a long
 * turn keeps the indicator up for minutes, which reads as if the chat were stuck. Upload actions still go out, so a
 * file still shows that it is on its way.
 *
 * A Proxy, not `{ ...port }`: a port built from a class keeps its methods on the prototype, and a spread would drop
 * them all.
 */
export function withoutTyping(port: TelegramPort): TelegramPort {
	return new Proxy(port, {
		get(target, property, receiver) {
			if (property === "sendChatAction") {
				return (chatId: number, action: string, signal?: AbortSignal, threadId?: number) =>
					action === "typing"
						? Promise.resolve()
						: target.sendChatAction(chatId, action as never, signal, threadId);
			}
			const value = Reflect.get(target, property, receiver);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}
