import assert from "node:assert/strict";
import { request as httpRequest, type IncomingHttpHeaders, type IncomingMessage } from "node:http";
import { test } from "node:test";
import {
	DEFAULT_PRE_DETACH_MS,
	DEFAULT_PROGRESS_INTERVAL_MS,
	MCP_TOKEN_HEADER,
	McpBridgeServer,
	type McpBridgeServerOptions,
	type ParkedMcpCall,
} from "../src/mcp-server.ts";
import { projectPiTools, type ProjectedTool } from "../src/tools.ts";

interface HttpResult {
	status: number;
	headers: IncomingHttpHeaders;
	body: string;
}

interface JsonRpcMessage {
	jsonrpc?: string;
	id?: number | string;
	method?: string;
	params?: Record<string, unknown>;
	result?: {
		protocolVersion?: string;
		capabilities?: Record<string, unknown>;
		serverInfo?: Record<string, unknown>;
		tools?: Array<Record<string, unknown>>;
		content?: Array<Record<string, unknown>>;
		isError?: boolean;
	};
	error?: { code?: number; message?: string };
}

interface RequestOptions {
	method?: string;
	path?: string;
	body?: string;
	token?: string | null;
	host?: string;
	headers?: Record<string, string>;
}

interface SseClient {
	text(): string;
	waitFor(predicate: (text: string) => boolean, label: string, timeoutMs?: number): Promise<string>;
	close(): void;
}

const echoTool: ProjectedTool = {
	mcpName: "echo",
	piName: "echo",
	description: "Echo input",
	inputSchema: { type: "object", properties: { text: { type: "string" } } },
};

const delegateTool: ProjectedTool = {
	mcpName: "delegate",
	piName: "delegate",
	description: "Delegate work",
	inputSchema: { type: "object", properties: { task: { type: "string" } } },
};

function rpcBody(id: number | string, method: string, params?: Record<string, unknown>): string {
	return JSON.stringify({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) });
}

function sendRequest(server: McpBridgeServer, options: RequestOptions = {}): Promise<HttpResult> {
	const target = new URL(server.url);
	const headers: Record<string, string> = { ...(options.headers ?? {}) };
	if (options.token !== null) headers[MCP_TOKEN_HEADER] = options.token ?? server.authToken;
	if (options.host !== undefined) headers.host = options.host;
	const body = options.body;
	if (body !== undefined && !Object.keys(headers).some((key) => key.toLowerCase() === "content-length")) {
		headers["content-length"] = String(Buffer.byteLength(body));
	}
	const path = options.path ?? target.pathname;
	return new Promise<HttpResult>((resolve, reject) => {
		const req = httpRequest(
			{
				hostname: target.hostname,
				port: Number(target.port),
				path,
				method: options.method ?? "POST",
				headers,
			},
			(res: IncomingMessage) => {
				const chunks: Buffer[] = [];
				res.on("data", (chunk: Buffer) => chunks.push(chunk));
				res.on("end", () => {
					resolve({
						status: res.statusCode ?? 0,
						headers: res.headers,
						body: Buffer.concat(chunks).toString("utf8"),
					});
				});
				res.on("error", reject);
			},
		);
		req.on("error", reject);
		if (body !== undefined) req.write(body);
		req.end();
	});
}

function openSse(server: McpBridgeServer): Promise<SseClient> {
	const target = new URL(server.url);
	return new Promise<SseClient>((resolve, reject) => {
		let buffer = "";
		let response: IncomingMessage | undefined;
		const waiters = new Set<{
			predicate: (text: string) => boolean;
			resolve: (text: string) => void;
			reject: (error: Error) => void;
			timer: ReturnType<typeof setTimeout>;
		}>();
		const flush = () => {
			for (const waiter of [...waiters]) {
				if (!waiter.predicate(buffer)) continue;
				clearTimeout(waiter.timer);
				waiters.delete(waiter);
				waiter.resolve(buffer);
			}
		};
		const rejectWaiters = (error: Error) => {
			for (const waiter of [...waiters]) {
				clearTimeout(waiter.timer);
				waiters.delete(waiter);
				waiter.reject(error);
			}
		};
		const req = httpRequest(
			{
				hostname: target.hostname,
				port: Number(target.port),
				path: target.pathname,
				method: "GET",
				headers: {
					[MCP_TOKEN_HEADER]: server.authToken,
					accept: "text/event-stream",
				},
			},
			(res: IncomingMessage) => {
				response = res;
				if ((res.statusCode ?? 0) !== 200) {
					const chunks: Buffer[] = [];
					res.on("data", (chunk: Buffer) => chunks.push(chunk));
					res.on("end", () => {
						reject(new Error(`SSE request failed (${res.statusCode}): ${Buffer.concat(chunks).toString("utf8")}`));
					});
					return;
				}
				res.setEncoding("utf8");
				res.on("data", (chunk: string) => {
					buffer += chunk;
					flush();
				});
				res.on("error", rejectWaiters);
				resolve({
					text: () => buffer,
					waitFor: (predicate, label, timeoutMs = 2_000) =>
						new Promise<string>((resolveWait, rejectWait) => {
							if (predicate(buffer)) {
								resolveWait(buffer);
								return;
							}
							const waiter = {
								predicate,
								resolve: resolveWait,
								reject: rejectWait,
								timer: setTimeout(() => {
									waiters.delete(waiter);
									rejectWait(new Error(`Timed out waiting for ${label}. SSE buffer:\n${buffer}`));
								}, timeoutMs),
							};
							waiters.add(waiter);
						}),
					close: () => {
						rejectWaiters(new Error("SSE client closed"));
						response?.destroy();
						req.destroy();
					},
				});
			},
		);
		req.on("error", (error) => {
			if (response) rejectWaiters(error);
			else reject(error);
		});
		req.end();
	});
}

