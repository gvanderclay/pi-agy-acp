import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { AcpRpcError, AgyAcpClient, type AcpProcess, type AcpProcessOptions } from "../src/acp-client.ts";
import type { AcpElicitationRequest } from "../src/acp-wire.ts";

// Answers like agy 1.5.18 with no sign-in for its --gemini-dir: initialize succeeds and
// session/new fails with ACP's auth_required error.
const SIGNED_OUT_AGY = `#!/usr/bin/env node
let buffer = "";
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	let end;
	while ((end = buffer.indexOf("\\n")) >= 0) {
		const message = JSON.parse(buffer.slice(0, end));
		buffer = buffer.slice(end + 1);
		const reply = message.method === "initialize"
			? { result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: "Antigravity ACP Server", version: "1.5.18" }, authMethods: [{ id: "oauth-personal", name: "Log in with Google" }] } }
			: { error: { code: -32000, message: "Authentication required" } };
		process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...reply }) + "\\n");
	}
});
`;

test("a signed-out Agy names the command that signs in Pi's Agy", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-agy-acp-signin-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const binaryPath = join(dir, "agy");
	writeFileSync(binaryPath, SIGNED_OUT_AGY);
	chmodSync(binaryPath, 0o755);
	const geminiDir = join(dir, "agy-native");
	const client = new AgyAcpClient({ binaryPath, geminiDir });
	t.after(() => client.dispose());

	await assert.rejects(client.createSession({ cwd: dir }), (error: Error) => {
		assert.match(error.message, /not signed in/);
		assert.ok(error.message.includes(`${binaryPath} acp --gemini-dir ${geminiDir} --login`), error.message);
		return true;
	});
});

test("a final JSON-RPC error emitted right before process exit is delivered before close", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-agy-acp-exit-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const binaryPath = join(dir, "agy");
	const exitAfterReply = `#!/usr/bin/env node
let buffer = "";
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	let end;
	while ((end = buffer.indexOf("\\n")) >= 0) {
		const message = JSON.parse(buffer.slice(0, end));
		buffer = buffer.slice(end + 1);
		if (message.method === "initialize") {
			process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: "mock", version: "1.5.18" } } }) + "\\n");
		} else {
			process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32001, message: "Fatal backend error before exit" } }) + "\\n", () => process.exit(1));
		}
	}
});
`;
	writeFileSync(binaryPath, exitAfterReply);
	chmodSync(binaryPath, 0o755);
	const client = new AgyAcpClient({ binaryPath, geminiDir: join(dir, "agy-native") });
	t.after(() => client.dispose());

	await assert.rejects(client.createSession({ cwd: dir }), /Fatal backend error before exit/);
});

test("sandbox flag is forwarded and async onPermissionRequest selects an explicit optionId", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-agy-acp-perm-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const binaryPath = join(dir, "agy");
	const argsOut = join(dir, "args.json");
	const permAgy = `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(argsOut)}, JSON.stringify(process.argv.slice(2)));
let buffer = "";
let promptId;
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	let end;
	while ((end = buffer.indexOf("\\n")) >= 0) {
		const message = JSON.parse(buffer.slice(0, end));
		buffer = buffer.slice(end + 1);
		if (message.method === "initialize") {
			process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: "mock", version: "1.5.18" } } }) + "\\n");
		} else if (message.method === "session/new") {
			process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { sessionId: "s-1", configOptions: [] } }) + "\\n");
		} else if (message.method === "session/prompt") {
			promptId = message.id;
			process.stdout.write(JSON.stringify({
				jsonrpc: "2.0",
				id: 99,
				method: "session/request_permission",
				params: {
					sessionId: "s-1",
					toolCall: { toolCallId: "tc-1", title: "Run git push", kind: "execute" },
					options: [
						{ optionId: "allow_once", name: "Allow once", kind: "allow_once" },
						{ optionId: "allow_always", name: "Always allow", kind: "allow_always" },
						{ optionId: "reject_once", name: "Reject", kind: "reject_once" },
					],
				},
			}) + "\\n");
		} else if (message.id === 99) {
			const selected = message.result?.outcome?.optionId ?? "none";
			process.stdout.write(JSON.stringify({
				jsonrpc: "2.0",
				id: promptId,
				result: { stopReason: selected === "allow_always" ? "end_turn" : "refusal" },
			}) + "\\n");
		}
	}
});
`;
	writeFileSync(binaryPath, permAgy);
	chmodSync(binaryPath, 0o755);

	const seen: Array<{ title: string | undefined; optionIds: string[] }> = [];
	const client = new AgyAcpClient({
		binaryPath,
		geminiDir: join(dir, "agy-native"),
		sandbox: true,
		onPermissionRequest: async (request) => {
			seen.push({ title: request.title, optionIds: request.options.map((o) => o.optionId) });
			await new Promise((resolve) => setTimeout(resolve, 10));
			return "allow_always";
		},
	});
	t.after(() => client.dispose());

	const { sessionId } = await client.createSession({ cwd: dir });
	const result = await client.prompt({ sessionId, prompt: [{ type: "text", text: "push" }] });
	assert.equal(result.stopReason, "end_turn");
	assert.deepEqual(seen, [{ title: "Run git push", optionIds: ["allow_once", "allow_always", "reject_once"] }]);
	const argv = JSON.parse(readFileSync(argsOut, "utf8")) as string[];
	assert.ok(argv.includes("--sandbox"), `expected --sandbox in ${JSON.stringify(argv)}`);
});

