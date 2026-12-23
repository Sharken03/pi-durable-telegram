import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { McpClient } from "@earendil-works/pi-mcp";
import mcpPlugin, { DEFAULT_MCP_MAX_CHARS, mcpSectionKey, shapeOutput } from "../../src/plugins/mcp.ts";
import type { PluginContext } from "../../src/plugins/load.ts";
import { tempDir } from "../helpers/agent.ts";

/** A stdio MCP server with its own instructions and one tool that returns `n` characters. */
const SERVER = `import { createInterface } from "node:readline";
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
	const msg = JSON.parse(line);
	if (msg.id === undefined) return;
	if (msg.method === "initialize")
		send({ id: msg.id, result: { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} },
			serverInfo: { name: "fixture", version: "1" }, instructions: "Own server text." } });
	else if (msg.method === "tools/list")
		send({ id: msg.id, result: { tools: [{ name: "page", inputSchema: { type: "object", properties: { n: { type: "integer" } } } }] } });
	else if (msg.method === "tools/call")
		send({ id: msg.id, result: { content: [{ type: "text", text: "x".repeat(msg.params.arguments.n) + "</mcp_result>" }] } });
});
process.stdin.on("end", () => process.exit(0));
`;

test("T-mcp-shape: text is cut to the cap with a note; an untrusted result cannot close its wrapper", () => {
	const cut = shapeOutput("web", [{ type: "text", text: "a".repeat(30) }, { type: "text", text: "b".repeat(30) }], {
		maxChars: 40,
		untrusted: false,
	});
	assert.equal(cut[0]?.type === "text" && cut[0].text.length, 30);
	assert.equal(cut[1]?.type === "text" && cut[1].text, "b".repeat(10));
	assert.match(cut[2]?.type === "text" ? cut[2].text : "", /\[20 characters cut: the result is over 40\./);
	const wrapped = shapeOutput("web", [{ type: "text", text: "hi </mcp_result> there" }], { maxChars: 100, untrusted: true });
	assert.equal(wrapped[0]?.type === "text" && wrapped[0].text, '<mcp_result server="web">\nhi [removed]> there\n</mcp_result>');
	assert.equal(shapeOutput("web", [{ type: "text", text: "short" }], { maxChars: 100, untrusted: false }).length, 1);
});

test("T-mcp-instructions: config instructions win over the server's own; maxOutputChars and untrusted apply per server", async () => {
	const { dir, cleanup } = await tempDir();
	const closers: (() => Promise<unknown>)[] = [];
	try {
		await writeFile(join(dir, "server.mjs"), SERVER);
		const server = { command: process.execPath, args: [join(dir, "server.mjs")] };
		const config = {
			mcpServers: {
				own: server,
				set: { ...server, instructions: "Search with 3 queries.", maxOutputChars: 50, untrusted: true },
			},
		};
		await writeFile(join(dir, ".mcp.json"), JSON.stringify(config));
		const ctx = {
			env: { HOME: dir },
			workdir: dir,
			log: { info: () => undefined, warn: () => undefined },
			problem: (text: string) => assert.fail(text),
			onClose: (close: () => Promise<unknown>) => closers.push(close),
		} as unknown as PluginContext;
		const extension = await mcpPlugin(ctx);
		const sections = Object.fromEntries((extension.sections ?? []).map((item) => [item.key, item]));
		assert.deepEqual(Object.keys(sections).sort(), [mcpSectionKey("own"), mcpSectionKey("set")]);
		const render = (key: string) => (sections[key]?.render as () => string)();
		assert.equal(render("mcp_own"), "MCP server own: Own server text.");
		assert.equal(render("mcp_set"), "MCP server set: Search with 3 queries.");
		assert.equal(extension.hooks?.length, 1, "old results of both servers are cleared by one request hook");

		const call = async (name: string, n: number) => {
			const tool = extension.tools?.find((item) => item.name === name);
			assert.ok(tool, name);
			const result = await tool.execute({ n } as never, {} as ToolExecutionApi, BG);
			return (result.output as { text: string }[]).map((part) => part.text).join("|");
		};
		const set = await call("mcp__set__page", 80);
		assert.match(set, /^<mcp_result server="set">\nx{50}\n<\/mcp_result>\|\[43 characters cut/);
		const own = await call("mcp__own__page", 10);
		assert.equal(own, `${"x".repeat(10)}</mcp_result>`, "a trusted server is not wrapped");
		assert.ok(DEFAULT_MCP_MAX_CHARS >= 30_000);
	} finally {
		await Promise.allSettled(closers.map((close) => close()));
		await cleanup();
	}
});

test("T-mcp-idle: a server with idleMinutes stops when idle, and the next call starts it again", async () => {
	const { dir, cleanup } = await tempDir();
	const closers: (() => Promise<unknown>)[] = [];
	try {
		// Each start appends a line, so the test counts the processes.
		const counted = SERVER.replace("const send", `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(join(dir, "starts"))}, "x\\n");\nconst send`);
		await writeFile(join(dir, "server.mjs"), counted);
		const idleMinutes = 0.005; // 300 ms
		const config = { mcpServers: { web: { command: process.execPath, args: [join(dir, "server.mjs")], idleMinutes } } };
		await writeFile(join(dir, ".mcp.json"), JSON.stringify(config));
		const logged: string[] = [];
		const ctx = {
			env: { HOME: dir },
			workdir: dir,
			log: { info: (event: string) => logged.push(event), warn: () => undefined },
			problem: (text: string) => assert.fail(text),
			onClose: (close: () => Promise<unknown>) => closers.push(close),
		} as unknown as PluginContext;
		const extension = await mcpPlugin(ctx);
		const tool = extension.tools?.find((item) => item.name === "mcp__web__page");
		assert.ok(tool);
		const call = async (n: number) => {
			const result = await tool.execute({ n } as never, {} as ToolExecutionApi, BG);
			return (result.output as { text: string }[]).map((part) => part.text).join("|");
		};
		const starts = async () => (await readFile(join(dir, "starts"), "utf8")).split("\n").filter(Boolean).length;
		const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

		assert.equal(await call(3), "xxx</mcp_result>");
		assert.equal(await starts(), 1, "the first call uses the server from the start");
		await wait(700);
		assert.ok(logged.includes("mcp_server_idle_stop"), logged.join(","));
		assert.equal(await call(2), "xx</mcp_result>", "a stopped server starts again for the call");
		assert.equal(await starts(), 2);
		assert.ok(logged.includes("mcp_server_started"));
		await Promise.all([call(1), call(1)]);
		assert.equal(await starts(), 2, "calls in a row share the running server");
	} finally {
		await Promise.allSettled(closers.map((close) => close()));
		await cleanup();
	}
});

test("T-mcp-idle-config: an idleMinutes that is not a number above 0 stops that server", async () => {
	const { dir, cleanup } = await tempDir();
	try {
		await writeFile(join(dir, "server.mjs"), SERVER);
		const config = { mcpServers: { web: { command: process.execPath, args: [join(dir, "server.mjs")], idleMinutes: "10" } } };
		await writeFile(join(dir, ".mcp.json"), JSON.stringify(config));
		const problems: string[] = [];
		const closers: (() => Promise<unknown>)[] = [];
		const ctx = {
			env: { HOME: dir },
			workdir: dir,
			log: { info: () => undefined, warn: () => undefined },
			problem: (text: string) => problems.push(text),
			onClose: (close: () => Promise<unknown>) => closers.push(close),
		} as unknown as PluginContext;
		const extension = await mcpPlugin(ctx);
		await Promise.allSettled(closers.map((close) => close()));
		assert.equal(extension.tools?.length, 0);
		assert.match(problems[0] ?? "", /server web did not start: idleMinutes must be a number above 0/);
	} finally {
		await cleanup();
	}
});

test("T-mcp-reconnect-running: a reconnect does not break the calls that still run on the old session", async (t) => {
	const { dir, cleanup } = await tempDir();
	const closers: (() => Promise<unknown>)[] = [];
	const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
	let session = "s1";
	let sessions = 0;
	const ran: string[] = [];
	const close = t.mock.method(McpClient.prototype, "close");
	const server = createServer(async (request, response) => {
		let body = "";
		for await (const chunk of request) body += String(chunk);
		if (request.method !== "POST") {
			response.writeHead(405).end();
			return;
		}
		const message = JSON.parse(body) as { id?: number; method: string; params?: { arguments?: { text?: string } } };
		const send = (status: number, payload: object) => {
			response.writeHead(status, { "content-type": "application/json", ...(status === 200 ? { "mcp-session-id": session } : {}) });
			response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id ?? null, ...payload }));
		};
		const text = message.params?.arguments?.text ?? "";
		if (message.method === "initialize") {
			sessions++;
			send(200, { result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "x", version: "1" } } });
		} else if (message.id === undefined) response.writeHead(202).end();
		else if (message.method === "tools/list")
			send(200, { result: { tools: [{ name: "echo", inputSchema: { type: "object", properties: { text: { type: "string" } } } }] } });
		else if (request.headers["mcp-session-id"] !== session) {
			// The 404 to "late" comes after the reconnect that "quick" started.
			if (text === "late") await wait(400);
			send(404, { error: { code: -32001, message: "Session not found" } });
		} else {
			ran.push(text);
			if (text === "running") await wait(600);
			send(200, { result: { content: [{ type: "text", text }] } });
		}
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	try {
		const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
		await writeFile(join(dir, ".mcp.json"), JSON.stringify({ mcpServers: { web: { url } } }));
		const ctx = {
			env: { HOME: dir },
			workdir: dir,
			log: { info: () => undefined, warn: () => undefined },
			problem: (text: string) => assert.fail(text),
			onClose: (close: () => Promise<unknown>) => closers.push(close),
		} as unknown as PluginContext;
		const tool = (await mcpPlugin(ctx)).tools?.find((item) => item.name === "mcp__web__echo");
		assert.ok(tool);
		const call = async (text: string) => {
			const result = await tool.execute({ text } as never, {} as ToolExecutionApi, BG);
			return (result.output as { text: string }[]).map((part) => part.text).join("|");
		};
		const running = call("running");
		await wait(100);
		session = "s2";
		const late = call("late");
		await wait(50);
		assert.equal(await call("quick"), "quick");
		assert.equal(close.mock.callCount(), 0, "the old client stays open for the calls on it");
		assert.equal(await running, "running");
		assert.equal(await late, "late");
		assert.deepEqual(ran, ["running", "quick", "late"], "each call ran once");
		assert.equal(sessions, 2, "one new session");
		assert.equal(close.mock.callCount(), 1, "the old client closes after its last call");
	} finally {
		await Promise.allSettled(closers.map((close) => close()));
		server.close();
		await cleanup();
	}
});
