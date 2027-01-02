import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { createWorkerClient } from "../../src/plugins/workers/rpc.ts";

/** A home-agent that forgets its sessions on `restart()`, as the real one does, and can drop one connection. */
async function fakeHomeAgent(port = 0, options: { breakOnce?: string; pings?: number } = {}) {
	let sessions = new Set<string>();
	let made = 0;
	let broken = 0;
	const tools: string[] = [];
	const server = createServer((req, res) => {
		let body = "";
		req.on("data", (chunk) => {
			body += chunk;
		});
		req.on("end", () => {
			const message = JSON.parse(body) as { id: number; method: string; params?: { name?: string } };
			if (message.method === "initialize") {
				const id = `s${++made}`;
				sessions.add(id);
				res.writeHead(200, { "content-type": "application/json", "mcp-session-id": id });
				res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {} }));
				return;
			}
			if (options.breakOnce !== undefined && message.params?.name === options.breakOnce && broken === 0) {
				// The tunnel broke under the request: the tool may have run, but no answer came back.
				broken++;
				req.socket.destroy();
				return;
			}
			if (!sessions.has(String(req.headers["mcp-session-id"]))) {
				res.writeHead(404, { "content-type": "application/json" });
				res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Session not found" } }));
				return;
			}
			tools.push(message.params?.name ?? "");
			const answer = JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { content: [{ text: '{"ok":true}' }] } });
			if (options.pings !== undefined) {
				// The real server sends a comment line every 15 s until the tool has answered.
				res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
				res.write(": ping - 2027-01-01 23:51:17.523051+00:00\r\n\r\n".repeat(options.pings));
				res.end(`event: message\r\ndata: ${answer}\r\n\r\n`);
				return;
			}
			res.writeHead(200, { "content-type": "application/json" });
			res.end(answer);
		});
	});
	await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
	return {
		url,
		tools,
		broken: () => broken,
		restart: () => {
			sessions = new Set();
		},
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}

test("worker rpc: after a home-agent restart the call goes once more on a new session", async () => {
	const phone = await fakeHomeAgent();
	try {
		const client = createWorkerClient(phone.url, "token");
		assert.deepEqual(await client.json("agent_status", {}), { ok: true });
		phone.restart();
		assert.deepEqual(await client.json("start_agent", { task: "hej" }), { ok: true });
		assert.deepEqual(phone.tools, ["agent_status", "start_agent"], "each tool ran once");
	} finally {
		await phone.close();
	}
});

test("worker rpc: while home-agent is down the call waits for it, and goes once it is up", async () => {
	const first = await fakeHomeAgent();
	const port = Number(new URL(first.url).port);
	await first.close();
	const client = createWorkerClient(first.url, "token", { downForMs: 5_000, downStepMs: 100 });
	const pending = client.json("send_to_agent", { worker_id: "w1", text: "Ja til alle" });
	await new Promise((resolve) => setTimeout(resolve, 400));
	const phone = await fakeHomeAgent(port);
	try {
		assert.deepEqual(await pending, { ok: true });
		assert.deepEqual(phone.tools, ["send_to_agent"], "the message arrived once");
	} finally {
		await phone.close();
	}
});

test("worker rpc: a home-agent that stays down fails the call after the wait", async () => {
	const gone = await fakeHomeAgent();
	await gone.close();
	const client = createWorkerClient(gone.url, "token", { downForMs: 300, downStepMs: 100 });
	await assert.rejects(client.json("agent_status", {}), /fetch failed/);
});

test("worker rpc: a read that lost its connection goes once more, and the read is the only thing that ran", async () => {
	const phone = await fakeHomeAgent(0, { breakOnce: "agent_result" });
	try {
		const client = createWorkerClient(phone.url, "token", { downForMs: 5_000, downStepMs: 50 });
		assert.deepEqual(
			await client.json("agent_result", { worker_id: "w1" }, undefined, { idempotent: true }),
			{ ok: true },
		);
		assert.equal(phone.broken(), 1, "the first attempt lost its connection");
		assert.deepEqual(phone.tools, ["agent_result"], "the tool answered once");
	} finally {
		await phone.close();
	}
});

test("worker rpc: a write is not sent again after its connection broke", async () => {
	const phone = await fakeHomeAgent(0, { breakOnce: "send_to_agent" });
	try {
		const client = createWorkerClient(phone.url, "token", { downForMs: 5_000, downStepMs: 50 });
		// The message may have arrived, so it must not be sent a second time: the error carries its socket code.
		await assert.rejects(client.json("send_to_agent", { worker_id: "w1", text: "Ja" }), /fetch failed \(\w+\)/);
		assert.equal(phone.broken(), 1, "one attempt only");
		assert.deepEqual(phone.tools, [], "the tool was not called twice");
	} finally {
		await phone.close();
	}
});

test("worker rpc: an event stream is read with and without ping lines before the answer", async () => {
	for (const pings of [0, 1, 3]) {
		const phone = await fakeHomeAgent(0, { pings });
		try {
			const client = createWorkerClient(phone.url, "token");
			assert.deepEqual(await client.json("start_agent", { task: "hej" }), { ok: true }, `${pings} pings`);
			assert.deepEqual(phone.tools, ["start_agent"], "the tool ran once");
		} finally {
			await phone.close();
		}
	}
});