const MOCK_AGY = String.raw`#!/usr/bin/env node
import { appendFileSync, writeFileSync } from "node:fs";

const logPath = process.env.PI_AGY_TEST_LOG;
const argsOut = process.env.PI_AGY_TEST_ARGS;
if (argsOut) writeFileSync(argsOut, JSON.stringify(process.argv.slice(2)));

const MODE_OPTIONS = [
	{ value: "default", name: "Default", description: "Ask first" },
	{ value: "plan", name: "Plan", description: "Plan first" },
	{ value: "auto", name: "Auto", description: "Auto mode" },
];

function modeConfig(currentValue) {
	return { id: "mode", name: "Mode", category: "mode", type: "select", currentValue, options: MODE_OPTIONS };
}

function modelConfig(currentValue = "gemini-4-neon") {
	return {
		id: "model",
		name: "Model",
		category: "model",
		type: "select",
		currentValue,
		options: [
			{ value: "gemini-4-neon", name: "Gemini Neon" },
			{ value: "gemini-4-carbon", name: "Gemini Carbon" },
		],
	};
}

function configOptions(mode = "default", model = "gemini-4-neon") {
	return [modelConfig(model), modeConfig(mode)];
}

function legacyModes() {
	return {
		currentModeId: "default",
		availableModes: MODE_OPTIONS.map(({ value, name, description }) => ({ id: value, name, description })),
	};
}

function log(message) {
	if (logPath) appendFileSync(logPath, JSON.stringify(message) + "\n");
}

function send(message) {
	process.stdout.write(JSON.stringify(message) + "\n");
}

let buffer = "";
let promptSeq = 0;
const pendingElicitations = new Map();

process.stdin.on("data", (chunk) => {
	buffer += chunk;
	let end;
	while ((end = buffer.indexOf("\n")) >= 0) {
		const line = buffer.slice(0, end).trim();
		buffer = buffer.slice(end + 1);
		if (!line) continue;
		const message = JSON.parse(line);
		log(message);
		if (message.method === undefined) {
			const promptId = pendingElicitations.get(message.id);
			if (promptId !== undefined) {
				pendingElicitations.delete(message.id);
				send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
			}
			continue;
		}
		switch (message.method) {
			case "initialize":
				send({
					jsonrpc: "2.0",
					id: message.id,
					result: {
						protocolVersion: 1,
						agentCapabilities: {
							loadSession: true,
							sessionCapabilities: {
								resume: {},
								close: {},
								load: {},
								list: {},
								additionalDirectories: {},
								fork: {},
							},
							_meta: {
								antigravity: { tier: true, systemPrompt: { append: true }, autoReview: true, turnUsage: true },
							},
						},
						agentInfo: { name: "Antigravity ACP Server", version: "1.6.1" },
						authMethods: [{ id: "oauth-personal", name: "Continue with Google" }],
					},
				});
				break;
			case "session/new":
				send({
					jsonrpc: "2.0",
					id: message.id,
					result: {
						sessionId: "sess-new",
						configOptions: configOptions("default"),
						modes: legacyModes(),
					},
				});
				break;
			case "session/fork":
				send({
					jsonrpc: "2.0",
					id: message.id,
					result: {
						sessionId: "sess-fork",
						configOptions: configOptions("auto"),
						modes: { ...legacyModes(), currentModeId: "auto" },
					},
				});
				break;
			case "session/list":
				send({
					jsonrpc: "2.0",
					id: message.id,
					result: {
						sessions: [
							{
								sessionId: "sess-new",
								cwd: message.params?.cwd ?? "/work",
								title: "New Session",
								updatedAt: "2026-12-20T05:00:00Z",
							},
							{ broken: true },
						],
					},
				});
				break;
			case "session/load":
				if (message.params?.sessionId === "sess-legacy") {
					send({
						jsonrpc: "2.0",
						id: message.id,
						result: {
							sessionId: "sess-legacy",
							configOptions: [modelConfig()],
							modes: legacyModes(),
						},
					});
				} else {
					send({
						jsonrpc: "2.0",
						id: message.id,
						result: {
							sessionId: message.params.sessionId,
							configOptions: configOptions("plan", "gemini-4-carbon"),
						},
					});
				}
				break;
			case "session/set_config_option": {
				const options = configOptions("default").map((option) =>
					option.id === message.params.configId ? { ...option, currentValue: message.params.value } : option,
				);
				send({ jsonrpc: "2.0", id: message.id, result: { configOptions: options } });
				break;
			}
			case "session/set_mode":
			case "session/close":
				send({ jsonrpc: "2.0", id: message.id, result: {} });
				break;
			case "session/prompt": {
				const id = 9000 + ++promptSeq;
				pendingElicitations.set(id, message.id);
				send({
					jsonrpc: "2.0",
					id,
					method: process.env.PI_AGY_TEST_ELICIT_METHOD || "elicitation/create",
					params: {
						sessionId: message.params.sessionId,
						toolCallId: "tc-elicit",
						mode: "form",
						message: "Which strategy?",
						requestedSchema: {
							type: "object",
							properties: { strategy: { type: "string", enum: ["conservative", "balanced"] } },
							required: ["strategy"],
						},
					},
				});
				break;
			}
			default:
				send({
					jsonrpc: "2.0",
					id: message.id,
					error: { code: -32601, message: "unknown method " + message.method },
				});
		}
	}
});
`;

