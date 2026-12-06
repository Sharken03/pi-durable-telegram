import {
	defineExtension,
	defineTool,
	type Extension,
	hook,
	section,
	ToolTask,
	type ToolExecutionResult,
} from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import type { Engine, Subject } from "agent-ste/src/host/lint.mjs";
import type { PluginContext } from "./load.ts";

/**
 * ASD-STE100 (Simplified Technical English) with the rule engine of the agent-ste package. The plugin gives a short
 * prompt section, a `ste_lint` tool, and a note on a write or an edit whose new text breaks a hard rule. The note does
 * not block the write: the model can save text that the user gave, and it fixes the text that it wrote itself.
 * The engine loads at its first use (about 15 MB), because most turns write no file.
 */

export const STE_PROMPT = [
	"## Language: ASD-STE100",
	"",
	"Write every reply in the language of the user, with the principles of ASD-STE100: short sentences, active voice,",
	"one word for one meaning. Write English text (code comments, English documents) in Simplified Technical English.",
	"",
	"The rules: no more than 20 words in an instruction sentence and 25 in a descriptive sentence.",
	"No progressive or perfect tense, contraction, semicolon, phrasal verb, hedge or marketing adjective in English.",
	"After a write or an edit, the result lists the STE faults in the new text. Fix the faults in text that you wrote,",
	"but keep text that the user gave you as it is. Use `ste_lint` to check a draft.",
].join("\n");

/** Faults shown in one note at most, so a long file cannot fill the context. */
export const NOTE_LINES = 8;

type Lint = typeof import("agent-ste/src/host/lint.mjs");
type Loaded = { readonly lint: Lint; readonly engine: Engine };

/** The engine, compiled once at the first call. */
export function lazyEngine(): () => Promise<Loaded> {
	let loaded: Promise<Loaded> | undefined;
	return () => {
		loaded ??= import("agent-ste/src/host/lint.mjs").then((lint) => ({ lint, engine: lint.newEngine() }));
		return loaded;
	};
}

/**
 * The new text of a file tool call, or undefined for another tool. The bot's own `write` and `edit`, and the phone's
 * `edit_project_file` and `replace_in_file` (an MCP server of any name), are file tools.
 */
export function newText(tool: string, args: Record<string, unknown>): { path: string; texts: string[] } | undefined {
	const path = typeof args.path === "string" ? args.path : undefined;
	if (path === undefined) return undefined;
	const phone = tool.startsWith("mcp__") ? tool.split("__").at(-1) : undefined;
	const text = (value: unknown) => (typeof value === "string" ? [value] : []);
	if (tool === "write" || phone === "edit_project_file") return { path, texts: text(args.content) };
	if (phone === "replace_in_file") return { path, texts: text(args.new) };
	if (tool === "edit" && Array.isArray(args.edits)) {
		const edits = args.edits as { newText?: unknown }[];
		return { path, texts: edits.flatMap((edit) => text(edit?.newText)) };
	}
	return undefined;
}

/** The note for the hard faults of one subject, or undefined when it has none. */
export function faultNote(loaded: Loaded, subject: Subject): string | undefined {
	const hard = loaded.lint.lint(loaded.engine, subject.text).filter((violation) => violation.severity === "hard");
	if (hard.length === 0) return undefined;
	const shown = loaded.lint.format(hard.slice(0, NOTE_LINES));
	const more = hard.length > NOTE_LINES ? `\n  … ${hard.length - NOTE_LINES} more` : "";
	return `STE: ${hard.length} fault(s) in the new text of ${subject.label}. The file is saved.\n${shown}${more}`;
}

/** The `afterTool` hook: adds the fault note to the result of a file tool call that succeeded. */
export function steAfterTool(load: () => Promise<Loaded>) {
	return async (call: { name: string; arguments: unknown }, result: ToolExecutionResult): Promise<ToolExecutionResult | undefined> => {
		if (result.isError === true || result.output === undefined) return undefined;
		const args = typeof call.arguments === "object" && call.arguments !== null ? (call.arguments as Record<string, unknown>) : {};
		const found = newText(call.name, args);
		if (found === undefined || found.texts.length === 0) return undefined;
		// The note is extra: an engine that fails leaves the result as it is.
		const note = await load()
			.then((loaded) => {
				const subject = loaded.lint.editSubject(found.path, found.texts);
				return subject === undefined ? undefined : faultNote(loaded, subject);
			})
			.catch(() => undefined);
		if (note === undefined) return undefined;
		return { ...result, output: [...result.output, { type: "text" as const, text: note }] };
	};
}

export function createSteExtension(load: () => Promise<Loaded> = lazyEngine()): Extension {
	return defineExtension({
		name: "ste",
		sections: [section("ste", () => STE_PROMPT)],
		tools: [
			defineTool({
				name: "ste_lint",
				description: "Check a text against ASD-STE100 Simplified Technical English. Gives each fault with its line and fix.",
				parameters: obj({ text: str({ minLength: 1, description: "The text to check" }) }),
				replay: "safe",
				execute: async ({ text }) => {
					const loaded = await load();
					const violations = loaded.lint.lint(loaded.engine, text);
					const { hard, soft } = loaded.lint.summarise(violations);
					const body = violations.length === 0 ? "No fault." : `${hard} hard, ${soft} soft:\n${loaded.lint.format(violations)}`;
					return { output: [{ type: "text" as const, text: body }] };
				},
			}),
		],
		hooks: [hook(ToolTask, { afterTool: steAfterTool(load) })],
	});
}

export default function stePlugin(_ctx: PluginContext): Extension {
	return createSteExtension();
}
