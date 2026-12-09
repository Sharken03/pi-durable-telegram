import type { Transcript } from "../media/stt.ts";

/**
 * Channel hooks: an owner's own rules for how answers reach Telegram, kept outside this package so an upgrade never
 * erases them. A plugin registers them with `ctx.channel(hooks)`; several plugins may register, each hook runs in
 * load order. Every hook is optional and synchronous except `voiceFallback` and a command's `run`. A hook that throws is
 * logged and treated as absent for that call: the answer is sent as it would be without hooks. `prepareInput` is the
 * exception: it fails closed, and the message does not reach the agent.
 */
export type ChannelHooks = {
	/** Rich mode: replaces the system prompt's default guidance on questions and buttons. The last one registered wins. */
	readonly choicesGuide?: string;
	/** Rich mode: rewrites an answer's Markdown before it is split into messages; a line `===PART===` starts a new message. */
	readonly prepareAnswer?: (text: string) => string;
	/**
	 * True keeps the final answer unsent. `inputs` are the texts of the turn's user entries since the previous final
	 * answer, newest first, including `input`, the delivery's own input. Asked once per answer, before anything is sent.
	 */
	readonly keepQuiet?: (turn: AnswerTurn) => boolean;
	/**
	 * Rules the answer breaks, as one request to rewrite it, or undefined when it is fine. Asked once per answer; when
	 * it returns text, the request goes to the agent as a follow-up and its new answer is sent instead, checked once more
	 * but never rewritten twice. `rewrite` is true for that second check. Return `{ request, rules }` to have the broken
	 * rules' names logged with the rewrite (`answer_check_rewrite`, `answer_check_second_failure`).
	 */
	readonly checkAnswer?: (turn: AnswerTurn & { readonly rewrite: boolean }) => AnswerCheck | string | undefined;
	/** Every Bot API download or speech service attempt failed: another way to transcribe the same voice message. */
	readonly voiceFallback?: (voice: VoiceMessage) => Promise<Transcript | undefined>;
	/** False: the live preview shows the agent's progress and tool hints, not the partial answer text. Any false wins. */
	readonly previewText?: boolean;
	/**
	 * Rewrites the text of a user message before the agent's conversation stores it (not in `/direct` topics), in load
	 * order. Unlike the other hooks it fails closed: a hook that throws or returns undefined keeps the message out of
	 * the conversation, and the user is told. Used to keep secrets out of the stored history.
	 */
	readonly prepareInput?: (text: string) => string | undefined;
	/**
	 * Slash commands of the plugin. The text after the command goes to `run` and never to the agent. A name the core,
	 * an alias, a preset or an earlier plugin uses is skipped with a warning. Names: a-z, 0-9 and _, at most 32.
	 */
	readonly commands?: readonly ChannelCommand[];
};

export type ChannelCommand = {
	readonly command: string;
	/** The menu text: 3 to 256 characters, as Telegram requires. */
	readonly description: string;
	readonly run: (call: CommandCall) => CommandReply | Promise<CommandReply>;
	/** The command's text may hold a secret: the message is deleted also when `run` fails. */
	readonly sensitive?: boolean;
};

export type CommandCall = {
	/** The text after the command name, trimmed. */
	readonly args: string;
	readonly chatId: number;
	readonly threadId?: number;
};

export type CommandReply = {
	readonly text: string;
	/** Delete the user's command message, for example because it holds a secret. */
	readonly deleteMessage?: boolean;
};

const COMMAND_NAME = /^[a-z0-9_]{1,32}$/;

export type AnswerTurn = {
	readonly text: string;
	readonly conversationId: number;
	readonly chatId: number;
	/** The delivery's request id: `tg:<chat>:<message>` for a message, `tg:<chat>:cq:<id>` for a tap. */
	readonly requestId: string;
	readonly input: string;
	readonly inputs: readonly string[];
};

export type AnswerCheck = { readonly request: string; readonly rules?: readonly string[] };

export type VoiceMessage = { readonly chatId: number; readonly messageId: number; readonly date: number };

type Warn = (event: string, fields: Record<string, unknown>) => void;

/** The registered hooks, read at call time so plugins loaded after the channel still take effect. */
export class ChannelHookSet {
	readonly #hooks: ChannelHooks[] = [];
	readonly #skipped = new Set<string>();
	#warn: Warn = () => {};

	register(hooks: ChannelHooks): void {
		this.#hooks.push(hooks);
	}

	setWarn(warn: Warn): void {
		this.#warn = warn;
	}

	get size(): number {
		return this.#hooks.length;
	}

