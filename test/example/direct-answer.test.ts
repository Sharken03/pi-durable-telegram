import assert from "node:assert/strict";
import { test } from "node:test";
import { trouble } from "../../src/plugins/workers/direct-answer.ts";

test("trouble: a stalled turn is named a worker, not Claude Code", () => {
	const text = trouble("stalled");
	assert.match(text ?? "", /stopped answering/);
	assert.match(text ?? "", /session is kept/);
	assert.doesNotMatch(text ?? "", /Claude Code/, "any backend can stall: pi, agy or claude");
});

test("trouble: another status names the worker and the status", () => {
	assert.equal(trouble("failed"), "⚠️ The worker ended with status failed.");
	assert.equal(trouble("timeout"), "⚠️ The worker ended with status timeout.");
});

test("trouble: a normal end has no notice", () => {
	for (const status of [undefined, "idle", "done", "running"]) assert.equal(trouble(status), undefined);
});
