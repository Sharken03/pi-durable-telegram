import type { TelegraphNode } from "../format/telegraph.ts";

/** Telegraph's API (telegra.ph): pages need an account's token, which `createAccount` gives without a login. */
export const TELEGRAPH_ORIGIN = "https://api.telegra.ph";
const TIMEOUT_MS = 20_000;
/** Telegraph refuses a page whose content is bigger than 64 KB. */
export const TELEGRAPH_CONTENT_BYTES = 64 * 1024;

export class TelegraphError extends Error {}

export type TelegraphOptions = {
	/** An account's token (tests); without it the first page creates an account. */
	readonly token?: string;
	readonly origin?: string;
	readonly fetch?: typeof fetch;
};

/**
 * Publish pages on Telegraph. The page's address comes from its title, and Telegraph writes a letter such as "æ" as
 * `%C3%A6` there: so the page is made with an ASCII title, then edited to its real title; the address stays.
 */
export class Telegraph {
	readonly #options: TelegraphOptions;
	#token: Promise<string> | undefined;

	constructor(options: TelegraphOptions = {}) {
		this.#options = options;
		if (options.token !== undefined && options.token !== "") this.#token = Promise.resolve(options.token);
	}

	/** Publish `content` under `title` (cut to 256 characters); the page's URL. */
	async publish(title: string, content: readonly TelegraphNode[], signal?: AbortSignal): Promise<string> {
		const json = JSON.stringify(content);
		if (Buffer.byteLength(json) > TELEGRAPH_CONTENT_BYTES) throw new TelegraphError("the answer is too long for a Telegraph page");
		const token = await this.#account(signal);
		const name = [...title.trim()].slice(0, 256).join("") || "Answer";
		const page = await this.#call<{ path: string; url: string }>(
			"createPage",
			{ access_token: token, title: asciiTitle(name), author_name: "Orkestrator", content: json },
			signal,
		);
		if (asciiTitle(name) !== name) {
			// The page exists already: a failed edit leaves it with the ASCII title, and the link still works.
			await this.#call("editPage", { access_token: token, path: page.path, title: name, author_name: "Orkestrator", content: json }, signal).catch(
				() => undefined,
			);
		}
		return page.url;
	}

	#account(signal?: AbortSignal): Promise<string> {
		this.#token ??= this.#call<{ access_token: string }>(
			"createAccount",
			{ short_name: "Orkestrator", author_name: "Orkestrator" },
			signal,
		).then((account) => account.access_token);
		// A failed sign-up is tried again at the next page.
		this.#token.catch(() => {
			this.#token = undefined;
		});
		return this.#token;
	}

	async #call<T>(method: string, fields: Record<string, string>, signal?: AbortSignal): Promise<T> {
		const run = this.#options.fetch ?? fetch;
		const timeout = AbortSignal.timeout(TIMEOUT_MS);
		const response = await run(`${this.#options.origin ?? TELEGRAPH_ORIGIN}/${method}`, {
			method: "POST",
			body: new URLSearchParams(fields),
			signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
		});
		if (!response.ok) throw new TelegraphError(`Telegraph ${method}: HTTP ${response.status}`);
		const body = (await response.json()) as { ok: boolean; result?: T; error?: string };
		if (!body.ok || body.result === undefined) throw new TelegraphError(`Telegraph ${method}: ${body.error ?? "no result"}`);
		return body.result;
	}
}

const DANISH: Readonly<Record<string, string>> = { æ: "ae", ø: "oe", å: "aa", Æ: "Ae", Ø: "Oe", Å: "Aa", ß: "ss" };

/** The title in ASCII letters for the page's address: Danish letters spelled out, accents dropped, the rest removed. */
export function asciiTitle(title: string): string {
	const spelled = title.replace(/[æøåÆØÅß]/g, (letter) => DANISH[letter] ?? letter).normalize("NFKD").replace(/[̀-ͯ]/g, "");
	const ascii = spelled.replace(/[^\x20-\x7e]/g, "").replace(/\s+/g, " ").trim();
	return ascii === "" ? "Answer" : ascii;
}
