import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, type Message } from "@earendil-works/pi-ai";
import { mcpToolName } from "../../src/plugins/mcp.ts";
import { CHAT, newFaux, startTestAgent, tempDir } from "../helpers/agent.ts";
import { waitFor } from "../helpers/env.ts";
import { FakeTelegram } from "../helpers/fake-telegram.ts";
import { lastToolResult, observe, textOf, toolCall } from "../helpers/faux-steps.ts";
import { textUpdate } from "../helpers/updates.ts";

/** A minimal MCP server over stdio: newline-delimited JSON-RPC, two tools, exits when stdin closes. */
const SERVER = `import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
writeFileSync(process.argv[2], String(process.pid));
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
const tools = [
	{ name: "echo", description: "Echo text", inputSchema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object",
		$defs: { word: { type: "string", minLength: 1 } }, properties: { text: { $ref: "#/$defs/word" } }, required: ["text"] } },
	{ name: "env", inputSchema: { type: "object" } },
];
createInterface({ input: process.stdin }).on("line", (line) => {
	const msg = JSON.parse(line);
	if (msg.id === undefined) return;
	if (msg.method === "initialize")
		send({ id: msg.id, result: { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } } });
	else if (msg.method === "tools/list") send({ id: msg.id, result: { tools } });
	else if (msg.method === "tools/call" && msg.params.name === "echo")
		send({ id: msg.id, result: { content: [{ type: "text", text: "echo: " + msg.params.arguments.text }] } });
	else if (msg.method === "tools/call")
		send({ id: msg.id, result: { content: [{ type: "text", text: Object.keys(process.env).sort().join(",") + " SECRET=" + process.env.SECRET }] } });
	else send({ id: msg.id, error: { code: -32601, message: "no such method" } });
});
process.stdin.on("end", () => process.exit(0));
`;

const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

test("T-mcp: tools of a stdio server are exposed and callable; a failing server is reported; close stops the child", async () => {
	const { dir, cleanup } = await tempDir();
	try {
		const work = join(dir, "work");
		await mkdir(work, { recursive: true });
		await writeFile(join(dir, "server.mjs"), SERVER);
		const pidFile = join(dir, "pid");
		// biome-ignore-start lint/suspicious/noTemplateCurlyInString: ${VAR} is the MCP config syntax under test
		const mcpConfig = {
			mcpServers: {
				good: { command: process.execPath, args: [join(dir, "server.mjs"), pidFile], env: { SECRET: "${MY_TOKEN}" } },
				broken: {
					command: process.execPath,
					args: ["-e", "process.stderr.write('bad config here\\n'); process.exit(1)"],
				},
				unset: { command: process.execPath, env: { X: "${NOT_SET}" } },
				hung: { command: process.execPath, args: ["-e", "process.stdin.resume()"] },
			},
		};
		// biome-ignore-end lint/suspicious/noTemplateCurlyInString: ${VAR} is the MCP config syntax under test
		await writeFile(join(work, ".mcp.json"), JSON.stringify(mcpConfig));
		const port = new FakeTelegram();
		const faux = newFaux();
		const results: string[] = [];
		const record = (messages: readonly Message[]) => results.push(textOf(lastToolResult(messages)));
		faux.setResponses([
			toolCall("mcp__good__echo", { text: "hi" }),
			observe(record, toolCall("mcp__good__echo", { text: "" })),
			observe(record, toolCall("mcp__good__env", {})),
			observe(record, fauxAssistantMessage("done")),
		]);
		const env = {
			PATH: process.env.PATH,
			HOME: dir,
			TELEGRAM_BOT_TOKEN: "123:abc",
			MY_TOKEN: "tok-1",
			PI_MCP_TIMEOUT: "1",
		};
		const t = await startTestAgent({ dir, faux, port, config: { PI_PLUGINS: "mcp" }, deps: { pluginEnv: env } });
		const pid = Number(await readFile(pidFile, "utf8"));
		try {
			assert.deepEqual(t.agent.plugins.report.loaded, ["mcp"]);
			const problems = t.agent.plugins.report.problems.map((p) => p.reason).sort();
			assert.equal(problems.length, 3);
			assert.match(problems[0] ?? "", /^server broken did not start: .*bad config here/);
			assert.equal(problems[1], "server hung did not start: did not answer in 1 s", "a hung server drops only itself");
			assert.match(problems[2] ?? "", /^server unset did not start: .*\$\{NOT_SET\} is not set/);
			const notice = await waitFor(() => port.created(CHAT).find((m) => m.text.startsWith("Plugin mcp")));
			assert.equal(notice.text.split("\n").length, 3);

			await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "use mcp"));
			await waitFor(() => port.textsIn(CHAT).includes("done"));
			assert.equal(results[0], "echo: hi");
			assert.match(results[1] ?? "", /text: expected at least 1 characters/, "the $ref schema is enforced");
			assert.match(results[2] ?? "", /SECRET=tok-1$/);
			assert.doesNotMatch(results[2] ?? "", /TELEGRAM_BOT_TOKEN|MY_TOKEN/);
			assert.ok(alive(pid));
		} finally {
			await t.close();
		}
		await waitFor(() => !alive(pid), { what: "server stopped" });
	} finally {
		await cleanup();
	}
});

