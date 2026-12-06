// Types for the part of agent-ste's host module that the ste plugin uses. The package ships plain JavaScript.
declare module "agent-ste/src/host/lint.mjs" {
	export type Violation = {
		readonly ruleId: string;
		readonly message: string;
		readonly line: number;
		readonly column: number;
		readonly severity: "hard" | "soft";
	};
	export type Engine = { readonly compiled: unknown; readonly rules: Record<string, string> };
	export type Subject = { readonly text: string; readonly label: string };
	export function newEngine(config?: { rules?: Record<string, string> }): Engine;
	export function lint(engine: Engine, text: string): Violation[];
	export function format(violations: readonly Violation[]): string;
	export function summarise(violations: readonly Violation[]): { hard: number; soft: number };
	export function fileSubject(path: string, content: string): Subject | undefined;
	export function editSubject(path: string, texts: readonly string[]): Subject | undefined;
}
