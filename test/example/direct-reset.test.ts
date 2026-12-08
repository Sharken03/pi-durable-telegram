import assert from "node:assert/strict";
import { test } from "node:test";
import { appendTurn, type DirectTurn, withCarry, withoutCarry } from "../../src/channel/direct-carry.ts";
import { IDLE_RESET_MS, ROTATE_MARGIN, ROTATE_MAX, rotation, seedPays } from "../../src/channel/direct.ts";
import type { DirectMode } from "../../src/channel/docs.ts";
import { buildSeed, withSeed } from "../../src/channel/seed.ts";

const NOW = 1_800_000_000_000;
const base: DirectMode = { model: "claude/opus", effort: "high", worker: "w1", session: "abcdef12-3456" };

test("rotation: a cold cache after the pause or a new effort, or a large context; never while work runs", () => {
	const idle = { last_used_s: IDLE_RESET_MS / 1000 + 60, usage: { used: 120_000 }, turn_active: false, background: 0 };
	assert.deepEqual(rotation(base, idle, NOW), { why: "was idle for 61 min with 120k tokens of context", context: 120_000, cold: true });
	assert.equal(rotation(base, { ...idle, last_used_s: 59 * 60 }, NOW), undefined, "a short pause keeps the session");
	assert.deepEqual(rotation({ ...base, cold: true }, { ...idle, last_used_s: 60 }, NOW), {
		why: "had 120k tokens of context at another effort level",
		context: 120_000,
		cold: true,
	});
	const large = { ...idle, last_used_s: 60, usage: { used: ROTATE_MAX + 1 } };
	assert.deepEqual(rotation(base, large, NOW), { why: "had grown to 200k tokens of context", context: ROTATE_MAX + 1, cold: false });
	assert.equal(rotation(base, { ...idle, turn_active: true }, NOW), undefined, "a running turn keeps it");
	assert.equal(rotation(base, { ...idle, background: 1 }, NOW), undefined, "a background job keeps it");
	assert.equal(rotation({ ...base, session: undefined }, idle, NOW), undefined, "no session, nothing to start over");
	assert.equal(rotation({ ...base, app: true }, idle, NOW), undefined, "a session in the Claude app is left alone");
	assert.equal(rotation({ ...base, keep: true }, large, NOW), undefined, "/direct keep on keeps the context");
	assert.ok(rotation({ ...base, reset: true }, idle, NOW) !== undefined, "the old keep off changes nothing");
});

test("rotation: the stored turn end and context when the phone no longer knows the worker", () => {
	const stored = { ...base, lastTurnAt: NOW - 2 * IDLE_RESET_MS, context: 90_000 };
	assert.equal(rotation(stored, undefined, NOW)?.why, "was idle for 120 min with 90k tokens of context");
	assert.equal(rotation({ ...base, context: 90_000 }, undefined, NOW), undefined, "no turn end known: the session goes on");
	assert.equal(rotation({ ...base, lastTurnAt: NOW - 2 * IDLE_RESET_MS }, undefined, NOW), undefined, "no context known");
	// The phone's numbers win over the stored ones; a phone without usage (null) falls back to the stored context.
	assert.equal(rotation(stored, { last_used_s: 10, usage: { used: 90_000 } }, NOW), undefined);
	assert.equal(rotation(stored, { last_used_s: 7200, usage: null }, NOW)?.context, 90_000);
});

test("seedPays: a cold session starts over only when it is larger than the seed and the margin; a large one always", () => {
	const seed = { tokens: 36_000 };
	assert.equal(seedPays({ context: 36_000 + ROTATE_MARGIN, cold: true }, seed), false);
	assert.equal(seedPays({ context: 36_001 + ROTATE_MARGIN, cold: true }, seed), true);
	assert.equal(seedPays({ context: 10_000, cold: false }, seed), true);
});

test("seed block: the reason, the file to read, the lookup, the memory, then the message; the log strips it", () => {
	const seed = buildSeed({ fallback: "Rules:\n- Kun dansk (2026-12-02)" }, [
		{ id: 4, turn: { at: NOW, q: "q1", a: "a1", model: "claude-opus" } },
	]);
	assert.ok(seed !== undefined);
	const text = withSeed(seed, "This topic's previous session (abc) was idle.", "/p/chats/.seeds/3.md", 3, withCarry(["User: x"], "Hej"));
	assert.ok(text.startsWith("[New session for this topic. This topic's previous session (abc) was idle. The bot keeps"));
	assert.match(text, /\nBefore you answer, read \/p\/chats\/\.seeds\/3\.md with your Read tool: the topic's last 1 turns( \(since [^)]*\))?, the newest 1 word for word/);
	assert.match(text, /`pd search <words> --topic 3`/);
	assert.match(text, /\nMemory:\nRules:\n- Kun dansk \(2026-12-02\)\n\[End of the seed\. The user's message:\]\n/);
	assert.equal(withoutCarry(text), "Hej");
	const direct: { log?: DirectTurn[] } = {};
	appendTurn(direct, text, "svar");
	assert.deepEqual(direct.log, [{ q: "Hej", a: "svar" }]);
});
