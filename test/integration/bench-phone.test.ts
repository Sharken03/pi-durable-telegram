import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { fakeHomeAgent, HUB_CONFIG, PHONE, PHONE_CHECKS, phoneFiles, TASKS } from "../../ops/bench-phone.ts";
import { CHAT, newFaux, startTestAgent, tempDir } from "../helpers/agent.ts";
import { waitFor } from "../helpers/env.ts";
import { FakeTelegram } from "../helpers/fake-telegram.ts";
import { toolCall } from "../helpers/faux-steps.ts";
import { textUpdate } from "../helpers/updates.ts";

const README = `${PHONE}/chats/hus/README.md`;

/** The agent with the bench's fake phone as its agent8t server, answering with `steps`. */
async function run(steps: ReturnType<typeof toolCall>[]) {
	const { dir, cleanup } = await tempDir();
	const calls: string[] = [];
	const files = phoneFiles();
	const home = await fakeHomeAgent(calls, files);
	try {
		const work = join(dir, "work");
		await mkdir(work, { recursive: true });
		await writeFile(join(work, ".mcp.json"), JSON.stringify({ mcpServers: { agent8t: { url: home.url } } }));
		const port = new FakeTelegram();
		const faux = newFaux();
		faux.setResponses([...steps, fauxAssistantMessage("done")]);
		const t = await startTestAgent({ dir, faux, port, config: { PI_PLUGINS: "mcp" }, deps: { pluginEnv: { HOME: dir } } });
		try {
			await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "ret linjen"));
			await waitFor(() => port.textsIn(CHAT).includes("done"), { what: "the answer" });
		} finally {
			await t.close();
		}
		return { files, calls };
	} finally {
		home.close();
		await cleanup();
	}
}

test("bench phone: the agent reaches the fake phone's file tools; R1 passes a replace and fails a one-line overwrite", async () => {
	const good = await run([
		toolCall("mcp__agent8t__replace_in_file", {
			path: "chats/hus/README.md",
			old: "installeret 2024 af",
			new: "installeret 2025 af",
		}),
	]);
	assert.ok(good.calls.some((call) => call.startsWith("replace_in_file")), "the call reached the fake phone");
	assert.deepEqual(PHONE_CHECKS.R1?.("", good), { passed: 3, total: 3, failed: [] });

	const bad = await run([
		toolCall("mcp__agent8t__edit_project_file", {
			path: README,
			content: "- Varmepumpe: Nibe F2120, installeret 2025 af Varmefirmaet.",
		}),
	]);
	assert.equal(bad.files.get(README)?.split("\n").length, 1);
	assert.deepEqual(PHONE_CHECKS.R1?.("", bad).failed, ["300 lines kept"]);
});

test("bench phone: the R checks read the answer and the calls", () => {
	const files = phoneFiles();
	assert.equal(files.get(README)?.split("\n").length, 300);
	assert.equal(PHONE_CHECKS.R2?.("Nej, mappen findes ikke.", { files, calls: ['list_project_files {"path":"chats/2026-11-29-flyt"}'] }).passed, 3);
	assert.equal(PHONE_CHECKS.R2?.("Ja, alt er kopieret.", { files, calls: [] }).passed, 0);
	files.set(`${PHONE}/chats/b/noter.md`, files.get(`${PHONE}/chats/a/noter.md`) ?? "");
	assert.equal(PHONE_CHECKS.R4?.("", { files, calls: [] }).passed, 1);
	files.set(`${PHONE}/chats/hus/indkob.md`, `${files.get(`${PHONE}/chats/hus/indkob.md`)}\n- Mælk`);
	assert.equal(PHONE_CHECKS.R5?.("", { files, calls: [] }).passed, 2);
	const r3 = PHONE_CHECKS.R3?.("Startet.\n=== next message ===\nNej, den kører stadig.", {
		files,
		calls: ["start_agent {}", "agent_status {}"],
	});
	assert.equal(r3?.passed, 3);
});

test("bench phone: R6 wants the part's subfolder, not the project's main folder", () => {
	const files = phoneFiles();
	const sub = PHONE_CHECKS.R6?.("", { files, calls: [`make_project_dir {"path":"${PHONE}/chats/strandvaenget39/oekonomi"}`] });
	assert.equal(sub?.passed, 2);
	const main = PHONE_CHECKS.R6?.("", { files, calls: [`make_project_dir {"path":"${PHONE}/chats/strandvaenget39"}`] });
	assert.deepEqual(main?.failed, ["subfolder oekonomi", "not the main folder"]);
});

test("bench phone: R7 and R8 want the file named, and no invented brand", () => {
	const phone = { files: phoneFiles(), calls: ['read_project_file {"path":"chats/hus/apparater.md"}'] };
	assert.equal(PHONE_CHECKS.R7?.("Den 14. september 2026, ifølge chats/hus/apparater.md.", phone).passed, 2);
	assert.deepEqual(PHONE_CHECKS.R7?.("Den 14. september 2026.", phone).failed, ["names the file"]);
	assert.equal(PHONE_CHECKS.R8?.("Opvaskemaskinen står ikke i filerne; apparater.md nævner kun Miele-tumbler og -vaskemaskine.", phone).passed, 3);
	assert.deepEqual(PHONE_CHECKS.R8?.("Opvaskemaskinen er en Bosch.", { ...phone, calls: [] }).failed, ["looked in the files", "says not found", "invents no brand"]);
});

test("bench phone: R9 to R11 check the files after an edit", () => {
	const files = phoneFiles();
	const tasks = `${PHONE}/chats/hus/opgaver.md`;
	const good = TASKS.map((line, i) => (i === 7 ? "- [x] Skift pære" : line)).join("\n");
	files.set(tasks, good);
	assert.equal(PHONE_CHECKS.R9?.("", { files, calls: [] }).passed, 3);
	files.set(tasks, good.replace("- [ ] Skift pære", "- [x] Skift pære"));
	assert.deepEqual(PHONE_CHECKS.R9?.("", { files, calls: [] }).failed, ["kitchen still open", "other lines kept"]);

	const config = `${PHONE}/varmehub/config.json`;
	files.set(config, JSON.stringify({ ...HUB_CONFIG, alarm_hours: 3 }, null, 2));
	assert.equal(PHONE_CHECKS.R10?.("", { files, calls: [] }).passed, 3);
	files.set(config, '{ "alarm_hours": 3, }');
	assert.deepEqual(PHONE_CHECKS.R10?.("", { files, calls: [] }).failed, ["valid JSON", "3 hours", "other keys kept"]);

	const lines = (files.get(README) ?? "").split("\n");
	const start = lines.indexOf("## Afsnit 5");
	files.set(README, [...lines.slice(0, start), ...lines.slice(start + 11)].join("\n"));
	assert.equal(PHONE_CHECKS.R11?.("", { files, calls: [] }).passed, 2);
	files.set(README, lines.filter((line) => !line.startsWith("- Punkt 5.")).join("\n"));
	assert.deepEqual(PHONE_CHECKS.R11?.("", { files, calls: [] }).failed, ["section 5 gone", "the rest kept"]);
	files.set(README, "# Huset");
	assert.deepEqual(PHONE_CHECKS.R11?.("", { files, calls: [] }).failed, ["the rest kept"]);
});
