import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { FILES_DATA } from "../../src/channel/commands/files.ts";
import type { WorkerClient } from "../../src/plugins/workers/rpc.ts";
import { setWorkerClient } from "../../src/plugins/workers/task.ts";
import { CHAT, newFaux, startTestAgent, tempDir } from "../helpers/agent.ts";
import { waitFor } from "../helpers/env.ts";
import { FakeTelegram } from "../helpers/fake-telegram.ts";
import { callbackUpdate, textUpdate } from "../helpers/updates.ts";

const PHONE = "/data/data/com.termux/files/home/projekter";
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	setWorkerClient(undefined);
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** The phone's file and git tools over a small tree: hub/ is a repo with src/main.ts and README.md. */
function fakePhone(calls: string[], noLog = false): WorkerClient {
	const tree: Record<string, { name: string; type: string }[]> = {
		[PHONE]: [
			{ name: "notes.md", type: "file" },
			{ name: "hub", type: "dir" },
		],
		[`${PHONE}/hub`]: [
			{ name: "README.md", type: "file" },
			{ name: "src", type: "dir" },
		],
		[`${PHONE}/hub/src`]: [{ name: "main.ts", type: "file" }],
	};
	const answer = (name: string, args: Record<string, unknown>): unknown => {
		calls.push(`${name} ${String(args.path ?? args.repo ?? "")}`);
		if (name === "list_project_files") {
			const found = tree[String(args.path)];
			if (found === undefined) throw new Error(`not a directory: ${String(args.path)}`);
			return { result: found };
		}
		if (name === "read_project_lines") return { total_lines: 2, text: "const a = 1;\nconsole.log(a);" };
		if (name === "read_project_file") return "const a = 1;\nconsole.log(a);\n";
		if (name === "git_status") {
			if (!String(args.repo).startsWith(`${PHONE}/hub`) || String(args.repo) !== `${PHONE}/hub`)
				throw new Error("not the top of a git repo");
			return { status: "## mvp...origin/mvp [ahead 1]\n M src/main.ts" };
		}
		if (name === "git_log") {
			if (noLog) throw new Error("Authorization failed for tool 'git_log': not found or not authorized");
			return { log: "abc1234 2026-11-29 U: Hub: add main" };
		}
		if (name === "git_diff") return { diff: "diff --git a/src/main.ts b/src/main.ts\n+console.log(a);\n" };
		throw new Error(`unknown tool ${name}`);
	};
	return {
		call: async (name, args) => {
			const value = answer(name, args);
			return typeof value === "string" ? value : JSON.stringify(value);
		},
		json: async <T>(name: string, args: Record<string, unknown>) => answer(name, args) as T,
	};
}

async function setup(noLog = false) {
	const { dir, cleanup } = await tempDir();
	const port = new FakeTelegram();
	const t = await startTestAgent({ dir, faux: newFaux(), port, config: { PI_PHONE_PROJECTS: PHONE } });
	cleanups.push(cleanup, () => t.close());
	const calls: string[] = [];
	setWorkerClient(fakePhone(calls, noLog));
	return { t, port, calls };
}

function buttonsOf(port: FakeTelegram, id: number): string[] {
	return (port.created(CHAT).find((m) => m.id === id)?.buttons ?? []).flat().map((b) => `${b.text}=${b.data}`);
}

function messageOf(port: FakeTelegram, id: number) {
	return port.created(CHAT).find((m) => m.id === id);
}

