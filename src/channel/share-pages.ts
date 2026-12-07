import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { answerPage } from "../format/page-html.ts";
import type { TelegraphNode } from "../format/telegraph.ts";
import { errorSummary, type Logger } from "../runtime/log.ts";

/** Pages live in the data directory under this folder, one `<id>.html` each. */
export const PAGES_DIR = "pages";
/** 16 random bytes in base64url: an address nobody can guess. */
const ID = /^[A-Za-z0-9_-]{22}$/;
/** The headers of every page: no scripts, no outside content but https images, not indexed, no referrer. */
const PAGE_HEADERS = {
	"content-type": "text/html; charset=utf-8",
	"content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src https:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
	"x-content-type-options": "nosniff",
	"x-robots-tag": "noindex, nofollow",
	"referrer-policy": "no-referrer",
	"cache-control": "public, max-age=300",
};

export type SharePagesOptions = {
	/** The data directory; pages go in its `pages` folder. */
	readonly dataDir: string;
	/** The public address that reaches the server, without a trailing slash, e.g. `https://share.example.org`. */
	readonly baseUrl: string;
	/** The loopback port the server listens on; a reverse proxy forwards the public address to it. */
	readonly port: number;
	readonly log: Logger;
};

/**
 * Shared answers as HTML pages, served by the bot itself on a loopback port: `GET /<id>` gives the page, all else 404.
 * A page keeps the answer's tables, which Telegraph cannot show. Pages stay until someone deletes their files.
 */
export class SharePages {
	readonly #options: SharePagesOptions;
	readonly #dir: string;
	#server: Server | undefined;
	#listening = false;

	constructor(options: SharePagesOptions) {
		this.#options = options;
		this.#dir = join(options.dataDir, PAGES_DIR);
	}

	/** Whether the server listens, so a link to a page works. */
	get ready(): boolean {
		return this.#listening;
	}

	/** Save a page of `nodes` and give its public address. */
	async publish(title: string, shared: string, nodes: readonly TelegraphNode[]): Promise<string> {
		await mkdir(this.#dir, { recursive: true, mode: 0o700 });
		const id = randomBytes(16).toString("base64url");
		await writeFile(join(this.#dir, `${id}.html`), answerPage(title, shared, nodes), { mode: 0o600, flag: "wx" });
		return `${this.#options.baseUrl}/${id}`;
	}

	/** Start the server; a failure (a port in use) is logged and leaves `ready` false, so sharing uses Telegraph. */
	async start(): Promise<void> {
		const server = createServer((request, response) => {
			void this.#answer(request.method, request.url)
				.then(({ status, body }) => {
					const plain = { "content-type": "text/plain; charset=utf-8", ...(status === 405 ? { allow: "GET, HEAD" } : {}) };
					response.writeHead(status, status === 200 ? PAGE_HEADERS : plain);
					response.end(request.method === "HEAD" ? undefined : body);
				})
				// A socket closed mid-answer must not end the bot.
				.catch(() => response.destroy());
		});
		this.#server = server;
		await new Promise<void>((resolve) => {
			server.once("error", (error) => {
				this.#options.log.error("share_pages_failed", { port: this.#options.port, error: errorSummary(error) });
				resolve();
			});
			server.listen(this.#options.port, "127.0.0.1", () => {
				this.#listening = true;
				this.#options.log.info("share_pages_listening", { port: this.#options.port });
				resolve();
			});
		});
	}

	async stop(): Promise<void> {
		const server = this.#server;
		this.#server = undefined;
		this.#listening = false;
		if (server === undefined) return;
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}

	async #answer(method: string | undefined, url: string | undefined): Promise<{ status: number; body: string }> {
		if (method !== "GET" && method !== "HEAD") return { status: 405, body: "Method not allowed\n" };
		const id = (url ?? "").split("?")[0]?.replace(/^\/+/, "") ?? "";
		if (!ID.test(id)) return { status: 404, body: "Not found\n" };
		try {
			return { status: 200, body: await readFile(join(this.#dir, `${id}.html`), "utf8") };
		} catch {
			return { status: 404, body: "Not found\n" };
		}
	}
}
