import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { phoneClient } from "../../plugins/workers/task.ts";
import { usageNameSwitch } from "../../plugins/workers/usage-name.ts";
import { recordKey } from "../intake.ts";
import { type MessageScope, reply } from "../scope.ts";

/** One account as the phone answers: the line the phone's script printed, and how old it is. */
export type Balance = { account: string; balance?: string | null; age_seconds?: number; error?: string };

/** What /cost shows, in the order the phone lists them: money, plan usage, weekly quota. */
const ORDER = ["deepseek", "openrouter", "openrouter_free", "claude", "claude_2", "codex", "agy"];
const MISSING: Readonly<Record<string, string>> = {
	deepseek: "DS: ?",
	openrouter: "OR: ?",
	openrouter_free: "OR: ?",
	claude: "Claude: ?",
	claude_2: "Claude 2: ?",
	codex: "Codex: ?",
	agy: "agy: ?",
};

/**
 * `/cost` asks the phone what is left at the providers: the DeepSeek and OpenRouter balances,
 * OpenRouter's free requests, the Claude plan usage, the ChatGPT plan (Codex) usage and the agy weekly quota. The bot holds no
 * keys — the phone reads its own and prints one line each. `/cost off` and `/cost on` turn the Claude usage in the
 * bot's name off and on, `/cost every <min>` sets how often it may change (see usage-name.ts); the plain `/cost` says
 * which it is.
 */
export async function runCost(scope: MessageScope, args = ""): Promise<void> {
	if (!(await recordKey(scope.conversation, scope.key, BG, scope.updateId))) return;
	const turn = args.trim().toLowerCase();
	const every = /^every(?:\s+(.*))?$/.exec(turn);
	if (every !== null) {
		const control = usageNameSwitch();
		await reply(
			scope,
			control === undefined
				? "No phone connection: the workers plugin is off (PI_PLUGINS), so the bot name shows no usage."
				: await control.setEvery(/^[0-9]+$/.test(every[1] ?? "") ? Number(every[1]) : Number.NaN),
		);
		return;
	}
	if (turn === "on" || turn === "off") {
		const control = usageNameSwitch();
		await reply(
			scope,
			control === undefined
				? "No phone connection: the workers plugin is off (PI_PLUGINS), so the bot name shows no usage."
				: await control.set(turn === "on"),
		);
		return;
	}
	const client = phoneClient();
	if (client === undefined) {
		await reply(scope, "No phone connection: the workers plugin is off (PI_PLUGINS), so there is no quota to read.");
		return;
	}
	let entries: Balance[];
	try {
		entries = await client.json<Balance[]>("get_balances", {});
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		await reply(scope, `Could not read the quota from the phone: ${reason}`);
		return;
	}
	const control = usageNameSwitch();
	const nameLine =
		control === undefined
			? []
			: [
					(await control.enabled())
						? `Bot name: Claude usage, at most every ${await control.every()} min (/cost off, /cost every <min>)`
						: "Bot name: plain (/cost on shows Claude usage)",
				];
	await reply(scope, [format(entries), ...nameLine].join("\n"));
}

/** The phone skips a Claude account from this share of a plan window on (its priority_plan_floor of 5 %). */
const PLAN_FULL = 95;
const CLAUDE_ACCOUNTS = ["claude", "claude_2"] as const;
/** The order the phone tries the accounts in: its priority setting names account 2 first. */
const CLAUDE_PICK_ORDER = ["claude_2", "claude"] as const;

/** A Claude line's two windows: `Claude 2: 5h 28% (16:39) · 7d 14% (Sat 23:59)`; undefined when it has no numbers. */
function windows(line: string): { percent: number; reset?: string }[] | undefined {
	const found = [...line.matchAll(/(?:5h|7d) ([0-9]+)%(?: \(([^)]+)\))?/g)].map((match) => ({
		percent: Number(match[1]),
		...(match[2] === undefined ? {} : { reset: match[2] }),
	}));
	return found.length === 0 ? undefined : found;
}

/**
 * The Claude part of /cost: both accounts, as the phone wrote them. "active" marks the account the phone's agents use
 * now (the first with room in CLAUDE_PICK_ORDER, as the phone picks it); "app" marks account 2, which the Claude app
 * is signed in to.
 */
function claudeLines(byAccount: Readonly<Map<string, string>>): string[] {
	const lines = CLAUDE_ACCOUNTS.map((account) => ({ account, text: byAccount.get(account) ?? MISSING[account] ?? account }));
	const active = activeAccount(byAccount);
	return lines.map((line) => {
		const marks = [...(line.account === active ? ["active"] : []), ...(line.account === "claude_2" ? ["app"] : [])];
		const body = line.text.replace(/^Claude(?: 2)?:\s*/, "");
		const name = line.account === "claude_2" ? "Claude 2" : "Claude 1";
		return `${name}${marks.length === 0 ? "" : ` (${marks.join(", ")})`}: ${body}`;
	});
}

/** The account the phone's agents use now: the first in CLAUDE_PICK_ORDER with both windows below PLAN_FULL. */
function activeAccount(byAccount: Readonly<Map<string, string>>): (typeof CLAUDE_ACCOUNTS)[number] | undefined {
	return CLAUDE_PICK_ORDER.find((account) => {
		const text = byAccount.get(account);
		return text !== undefined && windows(text)?.every((window) => window.percent < PLAN_FULL) === true;
	});
}

/** One Claude account's 5-hour and 7-day percent; undefined where the phone gave no number. */
export type ClaudeUsage = { account: (typeof CLAUDE_ACCOUNTS)[number]; fiveHours?: number; sevenDays?: number };

/**
 * Both Claude accounts' usage, the active one first (CLAUDE_PICK_ORDER when none has room), and which one is active.
 * Undefined when neither account has a number.
 */
export function claudeUsage(entries: readonly Balance[]): { active?: string; accounts: ClaudeUsage[] } | undefined {
	const byAccount = new Map(entries.flatMap((entry) => (entry.balance ? [[entry.account, entry.balance] as const] : [])));
	const active = activeAccount(byAccount);
	const order = [...CLAUDE_PICK_ORDER].sort((a, b) => Number(b === active) - Number(a === active));
	const percent = (text: string | undefined, window: "5h" | "7d"): number | undefined => {
		const match = text?.match(new RegExp(`${window} ([0-9]+)%`));
		return match?.[1] === undefined ? undefined : Number(match[1]);
	};
	const accounts = order.map((account): ClaudeUsage => {
		const text = byAccount.get(account);
		const fiveHours = percent(text, "5h");
		const sevenDays = percent(text, "7d");
		return {
			account,
			...(fiveHours === undefined ? {} : { fiveHours }),
			...(sevenDays === undefined ? {} : { sevenDays }),
		};
	});
	if (accounts.every((each) => each.fiveHours === undefined && each.sevenDays === undefined)) return undefined;
	return active === undefined ? { accounts } : { active, accounts };
}

/** What is left to spend, both Claude accounts, the ChatGPT plan (when the phone reads it) and the agy weekly quota. */
export function format(entries: readonly Balance[]): string {
	const byAccount = new Map(entries.map((entry) => [entry.account, entry.balance ?? MISSING[entry.account] ?? entry.account]));
	const line = (accounts: readonly string[]) => accounts.map((account) => byAccount.get(account) ?? MISSING[account]).join(" · ");
	// A phone from before Codex sends no line for it.
	const codex = byAccount.has("codex") ? [line(["codex"])] : [];
	return [line(["deepseek", "openrouter", "openrouter_free"]), ...claudeLines(byAccount), ...codex, line(["agy"])].join("\n");
}
