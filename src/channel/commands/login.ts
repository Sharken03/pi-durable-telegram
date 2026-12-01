import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { phoneClient } from "../../plugins/workers/task.ts";
import { recordKey } from "../intake.ts";
import { type MessageScope, reply } from "../scope.ts";

/** What the phone says about one Claude login (`claude_logins`, and `claude_login` with a code). */
export type LoginState = {
	account: number;
	logged_in?: boolean;
	/** ISO time the login ends. */
	ends?: string;
	days_left?: number;
	error?: string;
	/** Only from `claude_login` with a code: the login took the code, and the phone's own words on it. */
	ok?: boolean;
	answer?: string;
};
type Started = { account: number; url: string; minutes: number };

/** The phone starts a login and waits up to a minute for its link; a code takes up to 45 s, then the status. */
const START_MS = 120_000;
const CODE_MS = 150_000;

/** "Thu 3 Dec 09:00" in the bot's zone. */
export function endsText(iso: string): string {
	return new Date(iso).toLocaleString("en-GB", {
		weekday: "short",
		day: "numeric",
		month: "short",
		hour: "2-digit",
		minute: "2-digit",
	});
}

/** One line per account for `/login` without an account. */
export function loginLines(states: readonly LoginState[]): string {
	return states
		.map((state) => {
			if (state.error !== undefined) return `Claude ${state.account}: ${state.error}`;
			if (state.logged_in !== true) return `Claude ${state.account}: not logged in`;
			if (state.ends === undefined) return `Claude ${state.account}: logged in`;
			return `Claude ${state.account}: login ends ${endsText(state.ends)} (${state.days_left ?? "?"} days)`;
		})
		.join("\n");
}

/**
 * `/login` renews a Claude login on the phone without a terminal. `/login 2` makes the phone start `claude auth login`
 * for account 2 and sends its sign-in link. The user signs in and sends `/login 2 <code>`; the bot deletes that message
 * and the phone gives the code to the waiting login. `/login` alone shows when each login ends.
 */
export async function runLogin(scope: MessageScope, args: string): Promise<void> {
	if (!(await recordKey(scope.conversation, scope.key, BG, scope.updateId))) return;
	const client = phoneClient();
	if (client === undefined) {
		await reply(scope, "No phone connection: the workers plugin is off (PI_PLUGINS).");
		return;
	}
	const [account, code] = args.trim().split(/\s+/);
	try {
		if (account !== "1" && account !== "2") {
			const states = await client.json<LoginState[]>("claude_logins", {});
			await reply(scope, `${loginLines(states)}\n\nRenew a login: /login 1 or /login 2`);
			return;
		}
		if (code === undefined || code === "") {
			const started = await client.json<Started>("claude_login", { account: Number(account) }, AbortSignal.timeout(START_MS));
			await reply(
				scope,
				[
					`Sign in to Claude account ${account}: ${started.url}`,
					`Then copy the code the page shows and send: /login ${account} <code>`,
					`The login waits ${started.minutes} minutes.`,
				].join("\n"),
			);
			return;
		}
		// The code is spent once the phone uses it, but it need not stay in the chat.
		await scope.rt.port.deleteMessage?.(scope.chatId, scope.messageId).catch((error: unknown) => {
			scope.rt.log.warn("login_code_not_deleted", { error: error instanceof Error ? error.message : String(error) });
		});
		const state = await client.json<LoginState>("claude_login", { account: Number(account), code }, AbortSignal.timeout(CODE_MS));
		const ends = state.ends === undefined ? "" : ` The login ends ${endsText(state.ends)}.`;
		await reply(
			scope,
			state.ok === true
				? `Claude account ${account} is logged in again.${ends}`
				: `The login of Claude account ${account} failed: ${state.answer ?? "no answer"}${ends}`,
		);
	} catch (error) {
		await reply(scope, `Login: ${error instanceof Error ? error.message : String(error)}`);
	}
}
