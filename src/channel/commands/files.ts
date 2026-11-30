import { basename, dirname, join, relative } from "node:path";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Conversation } from "@earendil-works/pi-durable";
import { phoneClient } from "../../plugins/workers/task.ts";
import { TelegramApiError, telegramErrorSummary } from "../../telegram/errors.ts";
import type { InlineButton } from "../../telegram/port.ts";
import { ChatSettings, FileViews, type FileView, rememberFileView } from "../docs.ts";
import { recordKey } from "../intake.ts";
import { type ChannelRuntime, type MessageScope, reply } from "../scope.ts";
import { resolveProject } from "./project.ts";

/** Buttons of a `/files` or `/git` message: this prefix, then what the tap does. */
export const FILES_DATA = "ork:fs:";
/** Entries one page of a directory shows, two buttons a row. */
const PAGE = 20;
/** Lines of a file the message shows; the whole file comes as a document from its button. */
const FILE_LINES = 80;
/** Characters of a file the message shows; Telegram allows 4096 in all. */
const FILE_CHARS = 3200;
const LOG_LINES = 8;
const STATUS_LINES = 15;

type Entry = { readonly name: string; readonly type: string };
type Tap = { chatId: number; messageId: number; queryId: string; data: string; threadId?: number };
type Screen = { readonly text: string; readonly buttons: InlineButton[][] };

/** Where this topic's files are: its project, else the phone's projects root. */
async function rootOf(rt: ChannelRuntime, conversation: Conversation): Promise<string> {
	return (await rt.harness.snapshot(ChatSettings, conversation.id, BG))?.project ?? rt.phoneProjects;
}

/** A path for the message: relative to the root, with the root's own name first. */
function shown(root: string, path: string): string {
	const rel = relative(root, path);
	return rel === "" ? basename(root) : `${basename(root)}/${rel}`;
}

/** No fence of the file closes the message's own code block. */
function fenced(text: string, lang = ""): string {
	return `\`\`\`${lang}\n${text.replaceAll("```", "``​`")}\n\`\`\``;
}

function code(text: string): string {
	return `\`${text.replaceAll("`", "'")}\``;
}

function reason(error: unknown): string {
	return (error instanceof Error ? error.message : String(error)).split("\n")[0]?.slice(0, 300) ?? "";
}

/** The entries of `dir` on the phone, directories first. */
async function list(dir: string): Promise<Entry[]> {
	const client = phoneClient();
	if (client === undefined) throw new Error("the phone cannot be reached: the workers plugin is off");
	const answer = await client.json<unknown>("list_project_files", { path: dir });
	const raw = Array.isArray(answer) ? answer : (answer as { result?: unknown }).result;
	const entries = (Array.isArray(raw) ? raw : []).filter(
		(each): each is Entry => typeof each?.name === "string" && typeof each?.type === "string",
	);
	return [...entries.filter((each) => each.type === "dir"), ...entries.filter((each) => each.type !== "dir")];
}

/** One page of a directory: a button per entry, then the way up, the pages and git. */
export function dirScreen(view: FileView): Screen {
	const pages = Math.max(1, Math.ceil(view.entries.length / PAGE));
	const page = Math.min(view.page, pages - 1);
	const start = page * PAGE;
	const buttons: InlineButton[][] = [];
	const slice = view.entries.slice(start, start + PAGE);
	for (let i = 0; i < slice.length; i += 2)
		buttons.push(
			slice.slice(i, i + 2).map((entry, j) => ({
				text: `${entry.d ? "📁" : "📄"} ${entry.n}`.slice(0, 60),
				data: `${FILES_DATA}o:${start + i + j}`,
			})),
		);
	const nav: InlineButton[] = [];
	if (view.dir !== view.root) nav.push({ text: "⬆ Up", data: `${FILES_DATA}u` });
	if (page > 0) nav.push({ text: "◀", data: `${FILES_DATA}p:${page - 1}` });
	if (page < pages - 1) nav.push({ text: "▶", data: `${FILES_DATA}p:${page + 1}` });
	nav.push({ text: "🔀 Git", data: `${FILES_DATA}g` });
	buttons.push(nav);
	const count = view.entries.length === 0 ? "empty" : `${view.entries.length} items`;
	const pageNote = pages > 1 ? ` · page ${page + 1}/${pages}` : "";
	return { text: `📁 ${code(shown(view.root, view.dir))} · ${count}${pageNote}`, buttons };
}

