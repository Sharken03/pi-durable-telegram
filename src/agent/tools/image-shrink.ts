import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fitImage } from "@earendil-works/pi-durable/images/fit";
import type { ImageLimits, ImageProcessor } from "@earendil-works/pi-durable/tools";
import { cachePath, type FileCache, inWorkDir, isCached, type SourceId, store } from "./file-cache.ts";

/** Larger image files are not decoded (the Bot API's download limit is 20 MB). */
export const MAX_SHRINK_BYTES = 50 * 1_048_576;
const HEADER_BYTES = 64 * 1024;

/** A copy of an image made small enough for the model, in the file cache. */
export type ShrunkImage = {
	readonly path: string;
	readonly size: number;
	readonly header: Uint8Array;
};

/**
 * Fit an image that is too large for the model to `limits` with `processor` (pi-images in a worker thread), or reuse
 * the copy in the cache. Returns a text saying why there is no copy when the file is too large to decode, cannot be
 * read or cannot be prepared.
 */
export async function shrinkImage(
	source: SourceId,
	mime: string,
	limits: ImageLimits,
	processor: ImageProcessor,
	cache: FileCache,
): Promise<ShrunkImage | string> {
	if (source.size > MAX_SHRINK_BYTES) return `the file is larger than ${MAX_SHRINK_BYTES / 1_048_576} MB`;
	const variant = `fit-${limits.maxWidth}x${limits.maxHeight}-${limits.maxBytes}`;
	for (const ext of ["jpg", "png"]) {
		const target = cachePath(cache, source, `${variant}.${ext}`);
		if (await isCached(target)) return shrunk(target);
	}
	const bytes = await readFile(source.path).catch(() => undefined);
	if (bytes === undefined) return "the file could not be read";
	const fitted = await fitImage(bytes, mime, limits, processor).catch(() => undefined);
	if (fitted === undefined) return "the image could not be prepared";
	if (fitted.kind === "omitted") return fitted.note;
	const ext = fitted.image.mimeType === "image/png" ? "png" : "jpg";
	const target = cachePath(cache, source, `${variant}.${ext}`);
	await inWorkDir(cache, async (dir) => {
		const file = join(dir, `fit.${ext}`);
		await writeFile(file, Buffer.from(fitted.image.data, "base64"));
		await store(cache, file, target);
	});
	return shrunk(target);
}

async function shrunk(path: string): Promise<ShrunkImage> {
	const bytes = await readFile(path);
	return { path, size: bytes.length, header: bytes.subarray(0, HEADER_BYTES) };
}
