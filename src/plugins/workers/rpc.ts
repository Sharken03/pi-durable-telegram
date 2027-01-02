/** A small MCP client over Streamable HTTP: initialize once, then `tools/call`. It is what the workers plugin uses to
 * reach the phone's home-agent, so the bot never needs a shell of its own. */

type Answer = { result?: { content?: { text?: string }[]; isError?: boolean }; error?: { message?: string } };

export type CallOptions = {
	/** The call only reads: after a broken connection it may be sent again, since a second read changes nothing. */
	idempotent?: boolean;
};

export type WorkerClient = {
	/** The tool's result as text: a framed log for `agent_result`, JSON for the rest. */
	call(name: string, args: Record<string, unknown>, signal?: AbortSignal, options?: CallOptions): Promise<string>;
	/** The same, parsed: the tools of home-agent answer with JSON. */
	json<T = Record<string, unknown>>(
		name: string,
		args: Record<string, unknown>,
		signal?: AbortSignal,
		options?: CallOptions,
	): Promise<T>;
};

const TIMEOUT_MS = 60_000;

/** How long a refused connection is tried again: home-agent's supervisor starts it again about 15 s after it stops. */
const DOWN_FOR_MS = 30_000;
const DOWN_STEP_MS = 3_000;

/** home-agent answered 404 to the session: it restarted and forgot it, and ran nothing. */
class SessionGone extends Error {}

/** The connection was refused, so the request never reached home-agent and is safe to send again. */
function refused(error: unknown): boolean {
	return codeOf(error) === "ECONNREFUSED";
}

/** Socket codes of a connection that broke after it was open: the request may have reached home-agent. */
const BROKEN = new Set([
	"ECONNRESET",
	"EPIPE",
	"ETIMEDOUT",
	"UND_ERR_SOCKET",
	"UND_ERR_CLOSED",
	"UND_ERR_HEADERS_TIMEOUT",
	"UND_ERR_BODY_TIMEOUT",
	"EHOSTUNREACH",
	"ENETUNREACH",
]);

/** The socket code undici put in the cause of a failed fetch, if it gave one. */
function codeOf(error: unknown): string | undefined {
	const cause = error instanceof Error ? (error.cause as { code?: unknown } | undefined) : undefined;
	return typeof cause?.code === "string" ? cause.code : undefined;
}

/** The connection broke while the request was out, so home-agent may have run the tool already. */
function broke(error: unknown): boolean {
	const code = codeOf(error);
	return code !== undefined && BROKEN.has(code);
}

/** The error as it is, with its socket code in the message: a lost answer then says which way the connection went. */
function spelled(error: unknown): Error {
	const code = codeOf(error);
	if (!(error instanceof Error)) return new Error(String(error));
	if (code === undefined || error.message.endsWith(`(${code})`)) return error;
	return new Error(`${error.message} (${code})`, { cause: error });
}

export function createWorkerClient(
	url: string,
	token: string,
	options: { downForMs?: number; downStepMs?: number } = {},
): WorkerClient {
	let session: string | undefined;
	let nextId = 0;
	const downForMs = options.downForMs ?? DOWN_FOR_MS;
	const downStepMs = options.downStepMs ?? DOWN_STEP_MS;

	/** fetch, sent again while home-agent refuses the connection, for at most `downForMs`. */
	async function reach(init: RequestInit, signal: AbortSignal | undefined): Promise<Response> {
		const until = Date.now() + downForMs;
		for (;;) {
			try {
				return await fetch(url, init);
			} catch (error) {
				if (!refused(error) || Date.now() + downStepMs > until || signal?.aborted === true) throw error;
				await new Promise((resolve) => setTimeout(resolve, downStepMs));
			}
		}
	}

	async function post(body: unknown, signal?: AbortSignal): Promise<Answer> {
		const sent = await reach({
			method: "POST",
			headers: {
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
				authorization: `Bearer ${token}`,
				...(session === undefined ? {} : { "mcp-session-id": session }),
			},
			body: JSON.stringify(body),
			signal: signal ?? AbortSignal.timeout(TIMEOUT_MS),
		}, signal);
		const found = sent.headers.get("mcp-session-id");
		if (found !== null) session = found;
		if (!sent.ok) {
			// A session the server forgot is not an error: the next call makes a new one.
			const forgot = session !== undefined && (sent.status === 404 || sent.status === 400);
			if (forgot) session = undefined;
			const error = new Error(`home-agent answered ${sent.status}: ${(await sent.text()).slice(0, 200)}`);
			throw forgot && sent.status === 404 ? new SessionGone(error.message) : error;
		}
		// Streamable HTTP answers either a JSON body or an SSE stream with the JSON in `data:`. The header says which:
		// a slow answer starts with `: ping` comment lines, so the first characters do not.
		const text = await sent.text();
		const stream = sent.headers.get("content-type")?.toLowerCase().startsWith("text/event-stream") === true;
		const payload = stream ? dataOf(text) : text;
		if (payload.trim() === "") return {};
		try {
			return JSON.parse(payload) as Answer;
		} catch {
			throw new Error(`home-agent sent something that is not JSON: ${payload.slice(0, 200)}`);
		}
	}

	async function initialize(signal?: AbortSignal): Promise<void> {
		session = undefined;
		await post(
			{
				jsonrpc: "2.0",
				id: ++nextId,
				method: "initialize",
				params: {
					protocolVersion: "2025-06-18",
					capabilities: {},
					clientInfo: { name: "pi-durable-telegram", version: "1" },
				},
			},
			signal,
		);
	}

	async function call(
		name: string,
		args: Record<string, unknown>,
		signal?: AbortSignal,
		options: CallOptions = {},
	): Promise<string> {
		// A read whose connection broke is sent again for as long as a refused one is: the answer is already written
		// on the phone, and the connection, not the tool, was the thing that failed.
		const until = options.idempotent === true ? Date.now() + downForMs : 0;
		for (let attempt = 0; ; attempt++) {
			let answer: Answer;
			try {
				if (session === undefined) await initialize(signal);
				answer = await post(
					{ jsonrpc: "2.0", id: ++nextId, method: "tools/call", params: { name, arguments: args } },
					signal,
				);
			} catch (error) {
				// A restarted home-agent answers 404 to the old session before it runs the tool, so the call is
				// safe to send once more on a new session.
				if (error instanceof SessionGone && attempt === 0) continue;
				if (options.idempotent === true && broke(error) && Date.now() + downStepMs <= until && signal?.aborted !== true) {
					await new Promise((resolve) => setTimeout(resolve, downStepMs));
					// The session may have gone with the connection; the call makes a new one.
					session = undefined;
					continue;
				}
				throw spelled(error);
			}
			if (answer.error !== undefined) throw new Error(`home-agent: ${answer.error.message ?? "the call failed"}`);
			const content = answer.result?.content?.[0]?.text ?? "";
			if (answer.result?.isError === true) throw new Error(content === "" ? `${name} failed` : content);
			return content;
		}
	}

	return {
		call,
		async json<T>(name: string, args: Record<string, unknown>, signal?: AbortSignal, options?: CallOptions): Promise<T> {
			const text = await call(name, args, signal, options);
			try {
				return JSON.parse(text) as T;
			} catch {
				throw new Error(`${name} did not answer with JSON: ${text.slice(0, 200)}`);
			}
		},
	};
}

/** The JSON of the first `data:` line in an SSE body. */
function dataOf(text: string): string {
	for (const line of text.split(/\r?\n/)) {
		if (line.startsWith("data: ")) return line.slice(6);
	}
	return "";
}
