import type { Context } from "@earendil-works/chord/context";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
	type Conversation,
	type ConversationId,
	configure,
	type Harness,
	type ModelRef,
} from "@earendil-works/pi-durable";
import {
	ChatInfo,
	ChatMap,
	ChatSettings,
	chatKey,
	ModelDefault,
	type ModelStart,
	type StoredSettings,
	TidyDefault,
} from "./docs.ts";

export type AgentDefaults = {
	readonly model: ModelRef;
	readonly thinkingLevel: ModelThinkingLevel;
	readonly cwd: string;
};

/** The model and level of a chat's stored choice, checked against the models now; undefined: use the defaults. */
export type StoredChoice = (
	settings: StoredSettings,
) => { readonly model: ModelRef; readonly thinkingLevel: ModelThinkingLevel } | undefined;

/** One durable conversation per Telegram chat/topic, created on first contact in one commit. */
export class ConversationDirectory {
	readonly #harness: Harness;
	readonly #defaults: AgentDefaults;
	readonly #chosen: StoredChoice;
	readonly #cache = new Map<string, ConversationId>();

	constructor(harness: Harness, defaults: AgentDefaults, chosen: StoredChoice = () => undefined) {
		this.#harness = harness;
		this.#defaults = defaults;
		this.#chosen = chosen;
	}

	async get(chatId: number, context: Context, threadId?: number): Promise<Conversation> {
		const key = chatKey(chatId, threadId);
		const id = this.#cache.get(key) ?? (await this.#lookupOrCreate(chatId, context, threadId));
		this.#cache.set(key, id);
		const conversation = await this.#harness.conversation(id, context);
		if (conversation === undefined) throw new Error(`Conversation ${id} of chat ${chatId} is missing`);
		return conversation;
	}

	async #lookupOrCreate(chatId: number, context: Context, threadId?: number): Promise<ConversationId> {
		const defaults = this.#defaults;
		const key = chatKey(chatId, threadId);
		const root = threadId !== undefined && threadId > 0 ? await this.#rootChoices(chatId, context) : {};
		const start = (await this.#harness.snapshot(ModelDefault, context))?.start;
		const inherited = start === undefined ? root : startWith(root, start);
		const choice = this.#chosen(inherited) ?? defaults;
		return this.#harness.commit(async (tx) => {
			const map = await tx.doc(ChatMap);
			const known = map.chats[key];
			if (known !== undefined) return known as ConversationId;
			const record = await tx.createConversation({ ownership: { kind: "ownerless" } });
			await configure(tx, record.id, {
				model: choice.model,
				thinkingLevel: choice.thinkingLevel,
				cwd: defaults.cwd,
			});
			if (Object.keys(inherited).length > 0) Object.assign(await tx.doc(ChatSettings, record.id), inherited);
			// A new chat (or a topic of a chat without settings) takes the bot's /tidy settings.
			const tidy = (await tx.doc(TidyDefault)).tidy;
			if (inherited.tidy === undefined && tidy !== undefined)
				(await tx.doc(ChatSettings, record.id)).tidy = { ...tidy };
			const info = await tx.doc(ChatInfo, record.id);
			info.chatId = chatId;
			if (threadId !== undefined && threadId > 0) info.threadId = threadId;
			map.chats[key] = record.id;
			return record.id;
		}, context);
	}

	/**
	 * Apply the configured working directory to existing chats, and the model and thinking level: the chat's stored
	 * choice when it is still usable, else the configured default (env changes after restart). A chat that chose a
	 * directory with `/project` keeps it, unless the directory is gone: then the chat's next task says so.
	 */
	async reconfigureAll(context: Context): Promise<number> {
		const map = await this.#harness.snapshot(ChatMap, context);
		let changed = 0;
		for (const id of Object.values(map?.chats ?? {})) {
			const conversation = await this.#harness.conversation(id as ConversationId, context);
			if (conversation !== undefined && (await this.#reconfigure(conversation, context))) changed += 1;
		}
		return changed;
	}

	/**
	 * What a new topic takes from the chat's own conversation (the one without a topic): the output, model and effort
	 * choices, so a setting such as `/verbose off` holds in every new topic. The project and the spend are not taken:
	 * each topic has its own.
	 */
	async #rootChoices(chatId: number, context: Context): Promise<StoredSettings> {
		const root = (await this.#harness.snapshot(ChatMap, context))?.chats[chatKey(chatId)];
		if (root === undefined) return {};
		const settings = await this.#harness.snapshot(ChatSettings, root as ConversationId, context);
		// The chat's spend is its own: a new topic starts at nothing.
		const { project: _project, direct, pausedDirect: _paused, directCost: _cost, ...choices } = settings ?? {};
		// A new topic talks to Claude Code like the chat, but in a session of its own: no worker, session, log or app.
		if (direct === undefined) return choices;
		const { model, effort, rc } = direct;
		return { ...choices, direct: { model, ...(effort === undefined ? {} : { effort }), ...(rc === undefined ? {} : { rc }) } };
	}

	async #reconfigure(conversation: Conversation, context: Context): Promise<boolean> {
		const agent = await conversation.agent(context);
		const settings = await this.#harness.snapshot(ChatSettings, conversation.id, context);
		const { model, thinkingLevel } = (settings === undefined ? undefined : this.#chosen(settings)) ?? this.#defaults;
		// The chat's project lives on the phone, not here, so the agent always works in the bot's own directory; the
		// project is a path that the phone's tools take (see ChatSettings.project).
		const same =
			agent.model?.provider === model.provider &&
			agent.model.modelId === model.modelId &&
			agent.thinkingLevel === thinkingLevel &&
			agent.cwd === this.#defaults.cwd;
		if (!same) await conversation.configure({ model, thinkingLevel, cwd: this.#defaults.cwd }, context);
		return !same;
	}
}

/** The chat's choices with the model and direct mode of `/model default` in place of the chat's own. */
function startWith(choices: StoredSettings, start: ModelStart): StoredSettings {
	const { model: _model, effort: _effort, direct: _direct, ...rest } = choices;
	const { direct } = start;
	return { ...rest, model: start.model, effort: start.effort, ...(direct === undefined ? {} : { direct: { ...direct } }) };
}