type LoggedMessage = {
	jsonrpc?: string;
	id?: number | string;
	method?: string;
	params?: Record<string, unknown>;
	result?: unknown;
	error?: { code: number; message: string };
};

// A host pipe, not a local executable. Holds prompts open until the test sends a reply or exits.
const HOST_BINARY = "/machine only/bin/agy";
function hostPipe() {
	const exit = Promise.withResolvers<number>();
	const starts: AcpProcessOptions[] = [];
	const writes: LoggedMessage[] = [];
	const output = (message: LoggedMessage, newline = true) => {
		const text = JSON.stringify({ jsonrpc: "2.0", ...message });
		starts[0]!.onStdout(new TextEncoder().encode(text + (newline ? "\n" : "")));
	};
	let closes = 0;
	const proc: AcpProcess = {
		exited: exit.promise,
		write(frame) {
			const message = JSON.parse(String(frame)) as LoggedMessage;
			writes.push(message);
			if (message.method === "initialize") output({ id: message.id, result: { protocolVersion: 1 } });
			if (message.method === "session/new") output({ id: message.id, result: { sessionId: "s" } });
		},
		close() {
			closes++;
			exit.reject(new Error("closed"));
		},
	};
	const startProcess = async (options: AcpProcessOptions) => {
		starts.push(options);
		return proc;
	};
	return { startProcess, starts, writes, output, exit, proc, get closes() { return closes; } };
}

test("host launch uses only the approved executable, shared flags and explicit env; streams frames and cancels", async (t) => {
	const host = hostPipe();
	const client = new AgyAcpClient({
		binaryPath: HOST_BINARY,
		startProcess: host.startProcess,
		env: { NO_PROXY: "internal" },
		geminiDir: "/owner/profile",
		sandbox: true,
		logFile: "/owner/agy.log",
		additionalDirs: [" /work/docs ", "", "/work/data"],
		onPermissionRequest: async () => "deny",
	});
	t.after(() => client.dispose());
	const { sessionId } = await client.createSession({ cwd: "/work" });
	assert.equal(host.starts.length, 1);
	const start = host.starts[0]!;
	assert.deepEqual(start.argv, [
		HOST_BINARY, "acp", "--process-per-session", "--gemini-dir", "/owner/profile",
		"--sandbox", "--log-file", "/owner/agy.log", "--add-dir", "/work/docs", "--add-dir", "/work/data",
	]);
	assert.deepEqual(start.env, { NO_PROXY: "internal" });
	assert.equal(client.isConnected(), true);
	const chunks: string[] = [];
	client.setUpdateListener(sessionId, (update) => {
		if (update.type === "agent_message_chunk") chunks.push(update.text);
	});
	const controller = new AbortController();
	const prompt = client.prompt({ sessionId, prompt: [], signal: controller.signal });
	await nextTurn();
	const request = host.writes.at(-1)!;
	assert.equal(request.method, "session/prompt");
	const update = { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "🌊" } };
	const line = JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
	const bytes = new TextEncoder().encode(`bad\nOpening in existing browser session.${line}\r\n${line}\n`);
	const split = bytes.indexOf(0xf0) + 1;
	start.onStdout(bytes.subarray(0, split));
	start.onStdout(bytes.subarray(split));
	assert.deepEqual(chunks, ["🌊", "🌊"]);
	host.output({ id: 99, method: "session/request_permission", params: {
		sessionId, options: [{ kind: "reject_always", optionId: "deny" }],
	} });
	await nextTurn();
	assert.deepEqual(host.writes.at(-1)?.result, { outcome: { outcome: "selected", optionId: "deny" } });
	controller.abort();
	assert.equal((await prompt).stopReason, "cancelled");
	assert.equal(host.writes.at(-1)?.method, "session/cancel");
	host.output({ id: request.id, result: { stopReason: "cancelled" } });
	client.dispose();
	assert.equal(host.closes, 1);
});