function parseSseJson(text: string): JsonRpcMessage[] {
	const messages: JsonRpcMessage[] = [];
	for (const block of text.split("\n\n")) {
		const data = block
			.split("\n")
			.filter((line) => line.startsWith("data:"))
			.map((line) => line.slice(5).trimStart())
			.join("\n");
		if (!data) continue;
		try {
			messages.push(JSON.parse(data) as JsonRpcMessage);
		} catch {
			// Ignore an incomplete trailing frame.
		}
	}
	return messages;
}

function countOccurrences(text: string, needle: string): number {
	let count = 0;
	let index = text.indexOf(needle);
	while (index !== -1) {
		count += 1;
		index = text.indexOf(needle, index + needle.length);
	}
	return count;
}

function countMethod(text: string, method: string): number {
	return parseSseJson(text).filter((message) => message.method === method).length;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(predicate: () => boolean, label: string, timeoutMs = 1_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
		await sleep(5);
	}
}

async function startedServer(options?: McpBridgeServerOptions): Promise<McpBridgeServer> {
	const server = new McpBridgeServer(options);
	await server.start();
	return server;
}

test("exports documented default timer constants", () => {
	assert.equal(DEFAULT_PRE_DETACH_MS, 0);
	assert.equal(DEFAULT_PROGRESS_INTERVAL_MS, 15_000);
});

test("rejects non-loopback Origin headers with 403 and allows loopback or absent Origin", async () => {
	const server = await startedServer();
	try {
		const body = rpcBody(1, "initialize", {});
		const evil = await sendRequest(server, { body, headers: { origin: "https://evil.example" } });
		assert.equal(evil.status, 403);

		const loopback = await sendRequest(server, { body, headers: { origin: "http://localhost:3000" } });
		assert.equal(loopback.status, 200);
	} finally {
		await server.stop();
	}
});

test("rejects unauthorized requests with 401", async () => {
	const server = await startedServer();
	try {
		const body = rpcBody(1, "initialize", {});
		const missing = await sendRequest(server, { token: null, body });
		assert.equal(missing.status, 401);
		assert.equal(missing.headers["content-type"], "application/json");
		assert.deepEqual(JSON.parse(missing.body), { error: "Unauthorized" });

		const wrong = await sendRequest(server, { token: "not-the-token", body });
		assert.equal(wrong.status, 401);
	} finally {
		await server.stop();
	}
});

test("rejects non-loopback Host headers with 403 and accepts loopback hosts", async () => {
	const server = await startedServer();
	try {
		const body = rpcBody(1, "initialize", {});
		for (const host of ["evil.example:4444", "127.0.0.1.evil.example", "localhost.evil.example", "10.0.0.2:80"]) {
			const rejected = await sendRequest(server, { host, body });
			assert.equal(rejected.status, 403, `expected 403 for Host ${host}`);
			assert.equal(rejected.headers["content-type"], "application/json");
			assert.match(rejected.body, /loopback/i);
		}

		for (const host of ["127.0.0.1", "localhost", "localhost:4321", "[::1]", "[::1]:4321"]) {
			const accepted = await sendRequest(server, { host, body });
			assert.equal(accepted.status, 200, `expected 200 for Host ${host}`);
			const rpc = JSON.parse(accepted.body) as JsonRpcMessage;
			assert.ok(rpc.result?.protocolVersion);
		}
	} finally {
		await server.stop();
	}
});

