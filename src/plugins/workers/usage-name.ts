import { readFile, rename as move, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type Balance, claudeUsage } from "../../channel/commands/cost.ts";
import { TelegramApiError } from "../../telegram/errors.ts";
import type { PluginContext } from "../load.ts";
import type { WorkerClient } from "./rpc.ts";

const FIRST_CHECK_MS = 60_000;
/** The timer wakes this often; it asks the phone only when the poll time (below) has passed. */
const TICK_MS = 60_000;
/** The phone is asked at most this rarely, even with a long gap. */
const MAX_POLL_MS = 15 * 60_000;
/**
 * Telegram documents no limit for setMyName, so the bot changes its name at most once per gap: `/cost every <min>`
 * sets it (NameState.everyMinutes), this is the default.
 */
export const DEFAULT_GAP_MINUTES = 60;
export const MIN_GAP_MINUTES = 1;
export const MAX_GAP_MINUTES = 24 * 60;
/** A change needs a number moved this many points, */
export const MIN_STEP = 5;
/** or a switch of the active account: then after this gap, or the set gap when that is shorter. */
export const SWITCH_GAP_MS = 10 * 60_000;
/** The name to go back to when the bot never read its own (or read a usage name it set before). */
export const FALLBACK_NAME = "Orkestrator";
const USAGE_NAME = /^[0-9?]+\/[0-9?]+%/;

/** The name for the usage, and what it was made from: the active account and the four numbers (null for "?"). */
export type UsageName = { name: string; active: string | null; numbers: (number | null)[] };

/** What the bot keeps in the data dir, so a restart neither repeats a change nor forgets the old name. */
export type NameState = {
	enabled: boolean;
	/** The name before the bot first put usage in it. */
	original?: string;
	/** The usage name the bot set last; undefined while the plain name is shown. */
	shown?: UsageName;
	/** When the bot last changed its name (ms). */
	at?: number;
	/** Telegram's flood wait: no name change before this time (ms). */
	retryAt?: number;
	/** The gap between two name changes, from `/cost every <min>`; DEFAULT_GAP_MINUTES when unset. */
	everyMinutes?: number;
};

/** The gap between two name changes in ms. */
export function gapMs(state: NameState): number {
	return (state.everyMinutes ?? DEFAULT_GAP_MINUTES) * 60_000;
}

/**
 * The name from the phone's balances: `66/82% · 0/16%` — 5-hour/7-day percent of the active Claude account, then of
 * the other. At most about 17 characters fit in the chat title on the phone, so there are no labels. Undefined when the
 * phone gave no Claude number.
 */
export function usageName(entries: readonly Balance[]): UsageName | undefined {
	const usage = claudeUsage(entries);
	if (usage === undefined) return undefined;
	const numbers = usage.accounts.flatMap((each) => [each.fiveHours ?? null, each.sevenDays ?? null]);
	const pair = (five: number | null, seven: number | null) => `${five ?? "?"}/${seven ?? "?"}%`;
	const name = usage.accounts.map((each) => pair(each.fiveHours ?? null, each.sevenDays ?? null)).join(" · ");
	return { name, active: usage.active ?? null, numbers };
}

/** Whether to set `next` now: always the first time, after a switch of account soon, else on a real move only. */
export function shouldChange(state: NameState, next: UsageName, now: number): boolean {
	if (!state.enabled) return false;
	if (state.retryAt !== undefined && now < state.retryAt) return false;
	const shown = state.shown;
	if (shown === undefined) return true;
	if (shown.name === next.name) return false;
	const since = now - (state.at ?? 0);
	if (shown.active !== next.active) return since >= Math.min(SWITCH_GAP_MS, gapMs(state));
	const moved = next.numbers.some((number, i) => {
		const old = shown.numbers[i] ?? null;
		return number === null || old === null ? number !== old : Math.abs(number - old) >= MIN_STEP;
	});
	return moved && since >= gapMs(state);
}

/** The /cost side: whether usage is in the name, and turning it on or off. */
export type UsageNameSwitch = {
	enabled(): Promise<boolean>;
	/** Turn it on or off now; the text says what happened. */
	set(on: boolean): Promise<string>;
	/** The gap between two name changes in minutes. */
	every(): Promise<number>;
	/** Set the gap; the text says what happened. */
	setEvery(minutes: number): Promise<string>;
};

let current: UsageNameSwitch | undefined;
/** The running switch; undefined when the workers plugin is off. */
export function usageNameSwitch(): UsageNameSwitch | undefined {
	return current;
}

/**
 * Put the Claude usage in the bot's name, which Telegram shows as the title of the chat. Once per gap (at most every
 * 15 minutes) the bot asks the phone (the same `get_balances` as /cost) and sets a new name when shouldChange says so.
 * `/cost off` puts the old name back; `/cost every <min>` sets the gap. The state is kept in the data dir.
 */
