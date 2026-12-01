import type { Context } from "@earendil-works/chord/context";
import {
	defineTool,
	type ToolExecutionApi,
	type ToolExecutionResult,
	type ToolRegistration,
} from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { makeOnPhone, resolveProject } from "./commands/project.ts";
import { ChatSettings } from "./docs.ts";

type Args = { path: string };

const parameters = obj({
	path: str({
		description:
			"The project directory on the phone: a path relative to the phone's projects directory (for example chats/strandvaenget39/vinduer), or an absolute path inside it. A missing directory is made. When the user names a part of a project (\"SV: økonomi\", \"Strandvænget: vinduer\"), this is the part's subfolder (chats/strandvaenget39/oekonomi), not the project's main folder.",
	}),
});

/**
 * `set_project` lets the agent do what `/project <path>` does: the user names a project in plain words, and the agent
 * picks the directory and sets it for this chat or topic. The same path rules as `/project` apply.
 */
export function createSetProjectTool(deps: { phoneProjects: string }): ToolRegistration {
	return defineTool({
		name: "set_project",
		description:
			"Set the project directory on the phone for this chat or topic, as /project does. Use it when the user names a project and the chat does not work there yet. A topic about one part of a project works in that part's subfolder: lower case, æ/ø/å as ae/oe/aa, no spaces. The new directory applies from the next tool call on.",
		parameters,
		// Setting the same directory twice gives the same state, so a replay after a crash is harmless.
		replay: "safe",
		execute: (args, api, context) => setProject(args, api, context, deps.phoneProjects),
	}) as unknown as ToolRegistration;
}

async function setProject(
	args: Args,
	api: ToolExecutionApi,
	context: Context,
	root: string,
): Promise<ToolExecutionResult> {
	const target = resolveProject(root, args.path.trim());
	if (target.problem !== undefined) return failure(target.problem);
	const problem = await makeOnPhone(target.path);
	if (problem !== undefined) return failure(problem);
	await api.commit(async (tx) => {
		const doc = await tx.doc(ChatSettings, api.conversationId);
		doc.project = target.path;
	}, context);
	return { output: [{ type: "text", text: `Project: ${target.path}` }] };
}

function failure(text: string): ToolExecutionResult {
	return { output: [{ type: "text", text }], isError: true };
}