test("returns 404 for /.well-known/ OAuth probes without auth", async () => {
	const server = await startedServer();
	try {
		const result = await sendRequest(server, {
			method: "GET",
			path: "/.well-known/oauth-authorization-server",
			token: null,
		});
		assert.equal(result.status, 404);
	} finally {
		await server.stop();
	}
});

test("rejects request bodies over the size limit with 413", async () => {
	const server = await startedServer();
	try {
		const oversized = `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"padding":"${"x".repeat(4 * 1024 * 1024 + 1024)}"}}`;
		const result = await sendRequest(server, { body: oversized });
		assert.equal(result.status, 413);
		assert.equal(result.headers["content-type"], "application/json");
		const errorBody = JSON.parse(result.body) as { error?: string };
		assert.match(errorBody.error ?? "", /exceeded limit/i);
	} finally {
		await server.stop();
	}
});

test("initialize and tools/list advertise projected tools with alwaysLoad metadata", async () => {
	const server = await startedServer();
	try {
		assert.equal(await server.updateTools([echoTool]), true);
		const initResult = await sendRequest(server, { body: rpcBody(1, "initialize", {}) });
		assert.equal(initResult.status, 200);
		const initRpc = JSON.parse(initResult.body) as JsonRpcMessage;
		assert.equal(initRpc.jsonrpc, "2.0");
		assert.equal(initRpc.id, 1);
		assert.equal(initRpc.result?.serverInfo?.name, "host");
		assert.equal(initRpc.result?.protocolVersion, "2025-11-25");
		assert.deepEqual(initRpc.result?.capabilities, { tools: { listChanged: true } });

		const listResult = await sendRequest(server, { body: rpcBody(2, "tools/list") });
		assert.equal(listResult.status, 200);
		const listRpc = JSON.parse(listResult.body) as JsonRpcMessage;
		assert.deepEqual(listRpc.result?.tools, [
			{
				name: "echo",
				description: "Echo input",
				inputSchema: { type: "object", properties: { text: { type: "string" } } },
				_meta: { "antigravity/alwaysLoad": true },
			},
		]);
	} finally {
		await server.stop();
	}
});

test("updateTools pushes notifications/tools/list_changed over SSE and resolves on tools/list refetch", async () => {
	const server = await startedServer();
	let sse: SseClient | undefined;
	try {
		await server.updateTools([echoTool]);
		sse = await openSse(server);
		const updatePromise = server.updateTools([echoTool, delegateTool], 1_500);
		await sse.waitFor(
			(text) => countMethod(text, "notifications/tools/list_changed") > 0,
			"notifications/tools/list_changed",
		);
		const changed = parseSseJson(sse.text()).find((message) => message.method === "notifications/tools/list_changed");
		assert.equal(changed?.jsonrpc, "2.0");
		assert.match(sse.text(), /event: message\ndata: /);

		const listResult = await sendRequest(server, { body: rpcBody(3, "tools/list") });
		const names = ((JSON.parse(listResult.body) as JsonRpcMessage).result?.tools ?? []).map((tool) => tool.name);
		assert.deepEqual(names, ["echo", "delegate"]);

		const refetchedAt = Date.now();
		assert.equal(await updatePromise, true);
		assert.ok(Date.now() - refetchedAt < 500, "updateTools should resolve from the refetch, not its timeout");
	} finally {
		sse?.close();
		await server.stop();
	}
});

test("tools/call parks, resolves text and image content, and reports isError", async () => {
	const server = await startedServer({ preDetachMs: 0, progressIntervalMs: 0 });
	try {
		await server.updateTools([echoTool]);
		let parked: ParkedMcpCall | undefined;
		server.setParkHandler((call) => {
			parked = call;
			return true;
		});

		const firstResponse = sendRequest(server, {
			body: rpcBody(7, "tools/call", { name: "echo", arguments: { text: "hi" } }),
		});
		await waitUntil(() => parked !== undefined, "first tools/call park");
		assert.equal(server.openParkCount, 1);
		const firstCall = parked!;
		assert.equal(firstCall.mcpName, "echo");
		assert.equal(firstCall.piName, "echo");
		assert.deepEqual(firstCall.args, { text: "hi" });

		firstCall.resolve({
			content: [
				{ type: "text", text: "hello" },
				{ type: "image", data: "AAAA", mimeType: "image/png" },
			],
			isError: false,
		});
		const firstResult = await firstResponse;
		assert.equal(firstResult.status, 200);
		const firstRpc = JSON.parse(firstResult.body) as JsonRpcMessage;
		assert.equal(firstRpc.id, 7);
		assert.deepEqual(firstRpc.result?.content, [
			{ type: "text", text: "hello" },
			{ type: "image", data: "AAAA", mimeType: "image/png" },
		]);
		assert.notEqual(firstRpc.result?.isError, true);
		assert.equal(server.openParkCount, 0);

		parked = undefined;
		const secondResponse = sendRequest(server, {
			body: rpcBody(8, "tools/call", { name: "echo", arguments: {} }),
		});
		await waitUntil(() => parked !== undefined, "second tools/call park");
		parked!.reject("tool failed");
		const secondRpc = JSON.parse((await secondResponse).body) as JsonRpcMessage;
		assert.equal(secondRpc.id, 8);
		assert.equal(secondRpc.result?.isError, true);
		assert.deepEqual(secondRpc.result?.content, [{ type: "text", text: "tool failed" }]);
		assert.equal(server.openParkCount, 0);
	} finally {
		await server.stop();
	}
});

