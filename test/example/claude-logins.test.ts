import assert from "node:assert/strict";
import { test } from "node:test";
import { loginLines } from "../../src/channel/commands/login.ts";
import { dueWarnings } from "../../src/plugins/workers/login-warning.ts";

const ENDS = "2026-12-03T08:00:17.430000+00:00";

test("login warning: from 3 days before the end, once per stage and end date", () => {
	const states = [
		{ account: 1, logged_in: true, ends: "2026-12-18T01:01:30+00:00", days_left: 16.3 },
		{ account: 2, logged_in: true, ends: ENDS, days_left: 1.6 },
	];
	const due = dueWarnings(states, new Set());
	assert.deepEqual(
		due.map((each) => each.key),
		[`2:${ENDS}:soon`],
	);
	assert.match(due[0]?.text ?? "", /Claude account 2 .* ends .*Send \/login 2/);
	assert.deepEqual(dueWarnings(states, new Set([`2:${ENDS}:soon`])), []);
	const last = dueWarnings([{ account: 2, ends: ENDS, days_left: 0.5 }], new Set([`2:${ENDS}:soon`]));
	assert.deepEqual(
		last.map((each) => each.key),
		[`2:${ENDS}:last`],
	);
	assert.match(dueWarnings([{ account: 2, ends: ENDS, days_left: -0.2 }], new Set())[0]?.text ?? "", /ended/);
});

test("login lines: one per account, with the end date or the problem", () => {
	const text = loginLines([
		{ account: 1, logged_in: true, ends: ENDS, days_left: 1.6 },
		{ account: 2, logged_in: false },
		{ account: 3, error: "no answer" },
	]);
	assert.match(text, /^Claude 1: login ends .* \(1\.6 days\)$/m);
	assert.match(text, /^Claude 2: not logged in$/m);
	assert.match(text, /^Claude 3: no answer$/m);
});
