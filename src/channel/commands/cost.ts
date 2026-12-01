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
	const active = CLAUDE_PICK_ORDER.map((account) => lines.find((line) => line.account === account)).find(
		(line) => line !== undefined && windows(line.text)?.every((window) => window.percent < PLAN_FULL),
	);
	return lines.map((line) => {
		const marks = [...(line === active ? ["active"] : []), ...(line.account === "claude_2" ? ["app"] : [])];
		const body = line.text.replace(/^Claude(?: 2)?:\s*/, "");
		const name = line.account === "claude_2" ? "Claude 2" : "Claude 1";
		return `${name}${marks.length === 0 ? "" : ` (${marks.join(", ")})`}: ${body}`;
	});
}

/** What is left to spend, both Claude accounts, and the agy weekly quota. */
export function format(entries: readonly Balance[]): string {
	const byAccount = new Map(entries.map((entry) => [entry.account, entry.balance ?? MISSING[entry.account] ?? entry.account]));
	const line = (accounts: readonly string[]) => accounts.map((account) => byAccount.get(account) ?? MISSING[account]).join(" · ");
	return [line(["deepseek", "openrouter", "openrouter_free"]), ...claudeLines(byAccount), line(["agy"])].join("\n");
}