test("host launch rejects missing or relative paths and forbidden arguments before calling the starter", async () => {
	const host = hostPipe();
	for (const binaryPath of [undefined, "agy", "./bin/agy"]) {
		const client = new AgyAcpClient({ binaryPath, startProcess: host.startProcess });
		await assert.rejects(client.ensureReady(), /absolute binaryPath/);
	}
	const client = new AgyAcpClient({ binaryPath: HOST_BINARY, startProcess: host.startProcess, additionalDirs: ["--agent"] });
	await assert.rejects(client.ensureReady(), /Forbidden/);
	assert.equal(host.starts.length, 0);
});

for (const stop of ["abort", "dispose", "timeout"]) {
	test(`${stop} while host start is pending rejects promptly and closes any late process without initializing`, async (t) => {
		const host = hostPipe();
		const start = Promise.withResolvers<AcpProcess>();
		const client = new AgyAcpClient({ binaryPath: HOST_BINARY, startProcess: () => start.promise, handshakeTimeoutMs: 100 });
		t.after(() => client.dispose());
		if (stop === "timeout") t.mock.timers.enable({ apis: ["setTimeout"] });
		const controller = new AbortController();
		const ready = client.ensureReady(controller.signal);
		assert.equal(client.isConnected(), false);
		if (stop === "abort") controller.abort();
		else if (stop === "dispose") client.dispose();
		else t.mock.timers.tick(100);
		await assert.rejects(ready, stop === "timeout" ? /timed out/ : new RegExp(stop));
		start.resolve(host.proc);
		await nextTurn();
		assert.equal(host.closes, 1);
		assert.deepEqual(host.writes, []);
		assert.equal(client.isConnected(), false);
	});
}

test("host start failures allow another attempt, and one waiter aborting leaves a shared start intact", async (t) => {
	const host = hostPipe();
	let attempts = 0;
	const client = new AgyAcpClient({
		binaryPath: HOST_BINARY, processPerSession: false,
		startProcess: async (options) => {
			if (++attempts === 1) throw new Error("Work revoked");
			return host.startProcess(options);
		},
	});
	t.after(() => client.dispose());
	await assert.rejects(client.ensureReady(), /Work revoked/);
	const controller = new AbortController();
	const first = client.ensureReady(controller.signal);
	const second = client.ensureReady();
	controller.abort();
	await assert.rejects(first, /aborted/);
	await second;
	assert.equal(attempts, 2);
	assert.deepEqual(host.starts[0]?.argv, [HOST_BINARY, "acp"]);
	assert.deepEqual(host.starts[0]?.env, {});
	assert.equal(host.writes.length, 1);
	assert.equal(client.isConnected(), true);
});

test("host process loss rejects outstanding RPCs and disconnects observers without exposing stderr or machine details", async (t) => {
	const host = hostPipe();
	const logs: string[] = [];
	const client = new AgyAcpClient({ binaryPath: HOST_BINARY, startProcess: host.startProcess, log: (line) => logs.push(line) });
	t.after(() => client.dispose());
	let disconnects = 0;
	client.observeSessionUpdates(() => {}, () => disconnects++);
	const { sessionId } = await client.createSession({ cwd: "/work" });
	const prompt = client.prompt({ sessionId, prompt: [] });
	const logout = client.logout();
	await nextTurn();
	host.starts[0]!.onStderr?.(Buffer.from("private stderr"));
	host.exit.reject(new Error("private reason"));
	for (const pending of [prompt, logout]) {
		await assert.rejects(pending, { message: "agy acp exited unexpectedly (process lost)" });
	}
	assert.equal(client.agentInfo(), undefined);
	assert.equal(client.isConnected(), false);
	client.dispose();
	assert.equal(disconnects, 1);
	assert.equal(host.closes, 1);
	assert.doesNotMatch(logs.join("\n"), /private/);
});

test("host exit flushes an unterminated final RPC error before rejecting other outstanding requests", async (t) => {
	const host = hostPipe();
	const client = new AgyAcpClient({ binaryPath: HOST_BINARY, startProcess: host.startProcess });
	t.after(() => client.dispose());
	await client.ensureReady();
	const pending = client.logout();
	const other = client.logout();
	await nextTurn();
	const request = host.writes.find(({ method }) => method === "auth/logout")!;
	host.output({ id: request.id, error: { code: -32001, message: "final error" } }, false);
	host.exit.resolve(2);
	await assert.rejects(pending, (error) => error instanceof AcpRpcError && error.code === -32001 && error.message === "final error");
	await assert.rejects(other, { message: "agy acp exited unexpectedly (code 2)" });
});