test("T-mcp-config: a missing config fails the plugin; tool names are namespaced and capped", async () => {
	assert.equal(mcpToolName("git hub", "create.issue"), "mcp__git_hub__create_issue");
	assert.equal(mcpToolName("s", "x".repeat(100)).length, 64);
	const { dir, cleanup } = await tempDir();
	try {
		const port = new FakeTelegram();
		const t = await startTestAgent({
			dir,
			faux: newFaux(),
			port,
			config: { PI_PLUGINS: "mcp" },
			deps: { pluginEnv: {} },
		});
		try {
			assert.match(t.agent.plugins.report.problems[0]?.reason ?? "", /^did not load: no MCP config at .*\.mcp\.json$/);
		} finally {
			await t.close();
		}
	} finally {
		await cleanup();
	}
});

test("T-mcp-session-expired: after the HTTP server restarts, the next call reconnects and runs once", async () => {
	const { dir, cleanup } = await tempDir();
	let session = "s1";
	let initialized = 0;
	const echoes: string[] = [];
	const server = createServer((request, response) => {
		let body = "";
		request.on("data", (chunk) => {
			body += String(chunk);
		});
		request.on("end", () => {
			if (request.method !== "POST") {
				response.writeHead(405);
				response.end();
				return;
			}
			const message = JSON.parse(body) as { id?: number; method?: string; params?: { arguments?: { text?: string } } };
			const send = (payload: unknown) => {
				response.writeHead(200, { "content-type": "application/json", "mcp-session-id": session });
				response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...payload as object }));
			};
			if (message.method === "initialize") {
				initialized++;
				send({ result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "http", version: "1" } } });
				return;
			}
			// A restarted server knows no old session: 404 before it runs anything.
			if (request.headers["mcp-session-id"] !== session) {
				response.writeHead(404, { "content-type": "application/json" });
				response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id ?? null, error: { code: -32001, message: "Session not found" } }));
				return;
			}
			if (message.id === undefined) {
				response.writeHead(202);
				response.end();
			} else if (message.method === "tools/list") {
				send({ result: { tools: [{ name: "echo", inputSchema: { type: "object", properties: { text: { type: "string" } } } }] } });
			} else {
				echoes.push(message.params?.arguments?.text ?? "");
				send({ result: { content: [{ type: "text", text: `echo: ${message.params?.arguments?.text}` }] } });
			}
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port: serverPort } = server.address() as AddressInfo;
	try {
		const work = join(dir, "work");
		await mkdir(work, { recursive: true });
		await writeFile(join(work, ".mcp.json"), JSON.stringify({ mcpServers: { phone: { url: `http://127.0.0.1:${serverPort}/mcp` } } }));
		const port = new FakeTelegram();
		const faux = newFaux();
		const results: string[] = [];
		const record = (messages: readonly Message[]) => results.push(textOf(lastToolResult(messages)));
		faux.setResponses([
			toolCall("mcp__phone__echo", { text: "before" }),
			observe((messages) => {
				record(messages);
				session = "s2"; // the server restarts between two calls
			}, toolCall("mcp__phone__echo", { text: "after" })),
			observe(record, fauxAssistantMessage("done")),
		]);
		const env = { PATH: process.env.PATH, HOME: dir, TELEGRAM_BOT_TOKEN: "123:abc" };
		const t = await startTestAgent({ dir, faux, port, config: { PI_PLUGINS: "mcp" }, deps: { pluginEnv: env } });
		try {
			await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "use mcp"));
			await waitFor(() => port.textsIn(CHAT).includes("done"));
			assert.deepEqual(results, ["echo: before", "echo: after"]);
			assert.deepEqual(echoes, ["before", "after"], "each call ran once");
			assert.equal(initialized, 2, "one new session");
		} finally {
			await t.close();
		}
	} finally {
		server.close();
		await cleanup();
	}
});