test("/files: folders first as buttons; a folder opens in the same message, a file shows its start, Up goes back", async () => {
	const { t, port } = await setup();
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/files"));
	const shown = await waitFor(() => port.created(CHAT).find((m) => m.replyTo === 1), { what: "the files message" });
	assert.match(shown.text, /^📁 `projekter` · 2 items$/);
	assert.deepEqual(buttonsOf(port, shown.id), [`📁 hub=${FILES_DATA}o:0`, `📄 notes.md=${FILES_DATA}o:1`, `🔀 Git=${FILES_DATA}g`]);

	await t.agent.channel.handleUpdate(callbackUpdate(CHAT, shown.id, `${FILES_DATA}o:0`));
	await waitFor(() => messageOf(port, shown.id)?.text.startsWith("📁 `projekter/hub`"), { what: "the hub folder" });
	assert.deepEqual(buttonsOf(port, shown.id).slice(0, 3), [`📁 src=${FILES_DATA}o:0`, `📄 README.md=${FILES_DATA}o:1`, `⬆ Up=${FILES_DATA}u`]);

	await t.agent.channel.handleUpdate(callbackUpdate(CHAT, shown.id, `${FILES_DATA}o:0`));
	await waitFor(() => messageOf(port, shown.id)?.text.startsWith("📁 `projekter/hub/src`"), { what: "the src folder" });
	await t.agent.channel.handleUpdate(callbackUpdate(CHAT, shown.id, `${FILES_DATA}o:0`));
	await waitFor(() => messageOf(port, shown.id)?.text.startsWith("📄 `projekter/hub/src/main.ts` · 2 lines"), { what: "the file" });
	assert.match(messageOf(port, shown.id)?.text ?? "", /```ts\nconst a = 1;\nconsole\.log\(a\);\n```/);

	await t.agent.channel.handleUpdate(callbackUpdate(CHAT, shown.id, `${FILES_DATA}s`));
	await waitFor(() => port.documentsIn(CHAT).length === 1, { what: "the whole file" });
	assert.equal(port.documentsIn(CHAT)[0]?.fileName, "main.ts");

	await t.agent.channel.handleUpdate(callbackUpdate(CHAT, shown.id, `${FILES_DATA}u`));
	await waitFor(() => messageOf(port, shown.id)?.text.startsWith("📁 `projekter/hub/src`"), { what: "back to src" });
	await t.agent.channel.handleUpdate(callbackUpdate(CHAT, shown.id, `${FILES_DATA}u`));
	await waitFor(() => messageOf(port, shown.id)?.text.startsWith("📁 `projekter/hub` "), { what: "up to hub" });
});

test("/git: finds the repo above the folder, shows branch, changes and commits, and sends the diff as a file", async () => {
	const { t, port } = await setup();
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/files hub/src"));
	const shown = await waitFor(() => port.created(CHAT).find((m) => m.replyTo === 1), { what: "the files message" });
	await t.agent.channel.handleUpdate(callbackUpdate(CHAT, shown.id, `${FILES_DATA}g`));
	await waitFor(() => messageOf(port, shown.id)?.text.startsWith("🔀 `projekter/hub` · `mvp...origin/mvp [ahead 1]`"), {
		what: "the git view",
	});
	const text = messageOf(port, shown.id)?.text ?? "";
	assert.match(text, / M src\/main\.ts/);
	assert.match(text, /abc1234 2026-11-29 U: Hub: add main/);
	await t.agent.channel.handleUpdate(callbackUpdate(CHAT, shown.id, `${FILES_DATA}x`));
	await waitFor(() => port.documentsIn(CHAT).length === 1, { what: "the diff" });
	assert.equal(port.documentsIn(CHAT)[0]?.fileName, "hub.diff");

	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "/git"));
	const root = await waitFor(() => port.created(CHAT).find((m) => m.replyTo === 2), { what: "the /git answer" });
	assert.equal(root.text, "🔀 `projekter` is not in a git repo.", "the projects root is not a repo");
});

test("/files: a path outside the project is refused, and a missing phone says why", async () => {
	const { t, port } = await setup();
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/files ../../etc"));
	const refused = await waitFor(() => port.created(CHAT).find((m) => m.replyTo === 1), { what: "the refusal" });
	assert.match(refused.text, /Only directories inside .* can be a project/);
	setWorkerClient(undefined);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "/files"));
	const missing = await waitFor(() => port.created(CHAT).find((m) => m.replyTo === 2), { what: "the phone problem" });
	assert.match(missing.text, /the phone cannot be reached: the workers plugin is off/);
});

test("/files: a project folder that is missing on the phone shows the nearest folder above it, with a note", async () => {
	const { t, port } = await setup();
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/files hub/gone/deeper"));
	const shown = await waitFor(() => port.created(CHAT).find((m) => m.replyTo === 1), { what: "the files message" });
	assert.equal(
		shown.text,
		"⚠ `projekter/hub/gone/deeper` does not exist on the phone. Showing the nearest folder above it.\n📁 `projekter/hub` · 2 items",
	);
	assert.ok(buttonsOf(port, shown.id).includes(`⬆ Up=${FILES_DATA}u`), "Up reaches the projects root");
});

test("/git: without git_log on the phone it still shows the branch and the changes", async () => {
	const { t, port } = await setup(true);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/files hub"));
	const shown = await waitFor(() => port.created(CHAT).find((m) => m.replyTo === 1), { what: "the files message" });
	await t.agent.channel.handleUpdate(callbackUpdate(CHAT, shown.id, `${FILES_DATA}g`));
	await waitFor(() => messageOf(port, shown.id)?.text.startsWith("🔀"), { what: "the git view" });
	const text = messageOf(port, shown.id)?.text ?? "";
	assert.match(text, / M src\/main\.ts/);
	assert.match(text, /\(not shown: Authorization failed for tool 'git_log'/);
});
