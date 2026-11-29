import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { phoneClient } from "../../plugins/workers/task.ts";
import { recordKey } from "../intake.ts";
import { type MessageScope, reply } from "../scope.ts";

/** One account as the phone answers: the line the phone's script printed, and how old it is. */
type Balance = { account: string; balance?: string | null; age_seconds?: number; error?: string };

/** What /cost shows, in the order the phone lists them: money, plan usage, weekly quota. */
const ORDER = ["deepseek", "openrouter", "openrouter_free", "claude", "claude_2", "agy"];
const MISSING: Readonly<Record<string, string>> = {
	deepseek: "DS: ?",
	openrouter: "OR: ?",
	openrouter_free: "OR: ?",
	claude: "Claude: ?",
	claude_2: "Claude 2: ?",
	agy: "agy: ?",
};

/**
 * `/cost` asks the phone what is left at the providers: the DeepSeek and OpenRouter balances,
 * OpenRouter's free requests, the Claude plan usage and the agy weekly quota. The bot holds no
 * keys — the phone reads its own and prints one line each.
 */
export async function runCost(scope: MessageScope): Promise<void> {
	if (!(await recordKey(scope.conversation, scope.key, BG, scope.updateId))) return;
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
	await reply(scope, format(entries));
}

/** The phone skips a Claude account from this share of a plan window on (its priority_plan_floor of 5 %). */
const PLAN_FULL = 95;
const CLAUDE_ACCOUNTS = ["claude", "claude_2"] as const;

/** A Claude line's two windows: `Claude 2: 5h 28% (16:39) · 7d 14% (Sat 23:59)`; undefined when it has no numbers. */
function windows(line: string): { percent: number; reset?: string }[] | undefined {
	const found = [...line.matchAll(/(?:5h|7d) ([0-9]+)%(?: \(([^)]+)\))?/g)].map((match) => ({
		percent: Number(match[1]),
		...(match[2] === undefined ? {} : { reset: match[2] }),
	}));
	return found.length === 0 ? undefined : found;
}

/**
 * The Claude part of /cost: the account the phone's agents use now (the first with room, as the phone picks it),
 * and a short note for an account that is used up. When no account can be read as having room, both lines as the
 * phone wrote them.
 */
function claudeLines(byAccount: Readonly<Map<string, string>>): string[] {
	const lines = CLAUDE_ACCOUNTS.map((account) => ({ account, text: byAccount.get(account) ?? MISSING[account] ?? account }));
	const read = lines.map((line) => ({ ...line, windows: windows(line.text) }));
	const active = read.find((line) => line.windows?.every((window) => window.percent < PLAN_FULL));
	if (active === undefined) return lines.map((line) => line.text);
	const shown = [active.text.replace(/^(Claude(?: 2)?):/, "$1 (active):")];
	for (const line of read) {
		if (line === active || line.windows === undefined) continue;
		const full = line.windows.find((window) => window.percent >= PLAN_FULL);
		if (full === undefined) continue; // a spare account with room needs no line
		const name = line.text.split(":")[0];
		shown.push(full.reset === undefined ? `${name}: used up` : `${name}: used up until ${full.reset}`);
	}
	return shown;
}

/** What is left to spend, the Claude account in use, and the agy weekly quota. */
export function format(entries: readonly Balance[]): string {
	const byAccount = new Map(entries.map((entry) => [entry.account, entry.balance ?? MISSING[entry.account] ?? entry.account]));
	const line = (accounts: readonly string[]) => accounts.map((account) => byAccount.get(account) ?? MISSING[account]).join(" · ");
	return [line(["deepseek", "openrouter", "openrouter_free"]), ...claudeLines(byAccount), line(["agy"])].join("\n");
}