test("emits notifications/progress over SSE while a park is open with a progressToken", async () => {
	const server = await startedServer({ preDetachMs: 0, progressIntervalMs: 25 });
	let sse: SseClient | undefined;
	try {
		await server.updateTools([echoTool]);
		sse = await openSse(server);
		let parked: ParkedMcpCall | undefined;
		server.setParkHandler((call) => {
			parked = call;
			return true;
		});

		for (const token of ["token-1", 42]) {
			parked = undefined;
			const response = sendRequest(server, {
				body: rpcBody(9, "tools/call", {
					name: "echo",
					arguments: {},
					_meta: { progressToken: token },
				}),
			});
			await waitUntil(() => parked !== undefined, "progress tools/call park");
			await sse.waitFor(
				(text) =>
					parseSseJson(text).some(
						(message) =>
							message.method === "notifications/progress" &&
							message.params?.progressToken === token &&
							typeof message.params?.progress === "number" &&
							message.params.progress >= 1,
					),
				`notifications/progress for ${String(token)}`,
			);
			const progressMessage: JsonRpcMessage | undefined = parseSseJson(sse.text()).find(
				(message) => message.method === "notifications/progress" && message.params?.progressToken === token,
			);
			assert.equal(progressMessage?.jsonrpc, "2.0");
			assert.equal(progressMessage?.method, "notifications/progress");
			assert.equal(typeof progressMessage?.params?.progress, "number");
			assert.match(String(progressMessage?.params?.message), /still running/i);

			parked!.resolve({ content: [{ type: "text", text: "done" }], isError: false });
			const rpc = JSON.parse((await response).body) as JsonRpcMessage;
			assert.deepEqual(rpc.result?.content, [{ type: "text", text: "done" }]);
			assert.equal(server.openParkCount, 0);
		}

		await sleep(60);
		const progressCount = countMethod(sse.text(), "notifications/progress");
		await sleep(100);
		assert.equal(countMethod(sse.text(), "notifications/progress"), progressCount, "progress timer should stop after resolution");
	} finally {
		sse?.close();
		await server.stop();
	}
});

test("emits SSE : keepalive comments while a park is open without a progressToken", async () => {
	const server = await startedServer({ preDetachMs: 0, progressIntervalMs: 25 });
	let sse: SseClient | undefined;
	try {
		await server.updateTools([echoTool]);
		sse = await openSse(server);
		let parked: ParkedMcpCall | undefined;
		server.setParkHandler((call) => {
			parked = call;
			return true;
		});

		const response = sendRequest(server, {
			body: rpcBody(10, "tools/call", { name: "echo", arguments: {} }),
		});
		await waitUntil(() => parked !== undefined, "keepalive tools/call park");
		await sse.waitFor((text) => text.includes(": keepalive\n\n"), "SSE keepalive comment");
		assert.equal(countMethod(sse.text(), "notifications/progress"), 0);

		parked!.resolve({ content: [{ type: "text", text: "done" }], isError: false });
		await response;
		assert.equal(server.openParkCount, 0);

		await sleep(60);
		const keepaliveCount = countOccurrences(sse.text(), ": keepalive\n\n");
		await sleep(100);
		assert.equal(
			countOccurrences(sse.text(), ": keepalive\n\n"),
			keepaliveCount,
			"keepalive timer should stop after resolution",
		);
	} finally {
		sse?.close();
		await server.stop();
	}
});

