import assert from "node:assert/strict";
import { test } from "node:test";
import { switchNote, usedUp } from "../../src/plugins/workers/task.ts";

test("used up: Claude Code's refusals for the 5-hour and the weekly window, not a long answer", () => {
	assert.ok(usedUp("You've hit your 5-hour limit · resets 3:10pm (Europe/Copenhagen)"));
	assert.ok(usedUp("You've hit your weekly limit · resets Nov 29, 12am"));
	assert.ok(usedUp("You've hit your limit · resets 3pm"));
	assert.ok(usedUp("out of usage credits"));
	assert.ok(!usedUp(`${"The heating report. ".repeat(30)}You've hit your 5-hour limit`));
});

test("switch note: only for a move during this watch, with both account names", () => {
	const entry = { worker: "w1", task: "t", cwd: "/x", model: "claude2/opus", started: 1_000_000, direct: true };
	const status = { switched: "claude2/opus → claude/opus: You've hit your 5-hour limit", switched_at: 1_001 };
	assert.equal(
		switchNote(status, entry),
		"↪ Claude account 2 was used up; account 1 went on in the same conversation.",
	);
	assert.equal(switchNote({ ...status, switched_at: 999 }, entry), undefined, "an older move is not said again");
	assert.equal(switchNote({}, entry), undefined);
});