/** The start of a file, with the way back and a button that sends the whole file. */
async function fileScreen(view: FileView, path: string): Promise<Screen> {
	const client = phoneClient();
	if (client === undefined) throw new Error("the phone cannot be reached: the workers plugin is off");
	const read = await client.json<{ total_lines?: number; text?: string }>("read_project_lines", {
		path,
		start_line: 1,
		max_lines: FILE_LINES,
	});
	const total = read.total_lines ?? 0;
	let text = read.text ?? "";
	const cut = text.length > FILE_CHARS;
	if (cut) text = `${text.slice(0, FILE_CHARS)}…`;
	const lines = total <= FILE_LINES && !cut ? `${total} lines` : `start of ${total} lines`;
	const ext = /\.([a-z0-9]{1,8})$/i.exec(path)?.[1] ?? "";
	return {
		text: `📄 ${code(shown(view.root, path))} · ${lines}\n${fenced(text === "" ? "(empty)" : text, ext)}`,
		buttons: [
			[
				{ text: "⬅ Back", data: `${FILES_DATA}u` },
				{ text: "📎 Whole file", data: `${FILES_DATA}s` },
			],
		],
	};
}

/** The git repo `dir` is in: `dir` or the nearest directory above it, inside the root. */
async function repoOf(view: FileView): Promise<{ repo: string; status: string } | undefined> {
	const client = phoneClient();
	if (client === undefined) throw new Error("the phone cannot be reached: the workers plugin is off");
	for (let dir = view.dir; ; dir = dirname(dir)) {
		const status = await client
			.json<{ status?: string }>("git_status", { repo: dir })
			.then((answer) => answer.status ?? "")
			.catch(() => undefined);
		if (status !== undefined) return { repo: dir, status };
		if (dir === view.root || relative(view.root, dir).startsWith("..") || dirname(dir) === dir) return undefined;
	}
}

/** Branch, changed files and the last commits of the repo, with a button for the diff of the changes. */
async function gitScreen(view: FileView): Promise<Screen & { repo?: string }> {
	const back = { text: "📁 Files", data: `${FILES_DATA}f` };
	const found = await repoOf(view);
	if (found === undefined)
		return { text: `🔀 ${code(shown(view.root, view.dir))} is not in a git repo.`, buttons: [[back]] };
	const client = phoneClient();
	// The commits are extra: a phone that does not allow git_log still shows the branch and the changes.
	const log = await client
		?.json<{ log?: string }>("git_log", { repo: found.repo, limit: LOG_LINES })
		.then((answer) => (answer.log ?? "").trim() || "(none)")
		.catch((error: unknown) => `(not shown: ${reason(error)})`);
	const [branch = "", ...changed] = found.status.split("\n").filter((line) => line.trim() !== "");
	const changes =
		changed.length === 0
			? "No changes."
			: fenced(
					[...changed.slice(0, STATUS_LINES), ...(changed.length > STATUS_LINES ? [`… +${changed.length - STATUS_LINES}`] : [])].join(
						"\n",
					),
				);
	const text = [
		`🔀 ${code(shown(view.root, found.repo))} · ${code(branch.replace(/^## /, ""))}`,
		changes,
		"Last commits:",
		fenced(log ?? "(none)"),
	].join("\n");
	const buttons = [[...(changed.length > 0 ? [{ text: "📎 Diff", data: `${FILES_DATA}x` }] : []), back]];
	return { text, buttons, repo: found.repo };
}