test("pre-detach timer settles the park cleanly, cancels the backend park, and clears timers", async () => {
	const preDetachMs = 120;
	const server = await startedServer({ preDetachMs, progressIntervalMs: 25 });
	let sse: SseClient | undefined;
	try {
		await server.updateTools([echoTool]);
		sse = await openSse(server);
		let parked: ParkedMcpCall | undefined;
		const cancelled: string[] = [];
		server.setParkHandler(
			(call) => {
				parked = call;
				return true;
			},
			(callId) => cancelled.push(callId),
		);

		const response = await sendRequest(server, {
			body: rpcBody(11, "tools/call", {
				name: "echo",
				arguments: {},
				_meta: { progressToken: "detach-token" },
			}),
		});
		assert.equal(response.status, 200);
		const rpc = JSON.parse(response.body) as JsonRpcMessage;
		assert.equal(rpc.id, 11);
		assert.notEqual(rpc.result?.isError, true);
		assert.equal(rpc.result?.content?.[0]?.type, "text");
		const text = String(rpc.result?.content?.[0]?.text ?? "");
		assert.match(text, /exceeded the synchronous MCP window \(120ms\)/);
		assert.match(text, /still running/i);
		assert.match(text, /180s/);
		assert.match(text, /do not re-invoke it blindly/i);

		assert.ok(parked);
		assert.deepEqual(cancelled, [parked!.callId]);
		assert.equal(server.openParkCount, 0);

		parked!.resolve({ content: [{ type: "text", text: "late result" }], isError: false });
		await sleep(60);
		const progressCount = countMethod(sse.text(), "notifications/progress");
		assert.ok(progressCount > 0);
		await sleep(100);
		assert.equal(countMethod(sse.text(), "notifications/progress"), progressCount, "timers should stop after pre-detach");
	} finally {
		sse?.close();
		await server.stop();
	}
});

test("client disconnect invokes cancellation and clears timers", async () => {
	const server = await startedServer({ preDetachMs: 0, progressIntervalMs: 25 });
	let sse: SseClient | undefined;
	try {
		await server.updateTools([echoTool]);
		sse = await openSse(server);
		let parked: ParkedMcpCall | undefined;
		const cancelled: string[] = [];
		server.setParkHandler(
			(call) => {
				parked = call;
				return true;
			},
			(callId) => cancelled.push(callId),
		);

		const target = new URL(server.url);
		const body = rpcBody(12, "tools/call", {
			name: "echo",
			arguments: {},
			_meta: { progressToken: "disconnect-token" },
		});
		const post = httpRequest({
			hostname: target.hostname,
			port: Number(target.port),
			path: target.pathname,
			method: "POST",
			headers: {
				[MCP_TOKEN_HEADER]: server.authToken,
				"content-type": "application/json",
				"content-length": String(Buffer.byteLength(body)),
			},
		});
		post.on("error", () => {
			// Expected when the client aborts the parked request.
		});
		post.end(body);

		await waitUntil(() => parked !== undefined, "disconnect tools/call park");
		await sse.waitFor((text) => countMethod(text, "notifications/progress") > 0, "progress before disconnect");
		post.destroy();
		await waitUntil(() => cancelled.length === 1 && server.openParkCount === 0, "disconnect cancellation");
		assert.deepEqual(cancelled, [parked!.callId]);

		parked!.resolve({ content: [{ type: "text", text: "late result" }], isError: false });
		await sleep(60);
		const progressCount = countMethod(sse.text(), "notifications/progress");
		await sleep(100);
		assert.equal(countMethod(sse.text(), "notifications/progress"), progressCount, "timers should stop after disconnect");
	} finally {
		sse?.close();
		await server.stop();
	}
});

test("projectPiTools reserves agy 1.6.1 prefix budget (<=46 chars) and sorts deterministically", () => {
	const longA = "a".repeat(60) + "_one";
	const longB = "a".repeat(60) + "_two";
	const schema = { type: "object", properties: {} } as never;
	const first = projectPiTools([
		{ name: "zeta_tool", description: "z", parameters: schema },
		{ name: longA, description: "a1", parameters: schema },
		{ name: longB, description: "a2", parameters: schema },
		{ name: "alpha_tool", description: "a", parameters: schema },
	]);
	const reversed = projectPiTools([
		{ name: "alpha_tool", description: "a", parameters: schema },
		{ name: longB, description: "a2", parameters: schema },
		{ name: longA, description: "a1", parameters: schema },
		{ name: "zeta_tool", description: "z", parameters: schema },
	]);
	for (const tool of first) {
		assert.ok(tool.mcpName.length <= 46, `expected <= 46 chars, got ${tool.mcpName.length}: ${tool.mcpName}`);
	}
	assert.deepEqual(first.map((t) => t.piName), [longA, longB, "alpha_tool", "zeta_tool"]);
	assert.deepEqual(first.map((t) => t.mcpName), reversed.map((t) => t.mcpName));
});