function writeMockAgy(dir: string): string {
	const binaryPath = join(dir, "agy-mock.mjs");
	writeFileSync(binaryPath, MOCK_AGY);
	chmodSync(binaryPath, 0o755);
	return binaryPath;
}

function readMessages(path: string): LoggedMessage[] {
	return readFileSync(path, "utf8")
		.trim()
		.split("\n")
		.filter((line) => line.length > 0)
		.map((line) => JSON.parse(line) as LoggedMessage);
}

test("process-per-session is passed by default and omitted when disabled", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-agy-acp-ppsession-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const binaryPath = writeMockAgy(dir);

	const argsDefault = join(dir, "args-default.json");
	const clientDefault = new AgyAcpClient({
		binaryPath,
		geminiDir: join(dir, "agy-default"),
		env: { PI_AGY_TEST_ARGS: argsDefault },
	});
	t.after(() => clientDefault.dispose());
	await clientDefault.ensureReady();
	const defaultArgs = JSON.parse(readFileSync(argsDefault, "utf8")) as string[];
	assert.ok(
		defaultArgs.includes("--process-per-session"),
		`expected --process-per-session in ${JSON.stringify(defaultArgs)}`,
	);

	const argsOff = join(dir, "args-off.json");
	const clientOff = new AgyAcpClient({
		binaryPath,
		geminiDir: join(dir, "agy-off"),
		processPerSession: false,
		env: { PI_AGY_TEST_ARGS: argsOff },
	});
	t.after(() => clientOff.dispose());
	await clientOff.ensureReady();
	const offArgs = JSON.parse(readFileSync(argsOff, "utf8")) as string[];
	assert.ok(
		!offArgs.includes("--process-per-session"),
		`unexpected --process-per-session in ${JSON.stringify(offArgs)}`,
	);
});

test("fork, list, load, setMode, and cached agentInfo speak ACP v1.6 methods", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-agy-acp-v16-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const logPath = join(dir, "requests.jsonl");
	const binaryPath = writeMockAgy(dir);
	const client = new AgyAcpClient({
		binaryPath,
		geminiDir: join(dir, "agy-v16"),
		env: { PI_AGY_TEST_LOG: logPath },
	});
	t.after(() => client.dispose());

	assert.equal(client.agentInfo(), undefined);
	const info = await client.ensureReady();
	assert.equal(info.version, "1.6.1");
	assert.equal(info.supportsFork, true);
	assert.equal(info.supportsList, true);
	assert.equal(info.supportsLoad, true);
	assert.equal(info.supportsAdditionalDirectories, true);
	assert.deepEqual(client.agentInfo(), info);

	const created = await client.createSession({ cwd: dir });
	assert.equal(created.sessionId, "sess-new");
	assert.equal(created.config.mode?.configId, "mode");
	assert.equal(created.config.mode?.currentValue, "default");

	const forked = await client.forkSession({
		sessionId: "sess-new",
		cwd: dir,
		systemPromptAppend: "append me",
		messageId: "msg-7",
	});
	assert.equal(forked.sessionId, "sess-fork");
	assert.equal(forked.config.mode?.configId, "mode");
	assert.equal(forked.config.mode?.currentValue, "auto");
	assert.equal(client.sessionConfig("sess-fork")?.mode?.currentValue, "auto");

	const plainFork = await client.forkSession({ sessionId: "sess-new", cwd: dir });
	assert.equal(plainFork.sessionId, "sess-fork");

	const sessions = await client.listSessions({ cwd: dir });
	assert.deepEqual(sessions, [{
		sessionId: "sess-new",
		cwd: dir,
		title: "New Session",
		updatedAt: "2026-12-20T05:00:00Z",
	}]);
	const allSessions = await client.listSessions();
	assert.deepEqual(allSessions, [{
		sessionId: "sess-new",
		cwd: "/work",
		title: "New Session",
		updatedAt: "2026-12-20T05:00:00Z",
	}]);

	const loaded = await client.loadSession({ sessionId: "sess-load", cwd: dir, systemPromptAppend: "loaded prompt" });
	assert.equal(loaded.sessionId, "sess-load");
	assert.equal(loaded.config.model?.currentValue, "gemini-4-carbon");
	assert.equal(loaded.config.mode?.configId, "mode");
	assert.equal(loaded.config.mode?.currentValue, "plan");
	assert.equal(client.sessionConfig("sess-load")?.mode?.currentValue, "plan");

	const mode = await client.setMode("sess-new", "plan");
	assert.equal(mode.mode?.currentValue, "plan");
	assert.equal(client.sessionConfig("sess-new")?.mode?.currentValue, "plan");

	const legacy = await client.loadSession({ sessionId: "sess-legacy", cwd: dir });
	assert.equal(legacy.config.mode?.configId, null);
	assert.equal(legacy.config.mode?.currentValue, "default");
	const legacyMode = await client.setMode("sess-legacy", "auto");
	assert.equal(legacyMode.mode?.currentValue, "auto");
	assert.equal(legacyMode.mode?.choices.length, 3);
	assert.equal(client.sessionConfig("sess-legacy")?.mode?.currentValue, "auto");

	const messages = readMessages(logPath);
	const requestsFor = (method: string) => messages.filter((message) => message.method === method);
	assert.deepEqual(requestsFor("session/fork")[0]?.params, {
		sessionId: "sess-new",
		cwd: dir,
		mcpServers: [],
		_meta: {
			antigravity: { systemPrompt: { append: "append me" } },
			jetbrains: { air: { fork: { messageId: "msg-7" } } },
		},
	});
	assert.deepEqual(requestsFor("session/fork")[1]?.params, {
		sessionId: "sess-new",
		cwd: dir,
		mcpServers: [],
	});
	assert.deepEqual(requestsFor("session/list")[0]?.params, { cwd: dir });
	assert.deepEqual(requestsFor("session/list")[1]?.params, {});
	assert.deepEqual(requestsFor("session/load")[0]?.params, {
		sessionId: "sess-load",
		cwd: dir,
		mcpServers: [],
		_meta: { antigravity: { systemPrompt: { append: "loaded prompt" } } },
	});
	assert.deepEqual(requestsFor("session/load")[1]?.params, {
		sessionId: "sess-legacy",
		cwd: dir,
		mcpServers: [],
	});
	assert.deepEqual(requestsFor("session/set_config_option")[0]?.params, {
		sessionId: "sess-new",
		configId: "mode",
		value: "plan",
	});
	assert.deepEqual(requestsFor("session/set_mode")[0]?.params, {
		sessionId: "sess-legacy",
		modeId: "auto",
	});

	client.dispose();
	assert.equal(client.agentInfo(), undefined);
});

