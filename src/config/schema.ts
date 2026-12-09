import { isAbsolute, join, resolve } from "node:path";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { LogLevel } from "../runtime/log.ts";
import { piAgentDir, resolveAuthFile } from "./pi-home.ts";

export type Config = {
	readonly botToken: string;
	readonly allowedUserIds: readonly number[];
	readonly provider: string;
	readonly modelId: string;
	readonly thinkingLevel: ModelThinkingLevel;
	/** `PI_MODEL_CHOICES`: `provider/model` refs the model panel offers, besides the default model. */
	readonly modelChoices: readonly string[];
	/** `PI_PRESETS`: `name=provider/model:level` items; checked against the model registry at start. */
	readonly presets: readonly string[];
	readonly workdir: string;
	/** `PI_PHONE_PROJECTS`: the projects directory on the phone, which `/project` resolves names against. */
	readonly phoneProjects: string;
	/** `PHONE_VAULT`: `on` sends a direct topic's messages and /secret through the phone's secret vault. */
	readonly phoneVault: "on" | "off";
	readonly dataDir: string;
	/** Credentials file: `PI_AUTH_FILE`, else pi's shared `auth.json` (see `resolveAuthFile`). */
	readonly authFile: string;
	readonly instructionsPath: string;
	readonly deepgramApiKey: string | undefined;
	/** `DEEPGRAM_MODEL`, default nova-3. */
	readonly deepgramModel: string | undefined;
	/** `OPENAI_STT_API_KEY`: OpenAI transcription first, Deepgram (if set) as the fallback. */
	readonly openaiSttApiKey: string | undefined;
	/** `OPENAI_STT_API_KEY_FILE`: a file holding that key, read at start; the variable wins when both are set. */
	readonly openaiSttKeyFile: string | undefined;
	/** `OPENAI_STT_MODEL`, default gpt-transcribe. */
	readonly openaiSttModel: string | undefined;
	/** `PI_STT_LANGUAGE`: a language hint such as `ru`; unset detects it. */
	readonly sttLanguage: string | undefined;
	readonly telegramApiRoot: string;
	/** `auto`: answers as rich messages with buttons and native drafts; `never`: HTML messages only. */
	readonly telegramRich: "auto" | "never";
	/** `on`: rich answers stream as native drafts; `off`: they stream by editing one message, as HTML answers do. */
	readonly telegramDrafts: "on" | "off";
	/** `off`: the bot sends no "typing" indicator (its progress message already shows a turn runs). */
	readonly telegramTyping: "on" | "off";
	/** Automatically name implicit Telegram topics, or rename only when the user asks. */
	readonly telegramTopicNames: "auto" | "manual";
	readonly logLevel: LogLevel;
	readonly contextCap: number | undefined;
	/** `PI_PLUGINS`: built-in names, paths or npm package names, in load order. */
	readonly plugins: readonly string[];
	/** `PI_VISION_MODEL`: describes images for a main model without image input; undefined when `off`. */
	readonly visionModel: { readonly provider: string; readonly modelId: string } | undefined;
	/** `SHARE_PAGES_URL` and `SHARE_PAGES_PORT`: shared answers as the bot's own HTML pages; undefined: Telegraph. */
	readonly sharePages: { readonly baseUrl: string; readonly port: number } | undefined;
};

export type ConfigProblem = { readonly variable: string; readonly message: string };

/** Every problem found in the environment, one per line; never carries a secret value. */
export class ConfigError extends Error {
	readonly problems: readonly ConfigProblem[];
	constructor(problems: readonly ConfigProblem[]) {
		super(problems.map((problem) => `${problem.variable}: ${problem.message}`).join("\n"));
		this.name = "ConfigError";
		this.problems = problems;
	}
}

export type Env = Readonly<Record<string, string | undefined>>;
export type ConfigDefaults = {
	readonly cwd: string;
	readonly home: string;
	/** File existence check for choosing the credentials file; defaults to the real file system. */
	readonly exists?: (path: string) => boolean;
};

export const THINKING_LEVELS: readonly ModelThinkingLevel[] = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
];
const LOG_LEVELS: readonly LogLevel[] = ["debug", "info", "warn", "error"];