test("T-mcp-start-retry: an HTTP server that refuses at start is tried once more after 5 s", async () => {
	const { dir, cleanup } = await tempDir();
	const server = createServer((request, response) => {
		let body = "";
		request.on("data", (chunk) => {
			body += String(chunk);
		});
		request.on("end", () => {
			const message = JSON.parse(body === "" ? "{}" : body) as { id?: number; method?: string };
			if (message.id === undefined) {
				response.writeHead(202);
				response.end();
				return;
			}
			const result =
				message.method === "initialize"
					? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "late", version: "1" } }
					: { tools: [{ name: "echo", inputSchema: { type: "object" } }] };
			response.writeHead(200, { "content-type": "application/json", "mcp-session-id": "s1" });
			response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
		});
	});
	// Find a free port, close it, and start the server there only after the bot's first try.
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port: serverPort } = server.address() as AddressInfo;
	await new Promise((resolve) => server.close(resolve));
	const late = setTimeout(() => server.listen(serverPort, "127.0.0.1"), 2000);
	try {
		const work = join(dir, "work");
		await mkdir(work, { recursive: true });
		await writeFile(join(work, ".mcp.json"), JSON.stringify({ mcpServers: { phone: { url: `http://127.0.0.1:${serverPort}/mcp` } } }));
		const env = { PATH: process.env.PATH, HOME: dir, TELEGRAM_BOT_TOKEN: "123:abc" };
		const t = await startTestAgent({ dir, faux: newFaux(), port: new FakeTelegram(), config: { PI_PLUGINS: "mcp" }, deps: { pluginEnv: env } });
		try {
			assert.deepEqual(t.agent.plugins.report.problems, []);
			assert.ok(t.agent.plugins.report.loaded.includes("mcp"));
		} finally {
			await t.close();
		}
	} finally {
		clearTimeout(late);
		server.close();
		await cleanup();
	}
});

test("T-mcp-hidden: a server's hiddenTools are not given to the model; its other tools are", async () => {
	const { dir, cleanup } = await tempDir();
	try {
		const work = join(dir, "work");
		await mkdir(work, { recursive: true });
		await writeFile(join(dir, "server.mjs"), SERVER);
		const config = {
			mcpServers: { good: { command: process.execPath, args: [join(dir, "server.mjs"), join(dir, "pid")], hiddenTools: ["env"] } },
		};
		await writeFile(join(work, ".mcp.json"), JSON.stringify(config));
		const port = new FakeTelegram();
		const faux = newFaux();
		const results: string[] = [];
		const record = (messages: readonly Message[]) => results.push(textOf(lastToolResult(messages)));
		faux.setResponses([
			toolCall("mcp__good__env", {}),
			observe(record, toolCall("mcp__good__echo", { text: "hi" })),
			observe(record, fauxAssistantMessage("done")),
		]);
		const env = { PATH: process.env.PATH, HOME: dir, TELEGRAM_BOT_TOKEN: "123:abc" };
		const t = await startTestAgent({ dir, faux, port, config: { PI_PLUGINS: "mcp" }, deps: { pluginEnv: env } });
		try {
			await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "use mcp"));
			await waitFor(() => port.textsIn(CHAT).includes("done"));
			assert.doesNotMatch(results[0] ?? "", /SECRET=/, "the hidden tool did not run");
			assert.equal(results[1], "echo: hi");
		} finally {
			await t.close();
		}
	} finally {
		await cleanup();
	}
});
