import { readFile } from "node:fs/promises";
import { defineExtension, type Extension, type PromptSection, section, type ToolRegistration } from "@earendil-works/pi-durable";
import {
	McpAuthRequiredError,
	McpClient,
	McpSessionExpiredError,
	type McpTransport,
	StdioTransport,
	StreamableHttpTransport,
	type Tool,
	type LlmContent,
	toLlmContent,
} from "@earendil-works/pi-mcp";
import type { Schema } from "@earendil-works/pi-schema";
import { buildSafeEnv } from "../agent/tools/safe-env.ts";
import { errorSummary } from "../runtime/log.ts";
import { packageVersion } from "../runtime/version.ts";
import { expandPath, type PluginContext, withTimeout } from "./load.ts";
import { createClearHook, DEFAULT_MCP_KEEP_TURNS } from "./mcp-clear.ts";

type Server = {
	command?: unknown;
	args?: unknown;
	env?: unknown;
	cwd?: unknown;
	url?: unknown;
	headers?: unknown;
	instructions?: unknown;
	maxOutputChars?: unknown;
	untrusted?: unknown;
	keepTurns?: unknown;
	hiddenTools?: unknown;
	idleMinutes?: unknown;
};
/** How the tools of one server present their results to the model. */
type Output = { maxChars: number; untrusted: boolean };

/** Default cap on the text of one MCP tool result; `PI_MCP_MAX_CHARS` or a server's `maxOutputChars` changes it. */
export const DEFAULT_MCP_MAX_CHARS = 40_000;
type Env = PluginContext["env"];

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** `${VAR}` from the env file; an unset variable is an error for that server. */
function expand(value: unknown, env: Env): string {
	if (typeof value !== "string") throw new Error("expected a string");
	return value.replace(/\$\{([A-Za-z_]\w*)\}/g, (_, name: string) => {
		const found = env[name];
		if (found === undefined) throw new Error(`\${${name}} is not set`);
		return found;
	});
}

function expandAll(value: unknown, env: Env): Record<string, string> {
	if (value === undefined) return {};
	if (!isRecord(value)) throw new Error("env and headers must be objects of strings");
	return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, expand(item, env)]));
}

function transportFor(server: Server, ctx: PluginContext): McpTransport {
	if (server.url !== undefined) {
		return new StreamableHttpTransport({
			url: expand(server.url, ctx.env),
			headers: expandAll(server.headers, ctx.env),
		});
	}
	if (typeof server.command !== "string") throw new Error("needs command or url");
	if (server.args !== undefined && !Array.isArray(server.args)) throw new Error("args must be a list");
	return new StdioTransport({
		command: server.command,
		args: ((server.args as unknown[] | undefined) ?? []).map((arg) => expand(arg, ctx.env)),
		cwd: expandPath(typeof server.cwd === "string" ? server.cwd : ".", ctx),
		// No inherited secrets: a server gets a secret only when its config names it.
		env: { ...buildSafeEnv(ctx.env), ...expandAll(server.env, ctx.env) },
		inheritEnv: false,
		stderr: "pipe",
		maxStderrBytes: 8192,
	});
}

/** `mcp__<server>__<tool>`, provider-safe characters, at most 64 long. */
export function mcpToolName(server: string, tool: string): string {
	const safe = (part: string) => part.replace(/[^A-Za-z0-9_-]/g, "_");
	return `mcp__${safe(server)}__${safe(tool)}`.slice(0, 64);
}

/** The prompt section key of one server's instructions. */
export function mcpSectionKey(server: string): string {
	return `mcp_${server.replace(/[^A-Za-z0-9_]/g, "_")}`;
}

/**
 * The client of one server. `use` runs a call on the live client and starts the server again when it is stopped;
 * `renew` replaces the client when the server forgot the session.
 */
