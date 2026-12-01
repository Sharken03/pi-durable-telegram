import type { Context } from "@earendil-works/chord/context";
import { readFileSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { defineExtension, defineTool, type Extension, type ToolExecutionResult } from "@earendil-works/pi-durable";
import { bool, obj, str } from "@earendil-works/pi-schema";
import { BUILTIN, type PluginReport } from "./load.ts";

/**
 * Built-in plugins the bot switched on or off itself, in the data directory. The file holds no secrets, so the agent may
 * change it; `PI_PLUGINS` in the env file stays the base list, and a switch here wins over it.
 */
export const SWITCHES_FILE = "plugins.json";
export type Switches = Readonly<Record<string, boolean>>;

/** The switches file, or no switches when it is missing or not a JSON object of booleans for built-in names. */
export function readSwitches(dataDir: string): Switches {
	try {
		const value: unknown = JSON.parse(readFileSync(join(dataDir, SWITCHES_FILE), "utf8"));
		if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
		return Object.fromEntries(
			Object.entries(value).filter(([name, on]) => Object.hasOwn(BUILTIN, name) && typeof on === "boolean"),
		);
	} catch {
		return {};
	}
}

/** The plugins to load: the base list without those switched off, then those switched on, in built-in order. */
export function effectivePlugins(base: readonly string[], switches: Switches): string[] {
	const kept = base.filter((name) => switches[name] !== false);
	const added = Object.keys(BUILTIN).filter((name) => switches[name] === true && !kept.includes(name));
	return [...kept, ...added];
}

const WHAT: Record<string, string> = {
	search: "web search with a key in the env file (Tavily, Exa, Brave or Parallel)",
	mcp: "tools from MCP servers in mcp.json (the phone, web)",
	skills: "skills (SKILL.md) the model may read",
	helpers: "short helper agents for side questions",
	reminders: "the remind tool: reminders and alarms at a time, also repeating",
	workers: "worker agents on the phone",
};

/** Time to send the tool's answer before the restart; the run goes on after it, as after any restart. */
const RESTART_DELAY_MS = 3_000;

/**
 * `set_plugin`: switch a built-in plugin on or off and restart the bot so it loads. A switch that is already in place
 * changes nothing and restarts nothing, so a replay after the restart does not restart again.
 */
export function createPluginSwitchExtension(deps: {
	dataDir: string;
	base: readonly string[];
	report: () => PluginReport;
	restart: (reason: string) => void;
}): Extension {
	const names = Object.keys(BUILTIN);
	const tool = defineTool({
		name: "set_plugin",
		description:
			"Switch a built-in plugin of the bot on or off. The bot then restarts by itself (a few seconds) to load it; the " +
			`conversation goes on after the restart. Plugins: ${names.map((name) => `${name} (${WHAT[name] ?? name})`).join("; ")}.`,
		parameters: obj({
			name: str({ description: `One of: ${names.join(", ")}` }),
			on: bool({ description: "true to switch it on, false to switch it off" }),
		}),
		replay: "safe",
		execute: async (args: { name: string; on: boolean }, _api, _context: Context): Promise<ToolExecutionResult> => {
			const name = args.name.trim();
			if (!Object.hasOwn(BUILTIN, name)) return failure(`Unknown plugin "${name}". Built-in plugins: ${names.join(", ")}.`);
			const switches = readSwitches(deps.dataDir);
			const now = effectivePlugins(deps.base, switches).includes(name);
			if (now === args.on) return text(stateOf(name, args.on, deps.report()));
			const next = { ...switches, [name]: args.on };
			const file = join(deps.dataDir, SWITCHES_FILE);
			await writeFile(`${file}.tmp`, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
			await rename(`${file}.tmp`, file);
			setTimeout(() => deps.restart(`plugin ${name} ${args.on ? "on" : "off"}`), RESTART_DELAY_MS).unref();
			return text(
				`${name} is switched ${args.on ? "on" : "off"}. The bot restarts in a few seconds to ${args.on ? "load" : "unload"} ` +
					"it. Tell the user; after the restart, check with set_plugin again that it is loaded.",
			);
		},
	});
	return defineExtension({ name: "plugin-switches", tools: [tool as never] });
}

/** What a switch already in place means now: loaded, not loaded and why, or off. */
function stateOf(name: string, on: boolean, report: PluginReport): string {
	if (!on) return `${name} is already off.`;
	if (report.loaded.includes(name)) return `${name} is on and loaded.`;
	const problem = report.problems.find((each) => each.plugin === name);
	return `${name} is switched on but did not load${problem === undefined ? "" : `: ${problem.reason}`}. Tell the user.`;
}

function text(value: string): ToolExecutionResult {
	return { output: [{ type: "text", text: value }] };
}

function failure(value: string): ToolExecutionResult {
	return { output: [{ type: "text", text: value }], isError: true };
}