async function send(scope: MessageScope, screen: Screen): Promise<number | undefined> {
	try {
		return await scope.rt.port.sendMessage(scope.chatId, screen.text, {
			rich: true,
			silent: true,
			replyTo: scope.messageId,
			buttons: screen.buttons,
			...(scope.threadId === undefined ? {} : { threadId: scope.threadId }),
		});
	} catch (error) {
		scope.rt.log.warn("files_send_failed", { chat: scope.chatId, ...telegramErrorSummary(error) });
		return undefined;
	}
}

async function keep(conversation: Conversation, messageId: number, view: FileView): Promise<void> {
	await conversation.commit(async (tx) => rememberFileView(await tx.doc(FileViews, conversation.id), messageId, view), BG);
}

/** `/files [path]`: the topic's project directory (or `path` inside it) as buttons; a tap opens a folder or a file. */
export async function runFiles(scope: MessageScope, args: string): Promise<void> {
	if (!(await recordKey(scope.conversation, scope.key, BG, scope.updateId))) return;
	const root = await rootOf(scope.rt, scope.conversation);
	const wanted = args.trim();
	const target = wanted === "" ? { path: root } : resolveProject(root, wanted);
	if (target.problem !== undefined || target.path === undefined)
		return reply(scope, target.problem ?? `Only paths inside ${root} can be shown.`);
	try {
		const found = await nearest(target.path, scope.rt.phoneProjects);
		// A missing directory shows the nearest one above it, inside the projects root, so Up reaches the rest.
		const view: FileView = {
			root: found.dir === target.path ? root : scope.rt.phoneProjects,
			dir: found.dir,
			page: 0,
			entries: found.entries.map((each) => ({ n: each.name, d: each.type === "dir" })),
		};
		const screen = dirScreen(view);
		const note = `⚠ ${code(shown(scope.rt.phoneProjects, target.path))} does not exist on the phone. Showing the nearest folder above it.`;
		const id = await send(scope, found.dir === target.path ? screen : { ...screen, text: `${note}\n${screen.text}` });
		if (id !== undefined) await keep(scope.conversation, id, view);
	} catch (error) {
		await reply(scope, `Could not list ${target.path}: ${reason(error)}`);
	}
}

/** `dir` and its entries, or, when it is not there, the nearest directory above it that is, up to `top`. */
async function nearest(dir: string, top: string): Promise<{ dir: string; entries: Entry[] }> {
	for (let at = dir; ; at = dirname(at)) {
		try {
			return { dir: at, entries: await list(at) };
		} catch (error) {
			const missing = /not a directory|no such|does not exist/i.test(reason(error));
			if (!missing || at === top || relative(top, at).startsWith("..") || dirname(at) === at) throw error;
		}
	}
}

/** `/git`: branch, changes and the last commits of the topic's project. */
export async function runGit(scope: MessageScope): Promise<void> {
	if (!(await recordKey(scope.conversation, scope.key, BG, scope.updateId))) return;
	const root = await rootOf(scope.rt, scope.conversation);
	const view: FileView = { root, dir: root, page: 0, entries: [] };
	try {
		const screen = await gitScreen(view);
		const id = await send(scope, screen);
		if (id !== undefined) await keep(scope.conversation, id, { ...view, ...(screen.repo === undefined ? {} : { repo: screen.repo }), git: true });
	} catch (error) {
		await reply(scope, `Could not read git in ${root}: ${reason(error)}`);
	}
}

async function edit(rt: ChannelRuntime, tap: Tap, screen: Screen): Promise<void> {
	try {
		await rt.port.editMessageText(tap.chatId, tap.messageId, screen.text, { rich: true, buttons: screen.buttons });
	} catch (error) {
		if (error instanceof TelegramApiError && /not modified/i.test(error.description)) return;
		rt.log.warn("files_edit_failed", { chat: tap.chatId, message: tap.messageId, ...telegramErrorSummary(error) });
	}
}

