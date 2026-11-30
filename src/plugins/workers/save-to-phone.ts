import { readFile, stat } from "node:fs/promises";
import { basename, posix, resolve } from "node:path";
import { defineTool } from "@earendil-works/pi-durable";
import { bool, obj, opt, str } from "@earendil-works/pi-schema";
import { outsideText, realInside } from "../../agent/tools/path-guard.ts";
import { ChatSettings } from "../../channel/docs.ts";
import type { WorkerClient } from "./rpc.ts";

/** home-agent's put_project_file takes at most this much; Telegram's bot API gives files up to 20 MB. */
export const PUT_LIMIT_BYTES = 20 * 1024 * 1024;

/** The inbox name without its `<messageId>-` prefix: `458-tilbud.pdf` becomes `tilbud.pdf`. */
export function plainName(path: string): string {
	return basename(path).replace(/^\d+-/, "");
}

/** Where the file goes on the phone: `dest` inside the topic's project, or the file's plain name there. */
export function phoneTarget(file: string, dest: string | undefined, project: string | undefined): string {
	const given = dest === undefined || dest.trim() === "" ? plainName(file) : dest.trim();
	const name = given.endsWith("/") ? posix.join(given, plainName(file)) : given;
	return posix.isAbsolute(name) || project === undefined ? name : posix.join(project, name);
}

type Put = { path: string; bytes: number; replaced: boolean };

const answer = (value: string) => ({ output: [{ type: "text" as const, text: value }] });

/** `save_to_phone`: copies a file from the bot's working directory, any type, to the phone through home-agent. */
export function saveToPhoneTool(client: WorkerClient, workdir: string) {
	return defineTool({
		name: "save_to_phone",
		description:
			"Copy a file from your working directory (a file the user sent, saved under inbox/, or one you made) to the " +
			"phone, byte for byte: any type (PDF, image, zip, text). Use it when the user wants a file they sent in a " +
			"project folder on the phone; do not start a worker to look for it. At most 20 MB. An existing file on the " +
			"phone is kept unless overwrite is true.",
		parameters: obj({
			file: str({ minLength: 1, description: "The file in your working directory, e.g. inbox/2026-11-30/458-tilbud.pdf" }),
			dest: opt(
				str({
					description:
						"Optional: the path on the phone, relative to this chat's project (bilag/faktura.pdf), or absolute. " +
						"A path that ends with / is a folder. Default: the file's name in the project.",
				}),
			),
			overwrite: opt(bool({ description: "Optional: replace a file that is already there" })),
		}),
		replay: "unsafe",
		execute: async ({ file, dest, overwrite }, api, context) => {
			const absolute = resolve(workdir, file);
			const real = await realInside(absolute, [workdir]);
			if (real === undefined) return answer(outsideText(file));
			const info = await stat(real).catch(() => undefined);
			if (info === undefined || !info.isFile()) return answer(`Not a file: ${file}`);
			if (info.size > PUT_LIMIT_BYTES) {
				return answer(`${file} is ${info.size} bytes; the limit is ${PUT_LIMIT_BYTES}.`);
			}
			const project = (await api.snapshot(ChatSettings, api.conversationId, context))?.project;
			const target = phoneTarget(real, dest, project);
			const bytes = await readFile(real);
			const put = await client.json<Put>("put_project_file", {
				path: target,
				content_base64: bytes.toString("base64"),
				...(overwrite === true ? { overwrite: true } : {}),
			});
			return answer(`Saved ${put.bytes} bytes to ${put.path} on the phone${put.replaced ? " (replaced the old file)" : ""}.`);
		},
	});
}