export const DEFAULT_PROVIDER = "anthropic";
export const DEFAULT_MODEL = "claude-opus-5-5";
/** The 8T's projects directory: the chats work there, through the phone's tools. */
export const DEFAULT_PHONE_PROJECTS = "/data/data/com.termux/files/home/projekter";
export const DEFAULT_THINKING: ModelThinkingLevel = "high";
export const DEFAULT_VISION_MODEL = "deepseek/deepseek-flash";

type Collector = { problems: ConfigProblem[]; add(variable: string, message: string): void };

function collector(): Collector {
	const problems: ConfigProblem[] = [];
	return { problems, add: (variable, message) => problems.push({ variable, message }) };
}

/** Parse and validate the environment. Pure: defaults for paths come from `defaults`. Throws `ConfigError`. */
export function parseConfig(env: Env, defaults: ConfigDefaults = { cwd: process.cwd(), home: homeOf(env) }): Config {
	const out = collector();
	const botToken = parseBotToken(env.TELEGRAM_BOT_TOKEN, out);
	const allowedUserIds = parseAllowedUserIds(env.TELEGRAM_ALLOWED_USER_IDS, out);
	const provider = parseProvider(env.PI_PROVIDER, out);
	const modelId = parseNonEmpty("PI_MODEL", env.PI_MODEL, DEFAULT_MODEL, out);
	const thinkingLevel = parseEnum("PI_THINKING", env.PI_THINKING, THINKING_LEVELS, DEFAULT_THINKING, out);
	const modelChoices = parseList(env.PI_MODEL_CHOICES);
	const presets = parseList(env.PI_PRESETS);
	const workdir = resolvePath(nonEmpty(env.PI_WORKDIR) ?? defaults.cwd, defaults.cwd);
	const phoneProjects = nonEmpty(env.PI_PHONE_PROJECTS) ?? DEFAULT_PHONE_PROJECTS;
	const phoneVault = parseEnum("PHONE_VAULT", env.PHONE_VAULT, ["on", "off"] as const, "off", out);
	const dataDir = dataDirFromEnv(env, defaults);
	const authFile = authFileFromEnv(env, defaults);
	const instructionsPath = resolvePath(nonEmpty(env.PI_INSTRUCTIONS) ?? join(workdir, "AGENTS.md"), workdir);
	const deepgramApiKey = parseOptionalSecret("DEEPGRAM_API_KEY", env.DEEPGRAM_API_KEY, out);
	const deepgramModel = nonEmpty(env.DEEPGRAM_MODEL);
	const openaiSttApiKey = parseOptionalSecret("OPENAI_STT_API_KEY", env.OPENAI_STT_API_KEY, out);
	const keyFile = nonEmpty(env.OPENAI_STT_API_KEY_FILE);
	const openaiSttKeyFile =
		keyFile === undefined ? undefined : resolvePath(expandHome(keyFile, defaults.home), defaults.cwd);
	const openaiSttModel = nonEmpty(env.OPENAI_STT_MODEL);
	const sttLanguage = nonEmpty(env.PI_STT_LANGUAGE);
	const telegramApiRoot = parseApiRoot(env.TELEGRAM_API_ROOT, out);
	const telegramRich = parseEnum("TELEGRAM_RICH", env.TELEGRAM_RICH, ["auto", "never"] as const, "auto", out);
	const telegramDrafts = parseEnum("TELEGRAM_DRAFTS", env.TELEGRAM_DRAFTS, ["on", "off"] as const, "on", out);
	const telegramTyping = parseEnum("TELEGRAM_TYPING", env.TELEGRAM_TYPING, ["on", "off"] as const, "on", out);
	const telegramTopicNames = parseEnum(
		"TELEGRAM_TOPIC_NAMES",
		env.TELEGRAM_TOPIC_NAMES,
		["auto", "manual"] as const,
		"auto",
		out,
	);
	const logLevel = parseEnum("PI_LOG_LEVEL", env.PI_LOG_LEVEL, LOG_LEVELS, "info", out);
	const contextCap = parseContextCap(env.PI_CONTEXT_CAP, out);
	const plugins = parseList(env.PI_PLUGINS);
	const visionModel = parseVisionModel(env.PI_VISION_MODEL, out);
	const sharePages = parseSharePages(env.SHARE_PAGES_URL, env.SHARE_PAGES_PORT, out);
	if (out.problems.length > 0) throw new ConfigError(out.problems);
	return {
		botToken,
		allowedUserIds,
		provider,
		modelId,
		thinkingLevel,
		modelChoices,
		presets,
		workdir,
		phoneProjects,
		phoneVault,
		dataDir,
		authFile,
		instructionsPath,
		deepgramApiKey,
		deepgramModel,
		openaiSttApiKey,
		openaiSttKeyFile,
		openaiSttModel,
		sttLanguage,
		telegramApiRoot,
		telegramRich,
		telegramDrafts,
		telegramTyping,
		telegramTopicNames,
		logLevel,
		contextCap,
		plugins,
		visionModel,
		sharePages,
	};
}

