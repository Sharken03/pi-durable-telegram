import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { endsText, type LoginState } from "../../channel/commands/login.ts";
import type { PluginContext } from "../load.ts";
import type { WorkerClient } from "./rpc.ts";

/** A Claude login ends on a fixed date; use does not move it. The bot warns from this many days before. */
export const WARN_DAYS = 3;
/** And once more on the last day. */
export const LAST_DAYS = 1;
const FIRST_CHECK_MS = 60_000;
const CHECK_EVERY_MS = 6 * 3600_000;

/** The warnings to send now: one per account and stage (3 days, last day), each once per end date. */
export function dueWarnings(states: readonly LoginState[], sent: ReadonlySet<string>): { key: string; text: string }[] {
	const due: { key: string; text: string }[] = [];
	for (const state of states) {
		if (state.ends === undefined || state.days_left === undefined || state.days_left > WARN_DAYS) continue;
		const stage = state.days_left <= LAST_DAYS ? "last" : "soon";
		const key = `${state.account}:${state.ends}:${stage}`;
		if (sent.has(key)) continue;
		const when = state.days_left <= 0 ? "ended" : `ends ${endsText(state.ends)}`;
		due.push({
			key,
			text: `The login of Claude account ${state.account} on the phone ${when}. Send /login ${state.account} to renew it.`,
		});
	}
	return due;
}

/**
 * Ask the phone every 6 hours when its Claude logins end, and tell each allowed user in a private chat
 * when one ends within WARN_DAYS. The sent warnings are kept in the data dir, so a restart does not repeat them.
 */
export function startLoginWarnings(ctx: PluginContext, client: WorkerClient): void {
	const users = (ctx.env.TELEGRAM_ALLOWED_USER_IDS ?? "")
		.split(",")
		.map((part) => Number(part.trim()))
		.filter((id) => Number.isSafeInteger(id) && id > 0);
	if (users.length === 0) return;
	const file = join(ctx.dataDir, "login-warnings.json");
	const check = async () => {
		let sent: string[] = [];
		try {
			sent = JSON.parse(await readFile(file, "utf8")) as string[];
		} catch {
			sent = [];
		}
		const states = await client.json<LoginState[]>(
			"claude_logins",
			{},
			AbortSignal.timeout(150_000),
			{ idempotent: true },
		);
		const due = dueWarnings(states, new Set(sent));
		if (due.length === 0) return;
		for (const warning of due) {
			for (const user of users) await ctx.telegram.port().sendMessage(user, warning.text, {});
			sent.push(warning.key);
		}
		await writeFile(file, JSON.stringify(sent.slice(-50)));
	};
	const run = () => {
		check().catch((error: unknown) => {
			ctx.log.warn("login_warning_failed", { error: error instanceof Error ? error.message : String(error) });
		});
	};
	const first = setTimeout(run, FIRST_CHECK_MS);
	const every = setInterval(run, CHECK_EVERY_MS);
	first.unref();
	every.unref();
	ctx.onClose(() => {
		clearTimeout(first);
		clearInterval(every);
	});
}