type Link = {
	client: McpClient | undefined;
	use: <T>(call: (client: McpClient) => Promise<T>) => Promise<T>;
	renew: (stale: McpClient) => Promise<McpClient>;
};

/**
 * Never rerun after a restart: the call may have had side effects, whatever the server's hints say. One exception: an
 * HTTP server that restarted answers 404 to the old session before it runs anything, so the call is safe to send once
 * more on a new session.
 */
function toTool(server: string, link: Link, tool: Tool, output: Output): ToolRegistration {
	const { $schema: _, ...schema } = tool.inputSchema;
	return {
		name: mcpToolName(server, tool.name),
		description: `[${server}] ${tool.description ?? tool.title ?? tool.name}`,
		parameters: { ...schema, type: "object", properties: schema.properties ?? {} } as Schema,
		replay: "unsafe",
		execute: async (args, _api, context) => {
			const options = { timeoutMs: 300_000, ...(context.abortSignal ? { signal: context.abortSignal } : {}) };
			const call = (client: McpClient) => client.callTool(tool.name, args as Record<string, unknown>, options);
			const result = await link
				.use((used) =>
					call(used).catch(async (error) => {
						if (!(error instanceof McpSessionExpiredError)) throw error;
						return call(await link.renew(used));
					}),
				)
				.catch((error) => {
					throw new Error(`MCP server ${server}: ${errorSummary(error)} (a service restart reconnects it)`);
				});
			return { output: shapeOutput(server, toLlmContent(result), output), isError: result.isError === true };
		},
	};
}


/**
 * Cuts the text of a result to `maxChars` in all, with a note, so one large page cannot fill the context. An untrusted
 * server's text is wrapped in `<mcp_result>`, and a closing tag inside the text cannot end the wrapper.
 */
export function shapeOutput(server: string, content: LlmContent[], output: Output): LlmContent[] {
	let left = output.maxChars;
	let cut = 0;
	const shaped = content.map((part) => {
		if (part.type !== "text") return part;
		const kept = part.text.slice(0, Math.max(left, 0));
		cut += part.text.length - kept.length;
		left -= kept.length;
		const text = output.untrusted
			? `<mcp_result server="${server}">\n${kept.replace(/<\/?mcp_result/gi, "[removed]")}\n</mcp_result>`
			: kept;
		return { ...part, text };
	});
	if (cut > 0)
		shaped.push({ type: "text", text: `[${cut} characters cut: the result is over ${output.maxChars}. Ask for a smaller part.]` });
	return shaped;
}

function outputFor(server: Server, ctx: PluginContext): Output {
	const fromServer = Number(server.maxOutputChars);
	const fromEnv = Number(ctx.env.PI_MCP_MAX_CHARS);
	const maxChars = fromServer > 0 ? fromServer : fromEnv > 0 ? fromEnv : DEFAULT_MCP_MAX_CHARS;
	return { maxChars, untrusted: server.untrusted === true };
}

/** Recent user turns whose results stay whole: the server's `keepTurns`, else `PI_MCP_KEEP_TURNS`; 0 never clears. */
function keepTurnsFor(server: Server, ctx: PluginContext): number | undefined {
	const parse = (value: unknown) => (typeof value === "string" && value.trim() !== "" ? Number(value) : value);
	const valid = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0;
	const fromServer = parse(server.keepTurns);
	const fromEnv = parse(ctx.env.PI_MCP_KEEP_TURNS);
	const keep = valid(fromServer) ? fromServer : valid(fromEnv) ? fromEnv : DEFAULT_MCP_KEEP_TURNS;
	return keep === 0 ? undefined : keep;
}

/** `instructions` from the config, else the server's own; the model sees them as one prompt section per server. */
function instructionsFor(server: Server, client: McpClient): string | undefined {
	const text = typeof server.instructions === "string" ? server.instructions : client.instructions;
	return text?.trim() ? text.trim() : undefined;
}