/** A comma-separated list: items trimmed, blanks and repeats dropped, first-appearance order kept. */
export function parseList(value: string | undefined): string[] {
	return [...new Set((value ?? "").split(",").map((item) => item.trim()))].filter((item) => item !== "");
}

function homeOf(env: Env): string {
	return nonEmpty(env.HOME) ?? process.cwd();
}

function expandHome(path: string, home: string): string {
	return path === "~" || path.startsWith("~/") ? join(home, path.slice(2)) : path;
}

function nonEmpty(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	return trimmed === undefined || trimmed === "" ? undefined : trimmed;
}

function resolvePath(path: string, base: string): string {
	return isAbsolute(path) ? resolve(path) : resolve(base, path);
}

/** `PI_DATA_DIR`, else `$XDG_STATE_HOME/pi-durable-telegram`, else `~/.local/state/pi-durable-telegram`. */
export function dataDirFromEnv(env: Env, defaults: ConfigDefaults = { cwd: process.cwd(), home: homeOf(env) }): string {
	return resolvePath(nonEmpty(env.PI_DATA_DIR) ?? defaultDataDir(env, defaults.home), defaults.cwd);
}

/** The credentials file the daemon and `login` share; see `resolveAuthFile`. */
export function authFileFromEnv(
	env: Env,
	defaults: ConfigDefaults = { cwd: process.cwd(), home: homeOf(env) },
): string {
	const paths = { agentDir: piAgentDir(env, defaults.home), dataDir: dataDirFromEnv(env, defaults), cwd: defaults.cwd };
	return resolveAuthFile(env, paths, defaults.exists);
}

function defaultDataDir(env: Env, home: string): string {
	const state = nonEmpty(env.XDG_STATE_HOME);
	return join(state ?? join(home, ".local", "state"), "pi-durable-telegram");
}

export const BOT_TOKEN_PATTERN = /^\d{5,}:[A-Za-z0-9_-]{30,}$/;

function parseBotToken(value: string | undefined, out: Collector): string {
	const token = nonEmpty(value);
	if (token === undefined) out.add("TELEGRAM_BOT_TOKEN", "required (from @BotFather)");
	else if (!BOT_TOKEN_PATTERN.test(token)) out.add("TELEGRAM_BOT_TOKEN", "does not look like a bot token");
	return token ?? "";
}

/** Comma-separated positive Telegram user ids; at least one; duplicates collapsed. */
export function parseAllowedUserIds(value: string | undefined, out: Collector = collector()): number[] {
	const raw = nonEmpty(value);
	if (raw === undefined) {
		out.add("TELEGRAM_ALLOWED_USER_IDS", "required: comma-separated Telegram user ids");
		return [];
	}
	const ids = new Set<number>();
	let invalid = false;
	for (const part of raw
		.split(",")
		.map((piece) => piece.trim())
		.filter((piece) => piece !== "")) {
		const id = /^[1-9]\d{0,15}$/.test(part) ? Number(part) : Number.NaN;
		if (Number.isSafeInteger(id)) ids.add(id);
		else {
			invalid = true;
			out.add("TELEGRAM_ALLOWED_USER_IDS", `invalid user id ${JSON.stringify(part.slice(0, 20))}`);
		}
	}
	if (ids.size === 0 && !invalid) out.add("TELEGRAM_ALLOWED_USER_IDS", "needs at least one id");
	return [...ids];
}

