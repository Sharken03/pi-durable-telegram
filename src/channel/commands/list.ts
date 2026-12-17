import type { Preset } from "../../agent/choices.ts";
import type { BotCommandSpec } from "../../telegram/port.ts";

// The commands the user uses most come first; Telegram shows the menu in this order.
const BEFORE_PRESETS: readonly BotCommandSpec[] = [
	{ command: "cost", description: "Quota left at the providers" },
	{ command: "status", description: "Model, context, spend and queue" },
	{ command: "login", description: "Renew a Claude login on the phone: /login 1 or /login 2" },
	{ command: "new", description: "Start a fresh context (history is kept)" },
	{ command: "model", description: "Choose the model, a preset or the effort level" },
	{ command: "stop", description: "Stop the current run; queued messages continue" },
	{ command: "share", description: "Share the last answer as a link (or reply to an answer, or react ✍️)" },
	{ command: "compact", description: "Compact the context, optionally with instructions" },
	{ command: "plugins", description: "Which plugins are on" },
	{ command: "files", description: "Browse the project's files" },
	{ command: "git", description: "Branch, changes and commits of the project" },
	{ command: "reminders", description: "List reminders, and cancel one" },
	{ command: "project", description: "The directory this chat works in" },
	{ command: "think", description: "Choose the effort level of the model" },
];

const AFTER_PRESETS: readonly BotCommandSpec[] = [
	{ command: "verbose", description: "Show tool calls: off, on or full; add all for every topic" },
	{ command: "reasoning", description: "Show or hide the model's reasoning" },
	{ command: "tidy", description: "Keep topics short: status, fold, notes on or off, in every chat (ui: buttons)" },
	{ command: "voice", description: "Voice message language: da, da-en or en" },
	{ command: "direct", description: "Talk straight to Claude Code or Codex: opus, sonnet, codex [rc] or off" },
	{ command: "notes", description: "The topic's memory; clear empties it, rebuild builds it again" },
	{ command: "help", description: "What this bot does" },
];

/** The menu without presets. */
export const COMMANDS: readonly BotCommandSpec[] = [...BEFORE_PRESETS, ...AFTER_PRESETS];

/** Short forms of /model and /think: they work, but the menu does not list them. */
export const ALIASES: Readonly<Record<string, string>> = { m: "model", t: "think" };

/** Command names a preset must not take. */
export const RESERVED: ReadonlySet<string> = new Set([
	"start",
	...COMMANDS.map((command) => command.command),
	...Object.keys(ALIASES),
]);

/** The command menu: each preset after /think, in the given order. */
export function commandsFor(presets: readonly Preset[]): BotCommandSpec[] {
	const named = presets.map((preset) => ({ command: preset.name, description: presetDescription(preset) }));
	return [...BEFORE_PRESETS, ...named, ...AFTER_PRESETS];
}

export function presetDescription(preset: Preset): string {
	return preset.effort === "off" ? `Use ${preset.modelId}` : `Use ${preset.modelId} · ${preset.effort}`;
}
