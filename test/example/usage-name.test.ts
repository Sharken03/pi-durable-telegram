import assert from "node:assert/strict";
import { test } from "node:test";
import {
	type NameState,
	SWITCH_GAP_MS,
	shouldChange,
	usageName,
} from "../../src/plugins/workers/usage-name.ts";

const balances = (one: string, two: string) => [
	{ account: "deepseek", balance: "DS: $1.32" },
	{ account: "claude", balance: one },
	{ account: "claude_2", balance: two },
];

test("usage name: active account first, 5h/7d each, a question mark for a missing number", () => {
	assert.equal(
		usageName(balances("Claude: 5h 0% · 7d 16% (Mon 04:00)", "Claude 2: 5h 66% (11:40) · 7d 82% (Sun 00:00)"))?.name,
		"66/82% · 0/16%",
	);
	const switched = usageName(balances("Claude: 5h 12% · 7d 18%", "Claude 2: 5h 100% (11:40) · 7d 84%"));
	assert.equal(switched?.name, "12/18% · 100/84%", "account 2 is full, so account 1 is active and first");
	assert.equal(switched?.active, "claude");
	assert.equal(usageName(balances("Claude: 5h 3% · 7d 9%", "Claude 2: login expired"))?.name, "3/9% · ?/?%");
	assert.equal(usageName(balances("Claude: ?", "Claude 2: login expired")), undefined, "no number: keep the name");
	const none = usageName(balances("Claude: 5h 96% · 7d 50%", "Claude 2: 5h 100% · 7d 14%"));
	assert.equal(none?.name, "100/14% · 96/50%", "none has room: account 2 first, as the phone tries it");
	assert.equal(none?.active, null);
});

test("usage name: first at once, then only on a real move or an account switch, and never in a flood wait", () => {
	const at = 1_000_000_000;
	const now = (minutes: number) => at + minutes * 60_000;
	const name = (one: string, two: string) => usageName(balances(one, two)) ?? assert.fail("no name");
	const shown = name("Claude: 5h 0% · 7d 16%", "Claude 2: 5h 66% · 7d 82%");
	const state: NameState = { enabled: true, shown, at };
	assert.equal(shouldChange({ enabled: true }, shown, at), true, "nothing shown yet");
	assert.equal(shouldChange({ enabled: false }, shown, at), false, "turned off");
	const small = name("Claude: 5h 0% · 7d 16%", "Claude 2: 5h 69% · 7d 83%");
	assert.equal(shouldChange(state, small, now(120)), false, "moved less than 5 points");
	const big = name("Claude: 5h 0% · 7d 16%", "Claude 2: 5h 71% · 7d 83%");
	assert.equal(shouldChange(state, big, now(60) - 1), false, "too soon after the last change (default 60 min)");
	assert.equal(shouldChange(state, big, now(60)), true);
	const fast: NameState = { ...state, everyMinutes: 3 };
	assert.equal(shouldChange(fast, big, now(3) - 1), false, "/cost every 3: not before 3 min");
	assert.equal(shouldChange(fast, big, now(3)), true);
	assert.equal(shouldChange(fast, small, now(30)), false, "a small move still waits");
	const switched = name("Claude: 5h 0% · 7d 16%", "Claude 2: 5h 100% · 7d 83%");
	assert.equal(shouldChange(state, switched, at + SWITCH_GAP_MS - 1), false);
	assert.equal(shouldChange(state, switched, at + SWITCH_GAP_MS), true, "a switch goes before the hour");
	assert.equal(shouldChange(fast, switched, now(3)), true, "a switch with a shorter gap: the gap counts");
	assert.equal(shouldChange({ ...state, retryAt: now(200) }, big, now(199)), false, "Telegram's flood wait");
	const lost = name("Claude: 5h 0% · 7d 16%", "Claude 2: login expired");
	assert.equal(shouldChange(state, lost, now(61)), true, "a number that is gone counts as a move");
});