test("elicitation/create requests reach onElicitationRequest and accept content is returned", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-agy-acp-elicit-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const logPath = join(dir, "elicit.jsonl");
	const binaryPath = writeMockAgy(dir);
	const seen: AcpElicitationRequest[] = [];
	const client = new AgyAcpClient({
		binaryPath,
		geminiDir: join(dir, "agy-elicit"),
		env: { PI_AGY_TEST_LOG: logPath },
		onElicitationRequest: async (request) => {
			seen.push(request);
			await new Promise((resolve) => setTimeout(resolve, 5));
			return { action: "accept", content: { strategy: "balanced" } };
		},
	});
	t.after(() => client.dispose());

	const { sessionId } = await client.createSession({ cwd: dir });
	const result = await client.prompt({ sessionId, prompt: [{ type: "text", text: "go" }] });
	assert.equal(result.stopReason, "end_turn");
	assert.equal(seen.length, 1);
	assert.deepEqual(seen[0], {
		sessionId: "sess-new",
		toolCallId: "tc-elicit",
		requestId: undefined,
		mode: "form",
		message: "Which strategy?",
		requestedSchema: {
			type: "object",
			properties: { strategy: { type: "string", enum: ["conservative", "balanced"] } },
			required: ["strategy"],
		},
		url: undefined,
		elicitationId: undefined,
	});

	const messages = readMessages(logPath);
	const init = messages.find((message) => message.method === "initialize");
	const capabilities = init?.params?.clientCapabilities as { elicitation?: unknown } | undefined;
	assert.deepEqual(capabilities?.elicitation, { form: {} });
	const response = messages.find((message) => message.id === 9001 && message.method === undefined);
	assert.deepEqual(response?.result, { action: "accept", content: { strategy: "balanced" } });
});

