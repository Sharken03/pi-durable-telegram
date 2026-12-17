import type { WorkerClient } from "../plugins/workers/rpc.ts";
import type { DirectEffort } from "./docs.ts";

/**
 * Codex in a direct topic: GPT-6.3 Astra on the ChatGPT plan, run by pi on the phone with pi's own login. When it
 * cannot answer, Claude stands in first (the phone's account order), then the model after Codex in the phone's order.
 */
export const CODEX_MODEL = "openai-codex/gpt-6.3-astra";
const CODEX_PROVIDER = "openai-codex";

export function isCodex(model: string | undefined): boolean {
	return model?.split("/", 1)[0] === CODEX_PROVIDER;
}

/**
 * The phone's words for a model it will not start or send to now: no Codex login, or a limit it recorded. They come
 * before any worker is made, so the topic goes on to a stand-in at once.
 */
export const OUT_OF_ROOM = /(\S+\/\S+) is out of room:?\s*(.*)$/im;

/** Why the phone refused, from its error; undefined for any other error. */
export function outOfRoom(error: unknown): string | undefined {
	const found = error instanceof Error ? OUT_OF_ROOM.exec(error.message) : null;
	if (found === null) return undefined;
	return (found[2] ?? "").trim().slice(0, 160) || "no room";
}

/** The phone's error when no Claude account has room (the same words as `NO_ROOM` of the worker watcher). */
const NO_CLAUDE_ROOM = /no Claude account has room/i;

/** pi takes two thinking levels: low stays low, any other level is high; none is the phone's default (high). */
export function codexEffort(effort: DirectEffort | undefined): "low" | "high" | undefined {
	if (effort === undefined) return undefined;
	return effort === "low" ? "low" : "high";
}

/**
 * The stand-in's task: Codex's conversation goes on. A pi model that resumed Codex's session has it already; Claude
 * Code cannot load a pi session, so it reads the session as a transcript first.
 */
export function standInText(why: string, transcript: string | undefined, task: string): string {
	const read =
		transcript === undefined
			? ""
			: ` If the conversation is not already above, read ${transcript} first: it is the whole conversation so far, ` +
				"with each tool call and its result.";
	return (
		`[Codex (GPT-6.3 Astra) cannot answer in this Telegram topic now (${why}), so you go on with its ` +
		`conversation in its place. Work on the phone with your own tools.${read} The user's message:]\n${task}`
	);
}

/**
 * Start a stand-in for Codex: Claude on the first account with room, else the next model in the phone's order with
 * Codex left out. A pi model there resumes Codex's pi session (`session`), so it has the whole conversation; Claude
 * gets the transcript the phone writes of that session. The started worker.
 */
export async function codexStandIn(
	client: WorkerClient,
	options: { cwd: string; session?: string; task: string; why: string; effort?: DirectEffort },
): Promise<{ id: string; model: string; cwd?: string }> {
	const { cwd, session, task, why, effort } = options;
	let transcript: string | undefined;
	if (session !== undefined) {
		// A session pi never saved (the first turn failed at once) has no transcript: the task still goes.
		transcript = await client
			.json<{ path: string }>("pi_session_text", { session })
			.then((written) => written.path)
			.catch(() => undefined);
	}
	const text = standInText(why, transcript, task);
	const level = effort === undefined ? {} : { effort };
	try {
		const started = await client.json<{ id: string; model?: string; cwd?: string }>("start_agent", {
			task: text,
			cwd,
			model: "claude/opus",
			any_account: true,
			...level,
		});
		return { ...started, model: started.model ?? "claude/opus" };
	} catch (error) {
		if (!(error instanceof Error && NO_CLAUDE_ROOM.test(error.message))) throw error;
	}
	const startAuto = (avoid: string[]) =>
		client.json<{ id: string; model?: string; cwd?: string }>("start_agent", {
			task: text,
			cwd,
			model: "auto",
			avoid_models: avoid,
			...(session === undefined ? {} : { resume_session: session }),
			...level,
		});
	let started: { id: string; model?: string; cwd?: string };
	try {
		started = await startAuto([CODEX_MODEL]);
	} catch (error) {
		// The phone refuses a model whose limit it recorded before any worker is made: take the order once more
		// without it, as the Claude topics' stand-in does.
		const out = error instanceof Error ? OUT_OF_ROOM.exec(error.message)?.[1] : undefined;
		if (out === undefined || out === CODEX_MODEL) throw error;
		started = await startAuto([CODEX_MODEL, out]);
	}
	return { ...started, model: started.model ?? "auto" };
}