function parseProvider(value: string | undefined, out: Collector): string {
	const provider = nonEmpty(value) ?? DEFAULT_PROVIDER;
	if (!/^[a-z0-9][a-z0-9-]*$/.test(provider)) out.add("PI_PROVIDER", "must look like a provider id, e.g. anthropic");
	return provider;
}

function parseNonEmpty(variable: string, value: string | undefined, fallback: string, out: Collector): string {
	if (value !== undefined && value.trim() === "" && value !== "") out.add(variable, "must not be blank");
	return nonEmpty(value) ?? fallback;
}

function parseEnum<T extends string>(
	variable: string,
	value: string | undefined,
	allowed: readonly T[],
	fallback: T,
	out: Collector,
): T {
	const raw = nonEmpty(value);
	if (raw === undefined) return fallback;
	if ((allowed as readonly string[]).includes(raw)) return raw as T;
	out.add(variable, `must be one of ${allowed.join(", ")}`);
	return fallback;
}

function parseOptionalSecret(variable: string, value: string | undefined, out: Collector): string | undefined {
	if (value === undefined || value === "") return undefined;
	const trimmed = value.trim();
	if (trimmed === "") out.add(variable, "must not be blank when set");
	return trimmed === "" ? undefined : trimmed;
}

function parseApiRoot(value: string | undefined, out: Collector): string {
	const raw = nonEmpty(value) ?? "https://api.telegram.org";
	if (!/^https?:\/\/[^\s/]+(\/[^\s]*)?$/.test(raw)) out.add("TELEGRAM_API_ROOT", "must be an http(s) URL");
	return raw.replace(/\/+$/, "");
}

/**
 * The public https address of the share pages (a host, no path: the server answers `/<id>` only) and the loopback
 * port behind it (default 18960); no address: none.
 */
function parseSharePages(url: string | undefined, port: string | undefined, out: Collector): Config["sharePages"] {
	const raw = nonEmpty(url);
	if (raw === undefined) return undefined;
	if (!/^https:\/\/[^\s/?#@]+\/?$/.test(raw)) {
		out.add("SHARE_PAGES_URL", "must be an https address without a path, such as https://share.example.org");
		return undefined;
	}
	const rawPort = nonEmpty(port) ?? "18960";
	const number = /^\d+$/.test(rawPort) ? Number(rawPort) : Number.NaN;
	if (!(Number.isSafeInteger(number) && number >= 1024 && number <= 65535)) {
		out.add("SHARE_PAGES_PORT", "must be a port number from 1024 to 65535");
		return undefined;
	}
	return { baseUrl: raw.replace(/\/+$/, ""), port: number };
}

function parseContextCap(value: string | undefined, out: Collector): number | undefined {
	const raw = nonEmpty(value);
	if (raw === undefined) return undefined;
	const cap = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
	if (Number.isSafeInteger(cap) && cap >= 1000) return cap;
	out.add("PI_CONTEXT_CAP", "must be a whole number of tokens, at least 1000");
	return undefined;
}

/** `provider/model`, or `off` for none; the first slash splits, so a model id may hold more slashes. */
function parseVisionModel(value: string | undefined, out: Collector): Config["visionModel"] {
	const raw = nonEmpty(value) ?? DEFAULT_VISION_MODEL;
	if (raw === "off") return undefined;
	const slash = raw.indexOf("/");
	const provider = raw.slice(0, slash);
	const modelId = raw.slice(slash + 1).trim();
	if (slash < 1 || modelId === "" || !/^[a-z0-9][a-z0-9-]*$/.test(provider)) {
		out.add("PI_VISION_MODEL", "must be provider/model, e.g. deepseek/deepseek-flash, or off");
		return undefined;
	}
	return { provider, modelId };
}