test("omitted or throwing elicitation handlers cancel without method-not-found errors", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-agy-acp-elicit-cancel-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const binaryPath = writeMockAgy(dir);

	const omittedLog = join(dir, "omitted.jsonl");
	const omitted = new AgyAcpClient({
		binaryPath,
		geminiDir: join(dir, "agy-omitted"),
		env: { PI_AGY_TEST_LOG: omittedLog, PI_AGY_TEST_ELICIT_METHOD: "session/elicit" },
	});
	t.after(() => omitted.dispose());
	const first = await omitted.createSession({ cwd: dir });
	const firstResult = await omitted.prompt({ sessionId: first.sessionId, prompt: [{ type: "text", text: "go" }] });
	assert.equal(firstResult.stopReason, "end_turn");
	const omittedMessages = readMessages(omittedLog);
	const omittedInit = omittedMessages.find((message) => message.method === "initialize");
	const omittedCapabilities = omittedInit?.params?.clientCapabilities as { elicitation?: unknown } | undefined;
	assert.equal(omittedCapabilities?.elicitation, undefined);
	assert.deepEqual(
		omittedMessages.find((message) => message.id === 9001 && message.method === undefined)?.result,
		{ action: "cancel" },
	);
	assert.ok(!omittedMessages.some((message) => message.error?.code === -32601));

	const failingLog = join(dir, "failing.jsonl");
	const failing = new AgyAcpClient({
		binaryPath,
		geminiDir: join(dir, "agy-failing"),
		env: { PI_AGY_TEST_LOG: failingLog },
		onElicitationRequest: () => {
			throw new Error("boom");
		},
	});
	t.after(() => failing.dispose());
	const second = await failing.createSession({ cwd: dir });
	const secondResult = await failing.prompt({ sessionId: second.sessionId, prompt: [{ type: "text", text: "go" }] });
	assert.equal(secondResult.stopReason, "end_turn");
	const failingMessages = readMessages(failingLog);
	const failingInit = failingMessages.find((message) => message.method === "initialize");
	const failingCapabilities = failingInit?.params?.clientCapabilities as { elicitation?: unknown } | undefined;
	assert.deepEqual(failingCapabilities?.elicitation, { form: {} });
	assert.deepEqual(
		failingMessages.find((message) => message.id === 9001 && message.method === undefined)?.result,
		{ action: "cancel" },
	);
});

test("session update observers are additive and keep receiving post-turn updates", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-agy-acp-observer-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const binaryPath = join(dir, "agy-observer.mjs");
	writeFileSync(binaryPath, `#!/usr/bin/env node
let buffer = "";
function send(message) { process.stdout.write(JSON.stringify(message) + "\\n"); }
function update(sessionId, update) {
	send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
}
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	let end;
	while ((end = buffer.indexOf("\\n")) >= 0) {
		const message = JSON.parse(buffer.slice(0, end));
		buffer = buffer.slice(end + 1);
		if (message.method === "initialize") {
			send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: "mock", version: "1.6.1" } } });
		} else if (message.method === "session/new") {
			send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "sess-obs" } });
		} else if (message.method === "session/prompt") {
			update(message.params.sessionId, { sessionUpdate: "state_update", state: "running" });
			update(message.params.sessionId, { sessionUpdate: "tool_call_update", toolCallId: "tc-1", title: "Task", status: "in_progress" });
			send({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } });
			setTimeout(() => update(message.params.sessionId, { sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed" }), 20);
		}
	}
});
`);
	chmodSync(binaryPath, 0o755);
	const client = new AgyAcpClient({ binaryPath, geminiDir: join(dir, "agy-observer") });
	t.after(() => client.dispose());

	const observed: Array<{ sessionId: string; variant: string; raw: unknown }> = [];
	const postTurn = new Promise<void>((resolve) => {
		client.observeSessionUpdates?.((sessionId, update, raw) => {
			const data = (raw as { update?: Record<string, unknown> }).update ?? {};
			const variant = String(data.sessionUpdate);
			observed.push({ sessionId, variant, raw });
			if (update === undefined && variant === "state_update") return;
			if (variant === "tool_call_update" && data.status === "completed") resolve();
		});
	});
	client.observeSessionUpdates?.(() => {
		throw new Error("observer failure must not break listeners");
	});
	const listenerVariants: string[] = [];
	const { sessionId } = await client.createSession({ cwd: dir });
	client.setUpdateListener(sessionId, (update) => {
		listenerVariants.push(update.type);
	});
	const result = await client.prompt({ sessionId, prompt: [{ type: "text", text: "go" }] });
	assert.equal(result.stopReason, "end_turn");
	client.setUpdateListener(sessionId, undefined);
	await postTurn;

	assert.deepEqual(listenerVariants, ["tool_call_update"]);
	assert.deepEqual(observed.map((entry) => entry.variant), ["state_update", "tool_call_update", "tool_call_update"]);
	assert.equal(observed[0]?.sessionId, "sess-obs");
	assert.equal((observed[0]?.raw as { update?: { state?: string } }).update?.state, "running");

	let disconnects = 0;
	client.observeSessionUpdates(() => {}, () => disconnects++);
	const unsubscribe = client.observeSessionUpdates(() => {}, () => disconnects++);
	unsubscribe();
	client.dispose();
	client.dispose();
	assert.equal(disconnects, 1);
});