/** A server's `idleMinutes` as milliseconds, or undefined when the server stays on. */
function idleFor(server: Server): number | undefined {
	const raw = server.idleMinutes;
	if (raw === undefined) return undefined;
	if (typeof raw !== "number" || !(raw > 0)) throw new Error("idleMinutes must be a number above 0");
	return raw * 60_000;
}

/**
 * The link of one server. A new session replaces one that expired (the server restarted): calls that fail at the same
 * time share one reconnect, and a call that still holds the old client gets the new one. With `idleMs`, the server
 * stops when no call has run for that time, and the next call starts it again. A stdio server's process then frees
 * its memory.
 */
function linkFor(
	name: string,
	server: Server,
	ctx: PluginContext,
	clients: Set<McpClient>,
	first: McpClient,
	idleMs: number | undefined,
): Link {
	let pending: Promise<McpClient> | undefined;
	let active = 0;
	let timer: NodeJS.Timeout | undefined;
	const fresh = (then: (client: McpClient) => Promise<void> | void): Promise<McpClient> => {
		pending ??= (async () => {
			const client = newClient(clients);
			try {
				await withTimeout(client.connect(transportFor(server, ctx)), 30_000, "did not answer in 30 s");
			} catch (error) {
				clients.delete(client);
				await client.close().catch(() => undefined);
				throw error;
			}
			await then(client);
			link.client = client;
			return client;
		})().finally(() => {
			pending = undefined;
		});
		return pending;
	};
	const stop = () => {
		const client = link.client;
		if (active > 0 || pending !== undefined || client === undefined) return;
		link.client = undefined;
		clients.delete(client);
		void client.close().catch(() => undefined);
		ctx.log.info("mcp_server_idle_stop", { server: name });
	};
	const arm = () => {
		if (idleMs === undefined) return;
		clearTimeout(timer);
		timer = setTimeout(stop, idleMs);
		timer.unref();
	};
	const link: Link = {
		client: first,
		use: async (call) => {
			active++;
			clearTimeout(timer);
			try {
				const client = link.client ?? (await fresh(() => ctx.log.info("mcp_server_started", { server: name })));
				return await call(client);
			} finally {
				active--;
				if (active === 0) arm();
			}
		},
		renew: (stale) => {
			if (link.client !== undefined && link.client !== stale) return Promise.resolve(link.client);
			return fresh(async () => {
				clients.delete(stale);
				await stale.close().catch(() => undefined);
				ctx.log.info("mcp_server_reconnected", { server: name });
			});
		},
	};
	ctx.onClose(() => clearTimeout(timer));
	arm();
	return link;
}

/**
 * A server's `hiddenTools`: its tool names the model does not get, for example the phone's raw worker tools, which a
 * plugin wraps so the chat gets the worker's answer.
 */
function hiddenFor(server: Server): Set<string> {
	const raw = server.hiddenTools;
	if (raw === undefined) return new Set();
	if (!Array.isArray(raw) || !raw.every((each) => typeof each === "string")) throw new Error("hiddenTools must be a list of tool names");
	return new Set(raw);
}

function newClient(clients: Set<McpClient>): McpClient {
	const client = new McpClient({ name: "pi-durable-telegram", version: packageVersion(), requestTimeoutMs: 30_000 });
	clients.add(client);
	return client;
}