	/** The text after every `prepareInput` hook, or undefined when one failed: the message must not be admitted. */
	prepareInput(text: string): string | undefined {
		let out = text;
		for (const hooks of this.#hooks) {
			if (hooks.prepareInput === undefined) continue;
			try {
				const next = hooks.prepareInput(out);
				if (typeof next !== "string") {
					this.#warn("hook_failed", { hook: "prepareInput", error: "returned no text" });
					return undefined;
				}
				out = next;
			} catch (error) {
				// Only the type: the message may quote the user's text, which may hold a secret.
				this.#warn("hook_failed", { hook: "prepareInput", error: error instanceof Error ? error.name : typeof error });
				return undefined;
			}
		}
		return out;
	}

	/**
	 * Plugin commands with a valid name and menu text that `taken` does not hold; the first plugin to claim a name keeps
	 * it. A skipped command is logged once.
	 */
	commands(taken: ReadonlySet<string>): ChannelCommand[] {
		const out: ChannelCommand[] = [];
		for (const hooks of this.#hooks) {
			for (const command of hooks.commands ?? []) {
				const name = command?.command;
				const description = command?.description;
				const valid =
					typeof name === "string" &&
					COMMAND_NAME.test(name) &&
					typeof command.run === "function" &&
					typeof description === "string" &&
					description.length >= 3 &&
					description.length <= 256;
				if (!valid || taken.has(name) || out.some((each) => each.command === name)) {
					const key = String(name);
					if (!this.#skipped.has(key)) this.#warn("plugin_command_skipped", { command: key });
					this.#skipped.add(key);
					continue;
				}
				out.push(command);
			}
		}
		return out;
	}

	/** True when a plugin registered a command with this name, valid or not: its text may be meant for `run` only. */
	claims(name: string): boolean {
		return this.#hooks.some((hooks) => (hooks.commands ?? []).some((command) => command?.command === name));
	}

	choicesGuide(): string | undefined {
		let guide: string | undefined;
		for (const hooks of this.#hooks) if (typeof hooks.choicesGuide === "string") guide = hooks.choicesGuide;
		return guide;
	}

	previewText(): boolean {
		return !this.#hooks.some((hooks) => hooks.previewText === false);
	}

	get asksQuiet(): boolean {
		return this.#hooks.some((hooks) => hooks.keepQuiet !== undefined);
	}

	get checksAnswers(): boolean {
		return this.#hooks.some((hooks) => hooks.checkAnswer !== undefined);
	}

	prepareAnswer(text: string): string {
		let out = text;
		for (const hooks of this.#hooks) {
			if (hooks.prepareAnswer === undefined) continue;
			try {
				const next = hooks.prepareAnswer(out);
				if (typeof next === "string") out = next;
			} catch (error) {
				this.#warn("hook_failed", { hook: "prepareAnswer", error: String(error) });
			}
		}
		return out;
	}

	keepQuiet(turn: AnswerTurn): boolean {
		for (const hooks of this.#hooks) {
			if (hooks.keepQuiet === undefined) continue;
			try {
				if (hooks.keepQuiet(turn) === true) return true;
			} catch (error) {
				this.#warn("hook_failed", { hook: "keepQuiet", error: String(error) });
			}
		}
		return false;
	}

	checkAnswer(turn: AnswerTurn & { readonly rewrite: boolean }): AnswerCheck | undefined {
		const requests: string[] = [];
		const rules: string[] = [];
		for (const hooks of this.#hooks) {
			if (hooks.checkAnswer === undefined) continue;
			try {
				const found = asCheck(hooks.checkAnswer(turn));
				if (found === undefined) continue;
				requests.push(found.request);
				rules.push(...(found.rules ?? []));
			} catch (error) {
				this.#warn("hook_failed", { hook: "checkAnswer", error: String(error) });
			}
		}
		if (requests.length === 0) return undefined;
		const request = requests.join("\n");
		return rules.length === 0 ? { request } : { request, rules };
	}

	async voiceFallback(voice: VoiceMessage): Promise<Transcript | undefined> {
		for (const hooks of this.#hooks) {
			if (hooks.voiceFallback === undefined) continue;
			try {
				const transcript = await hooks.voiceFallback(voice);
				if (transcript !== undefined && typeof transcript.text === "string" && transcript.text.trim() !== "")
					return transcript;
			} catch (error) {
				this.#warn("hook_failed", { hook: "voiceFallback", error: String(error) });
			}
		}
		return undefined;
	}
}

/** A hook's answer as a check with a non-blank request, or undefined. */
function asCheck(found: AnswerCheck | string | undefined): AnswerCheck | undefined {
	const check = typeof found === "string" ? { request: found } : found;
	if (typeof check?.request !== "string" || check.request.trim() === "") return undefined;
	return { ...check, request: check.request.trim() };
}