test("withholds racing session/request_permission replies during session/cancel", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-agy-acp-cancel-race-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const binaryPath = join(dir, "agy-cancel.mjs");
	const repliesOut = join(dir, "replies.json");
	writeFileSync(binaryPath, `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
const replies = [];
const outPath = ${JSON.stringify(repliesOut)};
let buffer = "";
let promptId;
function send(msg) { process.stdout.write(JSON.stringify(msg) + "\\n"); }
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	let end;
	while ((end = buffer.indexOf("\\n")) >= 0) {
		const msg = JSON.parse(buffer.slice(0, end));
		buffer = buffer.slice(end + 1);
		if (msg.method === "initialize") {
			send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: "mock", version: "1.6.1" } } });
		} else if (msg.method === "session/new") {
			send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-race", configOptions: [] } });
		} else if (msg.method === "session/prompt") {
			promptId = msg.id;
			send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-race", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "started" } } } });
		} else if (msg.method === "session/cancel") {
			// Emit a racing permission request right after cancel arrives, then settle cancelled.
			send({
				jsonrpc: "2.0",
				id: 777,
				method: "session/request_permission",
				params: {
					sessionId: "s-race",
					toolCall: { toolCallId: "tc-race", title: "Run cmd", kind: "execute" },
					options: [{ optionId: "reject_once", name: "Reject", kind: "reject_once" }],
				},
			});
			setTimeout(() => {
				writeFileSync(outPath, JSON.stringify(replies));
				send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "cancelled" } });
			}, 40);
		} else if (msg.id === 777 && !msg.method) {
			replies.push(msg);
			writeFileSync(outPath, JSON.stringify(replies));
		}
	}
});
`);
	chmodSync(binaryPath, 0o755);
	let permissionCalls = 0;
	const client = new AgyAcpClient({
		binaryPath,
		geminiDir: join(dir, "agy-native"),
		onPermissionRequest: () => {
			permissionCalls += 1;
			return false;
		},
	});
	t.after(() => client.dispose());

	const { sessionId } = await client.createSession({ cwd: dir });
	const controller = new AbortController();
	const started = new Promise<void>((resolve) => {
		client.setUpdateListener(sessionId, (update) => {
			if (update.type === "agent_message_chunk") resolve();
		});
	});
	const pending = client.prompt({ sessionId, prompt: [{ type: "text", text: "go" }], signal: controller.signal });
	await started;
	controller.abort();
	const result = await pending;
	assert.equal(result.stopReason, "cancelled");
	await new Promise((resolve) => setTimeout(resolve, 80));
	assert.equal(permissionCalls, 0);
	assert.deepEqual(JSON.parse(readFileSync(repliesOut, "utf8")), []);
});

test("merges loopback NO_PROXY, captures stderr tail on crash, and detects binary updates on disk", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-agy-acp-env-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const binaryPath = join(dir, "agy-env.mjs");
	const envOut = join(dir, "env.json");
	writeFileSync(binaryPath, `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(envOut)}, JSON.stringify({ NO_PROXY: process.env.NO_PROXY, no_proxy: process.env.no_proxy }));
let buffer = "";
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	let end;
	while ((end = buffer.indexOf("\\n")) >= 0) {
		const msg = JSON.parse(buffer.slice(0, end));
		buffer = buffer.slice(end + 1);
		if (msg.method === "initialize") {
			process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: "mock", version: "1.6.1" } } }) + "\\n");
		} else if (msg.method === "session/new") {
			process.stderr.write("line-1\\nfatal crash reason: bad keystore\\n");
			setTimeout(() => process.exit(2), 10);
		}
	}
});
`);
	chmodSync(binaryPath, 0o755);
	const client = new AgyAcpClient({
		binaryPath,
		geminiDir: join(dir, "agy-native"),
		env: { NO_PROXY: "internal.corp" },
	});
	t.after(() => client.dispose());

	await client.ensureReady();
	const capturedEnv = JSON.parse(readFileSync(envOut, "utf8")) as { NO_PROXY?: string; no_proxy?: string };
	for (const host of ["internal.corp", "127.0.0.1", "localhost", "::1"]) {
		assert.ok(capturedEnv.NO_PROXY?.split(",").includes(host), `missing ${host} in ${capturedEnv.NO_PROXY}`);
		assert.ok(capturedEnv.no_proxy?.split(",").includes(host), `missing ${host} in ${capturedEnv.no_proxy}`);
	}
	assert.equal(client.isBinaryStale(), false);
	writeFileSync(binaryPath, readFileSync(binaryPath, "utf8") + "\n// updated binary\n");
	assert.equal(client.isBinaryStale(), true);

	await assert.rejects(client.createSession({ cwd: dir }), (error: Error) => {
		assert.match(error.message, /exited unexpectedly/);
		assert.match(error.message, /fatal crash reason: bad keystore/);
		return true;
	});
});