async function connect(name: string, server: unknown, ctx: PluginContext, clients: Set<McpClient>) {
	if (!isRecord(server)) throw new Error("not an object");
	let client = newClient(clients);
	const transport = transportFor(server, ctx);
	// Each server has its own deadline, under the loader's 60 s, so one hung server does not drop the others.
	const seconds = Number(ctx.env.PI_MCP_TIMEOUT) > 0 ? Number(ctx.env.PI_MCP_TIMEOUT) : 30;
	try {
		const ready = client.connect(transport).then(() => client.listTools());
		const tools = await withTimeout(ready, seconds * 1000, `did not answer in ${seconds} s`).catch(async (error) => {
			// An HTTP server that restarts at the same moment refuses the connection for a few seconds: try again once.
			if (server.url === undefined || !/fetch failed|ECONNREFUSED/.test(errorSummary(error))) throw error;
			await client.close().catch(() => undefined);
			clients.delete(client);
			await new Promise((resolve) => setTimeout(resolve, 5000));
			client = newClient(clients);
			const again = client.connect(transportFor(server, ctx)).then(() => client.listTools());
			return withTimeout(again, Math.max(seconds - 5, 1) * 1000, `did not answer in ${seconds} s`);
		});
		const hidden = hiddenFor(server);
		const idleMs = idleFor(server);
		const shown = tools.filter((tool) => !hidden.has(tool.name));
		ctx.log.info("mcp_server_ready", { server: name, tools: shown.length, ...(hidden.size === 0 ? {} : { hidden: hidden.size }) });
		const output = outputFor(server, ctx);
		const link = linkFor(name, server, ctx, clients, client, idleMs);
		return {
			tools: shown.map((tool) => toTool(name, link, tool, output)),
			instructions: instructionsFor(server, client),
			keepTurns: keepTurnsFor(server, ctx),
		};
	} catch (error) {
		await client.close().catch(() => undefined);
		const stderr = transport instanceof StdioTransport ? transport.stderr.trim().split("\n").at(-1) : undefined;
		if (error instanceof McpAuthRequiredError) throw new Error("needs sign-in (OAuth), not supported yet");
		throw new Error(`${errorSummary(error)}${stderr ? ` (${errorSummary(stderr).slice(0, 200)})` : ""}`);
	}
}

async function readServers(path: string): Promise<Record<string, unknown>> {
	const text = await readFile(path, "utf8").catch(() => {
		throw new Error(`no MCP config at ${path}`);
	});
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new Error(`${path} is not valid JSON`);
	}
	const servers = isRecord(parsed) ? parsed.mcpServers : undefined;
	if (!isRecord(servers) || Object.keys(servers).length === 0) throw new Error(`no servers in mcpServers of ${path}`);
	return servers;
}

/** Tools of every server in `PI_MCP_CONFIG` (default `<workdir>/.mcp.json`); a server that fails is reported. */
export default async function mcpPlugin(ctx: PluginContext): Promise<Extension> {
	const servers = await readServers(expandPath(ctx.env.PI_MCP_CONFIG?.trim() || ".mcp.json", ctx));
	const clients = new Set<McpClient>();
	ctx.onClose(() => Promise.allSettled([...clients].map((client) => client.close())));
	const connected = await Promise.all(
		Object.entries(servers).map(async ([name, server]) => {
			try {
				return { name, ...(await connect(name, server, ctx, clients)) };
			} catch (error) {
				ctx.problem(`server ${name} did not start: ${errorSummary(error).replace(/^(Error: )+/, "")}`);
				return { name, tools: [] as ToolRegistration[], instructions: undefined, keepTurns: undefined };
			}
		}),
	);
	const tools = new Map<string, ToolRegistration>();
	const keep = new Map<string, number>();
	for (const server of connected) {
		for (const tool of server.tools) {
			if (tools.has(tool.name)) ctx.log.warn("mcp_tool_skipped", { tool: tool.name, reason: "duplicate name" });
			else {
				tools.set(tool.name, tool);
				if (server.keepTurns !== undefined) keep.set(tool.name, server.keepTurns);
			}
		}
	}
	const sections: PromptSection[] = connected.flatMap(({ name, instructions }) =>
		instructions === undefined ? [] : [section(mcpSectionKey(name), () => `MCP server ${name}: ${instructions}`)],
	);
	const hooks = keep.size === 0 ? [] : [createClearHook((tool) => keep.get(tool))];
	return defineExtension({ name: "mcp", tools: [...tools.values()], sections, hooks });
}