async function sendText(rt: ChannelRuntime, tap: Tap, fileName: string, text: string): Promise<void> {
	await rt.port.sendTextDocument(tap.chatId, fileName, text, {
		replyTo: tap.messageId,
		silent: true,
		...(tap.threadId === undefined ? {} : { threadId: tap.threadId }),
	});
}

/**
 * A tap on a button of a `/files` or `/git` message: open a folder or a file, go up or back, turn a page, show git, or
 * send the file or the diff as a document. Each callback query acts once; the message shows the new view.
 */
export async function handleFilesTap(rt: ChannelRuntime, conversation: Conversation, tap: Tap): Promise<void> {
	if (!(await recordKey(conversation, `tg:${tap.chatId}:cq:${tap.queryId}`, BG))) return;
	const view = (await rt.harness.snapshot(FileViews, conversation.id, BG))?.views[String(tap.messageId)];
	const scope = { rt, conversation, chatId: tap.chatId, messageId: tap.messageId, key: tap.data, ...(tap.threadId === undefined ? {} : { threadId: tap.threadId }) };
	if (view === undefined) return reply(scope, "This view is no longer kept. Send /files again.");
	const [op = "", arg = ""] = tap.data.slice(FILES_DATA.length).split(":");
	try {
		let next: FileView = view;
		let screen: Screen;
		if (op === "o") {
			const entry = view.entries[Number(arg)];
			if (entry === undefined) return;
			const path = join(view.dir, entry.n);
			if (entry.d) {
				const entries = await list(path);
				next = { root: view.root, dir: path, page: 0, entries: entries.map((each) => ({ n: each.name, d: each.type === "dir" })) };
				screen = dirScreen(next);
			} else {
				next = { ...view, file: path };
				screen = await fileScreen(view, path);
			}
		} else if (op === "u") {
			if (view.file !== undefined) {
				const { file: _, ...rest } = view;
				next = rest;
			} else {
				const up = view.dir === view.root ? view.root : dirname(view.dir);
				const entries = await list(up);
				next = { root: view.root, dir: up, page: 0, entries: entries.map((each) => ({ n: each.name, d: each.type === "dir" })) };
			}
			screen = dirScreen(next);
		} else if (op === "p") {
			next = { ...view, page: Math.max(0, Number(arg) || 0) };
			screen = dirScreen(next);
		} else if (op === "g") {
			const git = await gitScreen(view);
			const { file: _, ...rest } = view;
			next = { ...rest, git: true, ...(git.repo === undefined ? {} : { repo: git.repo }) };
			screen = git;
		} else if (op === "f") {
			const entries = await list(view.dir);
			next = { root: view.root, dir: view.dir, page: 0, entries: entries.map((each) => ({ n: each.name, d: each.type === "dir" })) };
			screen = dirScreen(next);
		} else if (op === "s" && view.file !== undefined) {
			const text = await phoneClient()?.call("read_project_file", { path: view.file });
			await sendText(rt, tap, basename(view.file), text ?? "");
			return;
		} else if (op === "x" && view.repo !== undefined) {
			const diff = await phoneClient()?.json<{ diff?: string; truncated?: boolean }>("git_diff", { repo: view.repo });
			if ((diff?.diff ?? "").trim() === "") return reply(scope, "No changes to show.");
			await sendText(rt, tap, `${basename(view.repo)}.diff`, diff?.diff ?? "");
			return;
		} else return;
		await keep(conversation, tap.messageId, next);
		await edit(rt, tap, screen);
	} catch (error) {
		rt.log.info("files_tap_failed", { chat: tap.chatId, message: tap.messageId, op });
		await reply(scope, `The phone said: ${reason(error)}`);
	}
}
