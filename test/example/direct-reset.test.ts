import assert from "node:assert/strict";
import { test } from "node:test";
import { appendTurn, type DirectTurn, withCarry, withoutCarry, withReset } from "../../src/channel/direct-carry.ts";
import { IDLE_RESET_MS, idleReset, RESET_MIN_CONTEXT } from "../../src/channel/direct.ts";
import type { DirectMode } from "../../src/channel/docs.ts";

const NOW = 1_800_000_000_000;
const base: DirectMode = { model: "claude/opus", effort: "high", worker: "w1", session: "abcdef12-3456", reset: true };

test("idle reset: only after the pause and above the context limit, never while work runs", () => {
	const idle = { last_used_s: IDLE_RESET_MS / 1000 + 60, usage: { used: 120_000 }, turn_active: false, background: 0 };
	assert.deepEqual(idleReset(base, idle, NOW), { idleMin: 61, context: 120_000 });
	assert.equal(idleReset(base, { ...idle, last_used_s: 59 * 60 }, NOW), undefined, "a short pause keeps the session");
	assert.equal(idleReset(base, { ...idle, usage: { used: RESET_MIN_CONTEXT } }, NOW), undefined, "a small context keeps it");
	assert.equal(idleReset(base, { ...idle, turn_active: true }, NOW), undefined, "a running turn keeps it");
	assert.equal(idleReset(base, { ...idle, background: 1 }, NOW), undefined, "a background job keeps it");
	assert.equal(idleReset({ ...base, session: undefined }, idle, NOW), undefined, "no session, nothing to reset");
	assert.equal(idleReset({ ...base, app: true }, idle, NOW), undefined, "a session in the Claude app is left alone");
	const { reset: _reset, ...kept } = base;
	assert.equal(idleReset(kept, idle, NOW), undefined, "without /direct keep off the session keeps its context");
});

test("idle reset: the stored turn end and context when the phone no longer knows the worker", () => {
	const stored = { ...base, lastTurnAt: NOW - 2 * IDLE_RESET_MS, context: 90_000 };
	assert.deepEqual(idleReset(stored, undefined, NOW), { idleMin: 120, context: 90_000 });
	assert.equal(idleReset({ ...base, context: 90_000 }, undefined, NOW), undefined, "no turn end known: no reset");
	assert.equal(idleReset({ ...base, lastTurnAt: NOW - 2 * IDLE_RESET_MS }, undefined, NOW), undefined, "no context known");
	// The phone's numbers win over the stored ones.
	assert.equal(idleReset(stored, { last_used_s: 10, usage: { used: 90_000 } }, NOW), undefined);
	assert.equal(idleReset(stored, { last_used_s: 7200, usage: { used: 1000 } }, NOW), undefined);
	// A phone without usage (null) falls back to the stored context.
	assert.deepEqual(idleReset(stored, { last_used_s: 7200, usage: null }, NOW), { idleMin: 120, context: 90_000 });
});

test("reset block: the old session, how to read it, the last four turns, then the message; the log strips it", () => {
	const direct: { log?: DirectTurn[] } = {};
	for (const n of [1, 2, 3, 4, 5]) appendTurn(direct, `q${n}`, `a${n}`);
	const log = direct.log;
	const text = withReset({ session: "abcdef12-3456", idleMin: 75, context: 123_456 }, log, "Hej igen");
	assert.ok(text.startsWith("[New Claude Code session. This topic's previous session (abcdef12-3456) was idle for 75 min with 123k"));
	assert.ok(text.includes("`turns read abcdef12`"));
	assert.ok(!text.includes("q1") && text.includes("User: q2\nYou: a2") && text.includes("User: q5\nYou: a5"));
	assert.ok(text.endsWith("[The user's new message:]\nHej igen"));
	assert.equal(withoutCarry(text), "Hej igen");
	assert.equal(withoutCarry(withReset({ session: "s", idleMin: 61, context: 50_000 }, log, withCarry(["User: x"], "Hej"))), "Hej");
	const fresh: { log?: DirectTurn[] } = {};
	appendTurn(fresh, text, "svar");
	assert.deepEqual(fresh.log, [{ q: "Hej igen", a: "svar" }]);
});
