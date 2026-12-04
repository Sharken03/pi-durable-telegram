import { randomBytes } from "node:crypto";
import { mkdir, open, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { TelegramPort } from "./port.ts";

export const DOWNLOAD_LIMIT_BYTES = 20 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 60_000;
/** The pause before the second and last attempt after a network error. */
const RETRY_DELAY_MS = 2000;
const NETWORK = "network error";

/** A download failure whose message is safe to log and show: no URL, no cause. */
export class DownloadError extends Error {
	/** What failed in a network error, without URL or token: Node's error code or the failed Bot API call. */
	readonly detail: string | undefined;
	/** A network error: worth a second attempt. */
	readonly network: boolean;
	constructor(reason: string, detail?: string) {
		super(`download failed: ${reason}`);
		this.name = "DownloadError";
		this.detail = detail;
		this.network = reason === NETWORK;
	}
}

type Source = {
	port: TelegramPort;
	fileId: string;
	limit?: number;
	signal?: AbortSignal;
	/** Called before the second attempt after a network error. */
	onRetry?: (error: DownloadError) => void;
	retryDelayMs?: number;
};

/** Download a Telegram file into memory, enforcing the size limit while reading. */
export async function downloadToMemory(source: Source): Promise<Uint8Array> {
	return withRetry(source, async () => {
		const chunks: Uint8Array[] = [];
		await streamFile(source, async (chunk) => {
			chunks.push(chunk);
		});
		return Buffer.concat(chunks);
	});
}

/** Download a Telegram file to `dest` through a `.part` file and an atomic rename; the part is removed on failure. */
export async function downloadToFile(source: Source, dest: string): Promise<number> {
	await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
	return withRetry(source, () => downloadOnce(source, dest));
}

/** Run `attempt` again once, after a pause, when it fails with a network error. */
async function withRetry<T>(source: Source, attempt: () => Promise<T>): Promise<T> {
	try {
		return await attempt();
	} catch (error) {
		if (!(error instanceof DownloadError) || !error.network || source.signal?.aborted === true) throw error;
		source.onRetry?.(error);
		await sleep(source.retryDelayMs ?? RETRY_DELAY_MS, undefined, { signal: source.signal });
		return attempt();
	}
}

async function downloadOnce(source: Source, dest: string): Promise<number> {
	const part = `${dest}.${randomBytes(4).toString("hex")}.part`;
	const handle = await open(part, "w", 0o600);
	let size = 0;
	try {
		size = await streamFile(source, async (chunk) => {
			await handle.write(chunk);
		});
		await handle.close();
		await rename(part, dest);
		return size;
	} catch (error) {
		await handle.close().catch(() => undefined);
		await unlink(part).catch(() => undefined);
		throw error;
	}
}

async function streamFile(source: Source, sink: (chunk: Uint8Array) => Promise<void>): Promise<number> {
	const limit = source.limit ?? DOWNLOAD_LIMIT_BYTES;
	const timeout = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
	const signal = source.signal === undefined ? timeout : AbortSignal.any([timeout, source.signal]);
	try {
		const file = await source.port.getFile(source.fileId, signal);
		if ((file.size ?? 0) > limit) throw new DownloadError("file is too big");
		const response = await source.port.downloadFile(file.path, signal);
		if (!response.ok || response.body === null) throw new DownloadError(`HTTP ${response.status}`);
		return await pump(response.body, limit, sink);
	} catch (error) {
		throw safeError(error, timeout.aborted);
	}
}

async function pump(
	body: ReadableStream<Uint8Array>,
	limit: number,
	sink: (chunk: Uint8Array) => Promise<void>,
): Promise<number> {
	let size = 0;
	for await (const chunk of body) {
		size += chunk.byteLength;
		if (size > limit) throw new DownloadError("file is too big");
		await sink(chunk);
	}
	return size;
}

function safeError(error: unknown, timedOut: boolean): Error {
	if (error instanceof DownloadError) return error;
	if (timedOut) return new DownloadError("timeout");
	if (error instanceof Error && error.name === "TelegramApiError") return new DownloadError(error.message);
	return new DownloadError(NETWORK, detailOf(error));
}

/** Node's error code from the error or its causes; for a Bot API call, its token-free message. */
function detailOf(error: unknown): string | undefined {
	if (error instanceof Error && (error.name === "TelegramUnavailable" || error.name === "TelegramUnknown"))
		return error.message;
	let at: unknown = error;
	for (let depth = 0; at instanceof Error && depth < 4; depth++) {
		const code = (at as { code?: unknown }).code;
		if (typeof code === "string" && /^[A-Z][A-Z0-9_]*$/.test(code)) return code;
		at = at.cause;
	}
	return undefined;
}
