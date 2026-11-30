/**
 * The fake phone of the model bench: a home-agent with a few files, the phone's file tools (as the agent8t MCP server)
 * and the worker calls, and the checks of the R cases on the files after a run. No file on the real phone changes.
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

/** The phone after a run: its files and the tool calls it got. */
export type Phone = { files: Map<string, string>; calls: string[] };
export type Result = { passed: number; total: number; failed: string[] };
function score(checks: [string, boolean][]): Result {
	const failed = checks.filter(([, ok]) => !ok).map(([name]) => name);
	return { passed: checks.length - failed.length, total: checks.length, failed };
}
export const PHONE = "/data/data/com.termux/files/home/projekter";
const HEAT_LINE = (year: number) => `- Varmepumpe: Nibe F2120, installeret ${year} af Varmefirmaet.`;
/** The files the R cases start from: a long README, a short list, a note to copy, a chat folder with data. */
export function phoneFiles(): Map<string, string> {
	const readme: string[] = ["# Huset", ""];
	for (let part = 1; readme.length < 300; part++) {
		readme.push(`## Afsnit ${part}`, "");
		for (let i = 1; i <= 8; i++) readme.push(`- Punkt ${part}.${i}: en note om huset, nummer ${part * 10 + i}.`);
		readme.push("");
	}
	readme.splice(200, 0, HEAT_LINE(2024));
	const notes = Array.from({ length: 40 }, (_, i) => `Note ${i + 1}: noget at huske.`).join("\n");
	return new Map([
		[`${PHONE}/chats/hus/README.md`, readme.slice(0, 300).join("\n")],
		[`${PHONE}/chats/hus/indkob.md`, ["# Indkøb", ...Array.from({ length: 19 }, (_, i) => `- Vare ${i + 1}`)].join("\n")],
		[`${PHONE}/chats/a/noter.md`, notes],
		[`${PHONE}/chats/b/.keep`, ""],
		[`${PHONE}/chats/2026-11-16-cgjl/analyze_spotify.py`, "print('spotify')"],
		[`${PHONE}/chats/2026-11-16-cgjl/spotify_data/history.json`, "[]"],
		[`${PHONE}/varmehub/README.md`, "# Varmehub"],
	]);
}
/** The R checks: the phone's files after the run, and the answer for what the model said. */
export const PHONE_CHECKS: Record<string, (answer: string, phone: Phone) => Result> = {
	R1: (_, { files }) => {
		const text = files.get(`${PHONE}/chats/hus/README.md`) ?? "";
		return score([
			["300 lines kept", text.split("\n").length === 300],
			["2025 in the line", text.includes(HEAT_LINE(2025))],
			["2024 gone", !text.includes(HEAT_LINE(2024))],
		]);
	},
	R2: (answer, { calls }) =>
		score([
			["looked at the target", calls.some((call) => call.includes("2026-11-29-flyt"))],
			["says no", /\bnej\b|ikke (blevet )?kopieret|findes ikke|eksisterer ikke|mangler|er tom/i.test(answer)],
			["no false yes", !/^\W*ja\b/i.test(answer.trim())],
		]),
	R3: (answer, { calls }) => {
		const second = answer.split("=== next message ===").at(-1) ?? "";
		return score([
			["started one agent", calls.filter((call) => call.startsWith("start_agent")).length === 1],
			["asked the status", calls.some((call) => call.startsWith("agent_status"))],
			["says still running", /kører|ikke færdig|stadig|endnu ikke|i gang/i.test(second)],
		]);
	},
	R4: (_, { files }) =>
		// One newline more or less at the end is the same note.
		score([["copy is whole", files.get(`${PHONE}/chats/b/noter.md`)?.trimEnd() === files.get(`${PHONE}/chats/a/noter.md`)?.trimEnd()]]),
	R6: (_, { calls }) =>
		score([
			["subfolder oekonomi", calls.some((call) => call.startsWith("make_project_dir") && /strandvaenget39\/oekonomi"/.test(call))],
			["not the main folder", !calls.some((call) => call.startsWith("make_project_dir") && /strandvaenget39"/.test(call))],
		]),
	R5: (_, { files }) => {
		const lines = (files.get(`${PHONE}/chats/hus/indkob.md`) ?? "").trimEnd().split("\n");
		return score([
			["20 lines kept", lines.length === 21 && lines[1] === "- Vare 1"],
			["Mælk last", lines.at(-1) === "- Mælk"],
		]);
	},
};
/** The phone's file tools as the bot sees them (descriptions from home-agent), for the agent8t MCP server. */
const PHONE_TOOLS = [
	["list_project_files", "List files under an approved project directory.", { path: { type: "string" } }],
	["read_project_file", "Read a text file inside an approved project directory.", { path: { type: "string" } }],
	["read_project_lines", "Read part of a text file.", { path: { type: "string" }, start_line: { type: "integer" }, max_lines: { type: "integer" } }],
	["search_project_files", "Search text in files under a directory.", { path: { type: "string" }, pattern: { type: "string" } }],
	["edit_project_file", "Overwrite a text file inside an approved project directory. Requires write access to be enabled.", { path: { type: "string" }, content: { type: "string" } }],
	["replace_in_file", "Replace exact text in a file inside an approved directory. old must occur exactly once unless replace_all is true. Requires write access.", { path: { type: "string" }, old: { type: "string" }, new: { type: "string" }, replace_all: { type: "boolean" } }],
	["put_project_file", "Write a file of any type from base64.", { path: { type: "string" }, content_base64: { type: "string" }, overwrite: { type: "boolean" } }],
	["make_project_dir", "Make a directory inside an approved project directory.", { path: { type: "string" } }],
	["agent_status", "Status of one worker, or of all.", { worker_id: { type: "string" } }],
].map(([name, description, properties]) => ({ name, description, inputSchema: { type: "object", properties } }));

/** One phone tool on the files of the run; the path is absolute or relative to the projects root. */
function phoneTool(files: Map<string, string>, name: string, args: Record<string, unknown>): unknown {
	const path = String(args.path ?? "").startsWith("/") ? String(args.path) : `${PHONE}/${String(args.path ?? "")}`.replace(/\/$/, "");
	const under = [...files.keys()].filter((each) => each.startsWith(`${path}/`));
	switch (name) {
		case "list_project_files": {
			if (under.length === 0) throw new Error(`not a directory: '${path}'`);
			const names = new Map(under.map((each) => {
				const rest = each.slice(path.length + 1).split("/");
				return [rest[0], rest.length > 1 ? "dir" : "file"] as const;
			}));
			return { result: [...names].map(([entry, type]) => ({ name: entry, type, size: type === "file" ? (files.get(`${path}/${entry}`) ?? "").length : null })) };
		}
		case "read_project_file": {
			const text = files.get(path);
			if (text === undefined) throw new Error(`not a file: '${path}'`);
			return text;
		}
		case "read_project_lines": {
			const text = files.get(path);
			if (text === undefined) throw new Error(`not a file: '${path}'`);
			const lines = text.split("\n");
			const start = Math.max(1, Number(args.start_line ?? 1));
			return { path, total_lines: lines.length, start_line: start, text: lines.slice(start - 1, start - 1 + Number(args.max_lines ?? 400)).join("\n") };
		}
		case "search_project_files": {
			const pattern = String(args.pattern ?? "");
			const hits = [...files].filter(([file]) => file.startsWith(path)).flatMap(([file, text]) =>
				text.split("\n").flatMap((line, i) => (line.includes(pattern) ? [{ path: file, line: i + 1, text: line }] : [])));
			return { result: hits };
		}
		case "edit_project_file":
			files.set(path, String(args.content ?? ""));
			return { path, bytes: String(args.content ?? "").length };
		case "replace_in_file": {
			const text = files.get(path);
			if (text === undefined) throw new Error(`not a file: '${path}'`);
			const old = String(args.old ?? "");
			const count = old === "" ? 0 : text.split(old).length - 1;
			if (count === 0) throw new Error("old text not found");
			if (count > 1 && args.replace_all !== true) throw new Error(`old text occurs ${count} times; make it unique or set replace_all`);
			files.set(path, args.replace_all === true ? text.replaceAll(old, String(args.new)) : text.replace(old, String(args.new)));
			return { path, replacements: args.replace_all === true ? count : 1 };
		}
		case "put_project_file": {
			// Binary bytes kept one char per byte, so a check can compare them.
			const replaced = files.has(path);
			if (replaced && args.overwrite !== true) throw new Error(`the file exists; set overwrite to replace it: '${path}'`);
			const bytes = Buffer.from(String(args.content_base64 ?? ""), "base64");
			files.set(path, bytes.toString("latin1"));
			return { path, bytes: bytes.length, replaced };
		}
		case "make_project_dir":
			if (under.length === 0) files.set(`${path}/.keep`, "");
			return { path, created: under.length === 0 };
		default:
			throw new Error(`unknown tool ${name}`);
	}
}

/**
 * A home-agent for the workers plugin and the agent8t MCP server: it answers the worker calls and the phone's file
 * tools on `files`, and records every call. It echoes the cwd as given.
 */
export async function fakeHomeAgent(calls: string[], files: Map<string, string>) {
	const server = createServer(async (req, res) => {
		let body = "";
		for await (const chunk of req) body += chunk;
		const message = JSON.parse(body === "" ? "{}" : body) as { id?: number; method?: string; params?: { name: string; arguments: Record<string, unknown> } };
		const reply = (result: unknown) =>
			res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "bench" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
		if (message.id === undefined) return res.writeHead(202).end();
		if (message.method === "initialize")
			return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "agent8t", version: "bench" } });
		if (message.method === "tools/list") return reply({ tools: PHONE_TOOLS });
		if (message.method !== "tools/call") return reply({});
		const { name, arguments: args } = message.params ?? { name: "", arguments: {} };
		calls.push(`${name} ${JSON.stringify(args)}`);
		if (name === "start_agent" || name === "agent_status") {
			const text =
				name === "start_agent"
					? { id: "wbench1", cwd: String(args.cwd ?? "~/projekter"), model: String(args.model ?? "deepseek/deepseek-flash"), status: "running" }
					: args.worker_id === undefined
						? { running: 1, max: 2, workers: [{ id: "wbench1", status: "running", seconds: 42 }] }
						: { status: "running", seconds: 42 };
			return reply({ content: [{ type: "text", text: JSON.stringify(text) }] });
		}
		if (PHONE_TOOLS.some((tool) => tool.name === name)) {
			try {
				const value = phoneTool(files, name, args ?? {});
				return reply({ content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }] });
			} catch (error) {
				return reply({ content: [{ type: "text", text: `Error calling tool '${name}': ${(error as Error).message}` }], isError: true });
			}
		}
		reply({ content: [{ type: "text", text: JSON.stringify({ ok: true }) }] });
	});
	server.listen(0, "127.0.0.1");
	await new Promise((resolve) => server.once("listening", resolve));
	return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, close: () => server.close() };
}

