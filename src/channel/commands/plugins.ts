import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { BUILTIN, type PluginReport } from "../../plugins/load.ts";
import { recordKey } from "../intake.ts";
import { type MessageScope, reply } from "../scope.ts";

/**
 * The plugins of this run, one line each: the built-in ones in order (loaded, failed with the reason, or off), then
 * other loaded plugins. A note (such as a search plugin without a provider) follows a loaded plugin.
 */
export function formatPlugins(report: PluginReport): string {
	const lines = Object.keys(BUILTIN).map((name) => lineOf(name, report));
	for (const name of report.loaded) if (!Object.hasOwn(BUILTIN, name)) lines.push(lineOf(name, report));
	return ["Plugins:", ...lines, "", "Ask me to switch one on or off (set_plugin); the bot then restarts."].join("\n");
}

function lineOf(name: string, report: PluginReport): string {
	const found = report.problems.find((problem) => problem.plugin === name);
	if (report.loaded.includes(name)) return found === undefined ? `✅ ${name}` : `✅ ${name} · ${found.reason}`;
	if (found !== undefined) return `❌ ${name} · ${found.reason}`;
	return `⚪ ${name} · off`;
}

/** `/plugins`: which plugins this run loaded. */
export async function runPlugins(scope: MessageScope): Promise<void> {
	if (!(await recordKey(scope.conversation, scope.key, BG, scope.updateId))) return;
	await reply(scope, formatPlugins(scope.rt.plugins));
}