export function startUsageName(ctx: PluginContext, client: WorkerClient, now: () => number = Date.now): UsageNameSwitch {
	const file = join(ctx.dataDir, "usage-name.json");
	const port = () => ctx.telegram.port();
	const load = async (): Promise<NameState> => {
		try {
			return { enabled: true, ...(JSON.parse(await readFile(file, "utf8")) as Partial<NameState>) };
		} catch {
			return { enabled: true };
		}
	};
	// Write a new file and move it in place, so a reader never sees half a file.
	const save = async (state: NameState) => {
		await writeFile(`${file}.tmp`, JSON.stringify(state));
		await move(`${file}.tmp`, file);
	};

	/** Set the name, or keep Telegram's flood wait in the state; true when the name changed. */
	const rename = async (state: NameState, name: string): Promise<boolean> => {
		try {
			await port().setMyName(name);
			state.at = now();
			delete state.retryAt;
			return true;
		} catch (error) {
			if (error instanceof TelegramApiError && error.code === 429) {
				state.retryAt = now() + (error.retryAfter ?? 60) * 1000;
				ctx.log.warn("usage_name_flood_wait", { retry_after_s: error.retryAfter ?? null });
				return false;
			}
			throw error;
		}
	};

	/** When the bot last asked the phone (ms); the timer skips a tick before the poll time has passed. */
	let polledAt: number | undefined;
	/** One check; `force` skips the gaps (not a flood wait), for `/cost on`. */
	const check = async (force: boolean): Promise<NameState> => {
		const state = await load();
		if (!force && state.enabled && polledAt !== undefined && now() - polledAt < Math.min(gapMs(state), MAX_POLL_MS)) {
			return state;
		}
		if (!state.enabled) {
			// A plain name that could not be put back yet (flood wait): try again.
			if (state.shown !== undefined && (state.retryAt === undefined || now() >= state.retryAt)) {
				if (await rename(state, state.original ?? FALLBACK_NAME)) delete state.shown;
				await save(state);
			}
			return state;
		}
		polledAt = now();
		const entries = await client.json<Balance[]>("get_balances", {}, AbortSignal.timeout(150_000), {
			idempotent: true,
		});
		const next = usageName(entries);
		if (next === undefined) return state;
		const due = force
			? state.shown?.name !== next.name && (state.retryAt === undefined || now() >= state.retryAt)
			: shouldChange(state, next, now());
		if (!due) return state;
		if (state.original === undefined) {
			const name = await port().getMyName();
			state.original = name === "" || USAGE_NAME.test(name) ? FALLBACK_NAME : name;
		}
		if (await rename(state, next.name)) state.shown = next;
		await save(state);
		return state;
	};

	// One check at a time: the timer and /cost share the state file.
	let chain: Promise<unknown> = Promise.resolve();
	const serial = <T>(task: () => Promise<T>): Promise<T> => {
		const run = chain.then(task, task);
		chain = run.catch(() => undefined);
		return run;
	};
	const tick = () => {
		serial(() => check(false)).catch((error: unknown) => {
			ctx.log.warn("usage_name_failed", { error: error instanceof Error ? error.message : String(error) });
		});
	};

	const control: UsageNameSwitch = {
		enabled: async () => (await load()).enabled,
		every: async () => (await load()).everyMinutes ?? DEFAULT_GAP_MINUTES,
		setEvery: (minutes) =>
			serial(async () => {
				if (!Number.isInteger(minutes) || minutes < MIN_GAP_MINUTES || minutes > MAX_GAP_MINUTES) {
					return `Give whole minutes from ${MIN_GAP_MINUTES} to ${MAX_GAP_MINUTES}, e.g. /cost every 3.`;
				}
				const state = await load();
				state.everyMinutes = minutes;
				await save(state);
				return `The bot name changes at most every ${minutes} min, when a number moved ${MIN_STEP} points or the account switched.`;
			}),
		set: (on) =>
			serial(async () => {
				const state = await load();
				const changed = state.shown !== undefined;
				state.enabled = on;
				await save(state);
				let after: NameState;
				try {
					after = await check(true);
				} catch (error) {
					const reason = error instanceof Error ? error.message : String(error);
					return `${on ? "On" : "Off"}, but the name did not change yet: ${reason}. The bot tries again at the next check.`;
				}
				const wait = after.retryAt === undefined ? 0 : Math.ceil((after.retryAt - now()) / 60_000);
				if (wait > 0) return `${on ? "On" : "Off"}. Telegram allows the next name change in ${wait} min; the bot does it then.`;
				if (!on) return changed ? `Off: the bot name is "${after.original ?? FALLBACK_NAME}" again.` : "Off. The bot name was not changed.";
				return after.shown === undefined
					? "On, but the phone gave no Claude numbers yet. The bot tries again at the next check."
					: `On: the bot name is "${after.shown.name}" (5h/7d of the active account, then the other). /cost off turns it off.`;
			}),
	};

	const first = setTimeout(tick, FIRST_CHECK_MS);
	const every = setInterval(tick, TICK_MS);
	first.unref();
	every.unref();
	current = control;
	ctx.onClose(() => {
		clearTimeout(first);
		clearInterval(every);
		if (current === control) current = undefined;
	});
	return control;
}
