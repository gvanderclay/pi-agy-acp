import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";

const root = resolve(import.meta.dirname, "..");
const piCli = process.env.PI_AGY_TEST_CLI ?? join(root, "node_modules/.bin/pi");

test("a session on another model is never sent the Agy approval tools, even when its tool list names them", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-agy-extension-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const out = join(dir, "tools.jsonl");
	const approvalTools = ["agy_command", "agy_edit", "agy_write", "agy_search_web", "agy_invoke_subagent", "agy_send_message", "agy_manage_task", "agy_tool"];
	const run = promisify(execFile)(
		piCli,
		[
			"-p", "--no-session", "--no-extensions", "--no-skills", "--no-context-files",
			"-e", join(root, "src/index.ts"),
			"-e", join(root, "test/fixtures/fake-model.ts"),
			"--model", "fake/model",
			"--tools", ["read", "late_tool", ...approvalTools].join(","),
			"hi",
		],
		{ cwd: dir, env: { PATH: process.env.PATH, HOME: dir, PI_CODING_AGENT_DIR: join(dir, "agent"), FAKE_MODEL_TOOLS_OUT: out, PI_AGY_ACP_BIN: process.execPath, PI_OFFLINE: "1" } },
	);
	// Print mode reads a piped stdin before it starts.
	run.child.stdin?.end();
	await run;
	const requests = readFileSync(out, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
	assert.deepEqual(requests, [["late_tool", "read"]]);
});

const MCP_CALLING_AGY = `#!/usr/bin/env node
import { writeFileSync } from "node:fs";

let buffer = "";
let mcpServer;
const form = Promise.withResolvers();
const logPath = process.env.FAKE_AGY_MCP_OUT;

function send(message) {
	process.stdout.write(JSON.stringify(message) + "\\n");
}

async function handle(message) {
	if (message.method === "initialize") {
		send({
			jsonrpc: "2.0",
			id: message.id,
			result: {
				protocolVersion: 1,
				agentCapabilities: {},
				agentInfo: { name: "mock-agy", version: "1.5.18" },
				authMethods: [],
			},
		});
		return;
	}
	if (message.method === "session/new") {
		mcpServer = message.params?.mcpServers?.[0];
		send({
			jsonrpc: "2.0",
			id: message.id,
			result: {
				sessionId: "acp-deferred-1",
				configOptions: [
					{
						id: "model",
						name: "Model",
						type: "select",
						currentValue: "gemini-4-neon",
						options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }],
					},
				],
			},
		});
		return;
	}
	if (message.id === 9001 && !message.method) {
		form.resolve(message.result);
		return;
	}
	if (message.method === "session/prompt") {
		send({ jsonrpc: "2.0", id: 9001, method: "elicitation/create", params: {
			mode: "form", message: "Choose a name", requestedSchema: { type: "object", properties: { name: { type: "string" } } },
		} });
		const headers = { "content-type": "application/json" };
		for (const header of mcpServer?.headers ?? []) headers[header.name] = header.value;
		const listRes = await fetch(mcpServer.url, {
			method: "POST",
			headers,
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
		});
		const listJson = await listRes.json();
		const callRes = await fetch(mcpServer.url, {
			method: "POST",
			headers,
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 2,
				method: "tools/call",
				params: { name: "deferred_lookup", arguments: { key: "alpha" } },
			}),
		});
		const callJson = await callRes.json();
		const gate = await fetch(process.env.PI_AGY_GATE_URL, {
			method: "POST",
			body: JSON.stringify({ conversationId: message.params.sessionId, toolCall: {
				id: "headless", name: "run_command", args: { CommandLine: "echo test" }
			} }),
		});
		writeFileSync(logPath, JSON.stringify({ listJson, callJson, form: await form.promise, decision: (await gate.json()).decision, prompt: message.params.prompt }));
		const text = callJson?.result?.content?.[0]?.text ?? "missing";
		send({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId: message.params.sessionId,
				update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
			},
		});
		send({
			jsonrpc: "2.0",
			id: message.id,
			result: { stopReason: "end_turn" },
		});
		return;
	}
	if (message.method === "session/close") {
		send({ jsonrpc: "2.0", id: message.id, result: {} });
	}
}

process.stdin.on("data", (chunk) => {
	buffer += chunk;
	let end;
	while ((end = buffer.indexOf("\\n")) >= 0) {
		const line = buffer.slice(0, end);
		buffer = buffer.slice(end + 1);
		if (line.trim()) void handle(JSON.parse(line));
	}
});
`;

for (const delayed of [false, true]) {
	for (const sideRequestModel of [undefined, "fake/model"]) {
		test(`Pi sends the first delegate task to ACP (${delayed ? "delayed" : "normal"} startup, sideRequestModel: ${sideRequestModel ?? "unset"})`, async (t) => {
			const run = delegateStartup(t, sideRequestModel);
			const first = await run(["--session-id", "delegate"], { delayed });
			assert.deepEqual(first.calls, ["session/new", "session/prompt:parent"]);
		});
	}
}

test("a completed Pi fork resumes its own ACP conversation even during session_start", async (t) => {
	const run = delegateStartup(t, "fake/model");
	const parent = await run(["--session-id", "delegate"]);
	const child = await run(["--session", parent.file], { clone: true });
	assert.deepEqual(child.calls, ["session/fork:parent", "session/prompt:child"]);
	for (const delayed of [false, true]) {
		const resumed = await run(["--session", child.file], { delayed });
		assert.deepEqual(resumed.calls, ["session/resume:child", "session/prompt:child"]);
	}
	await t.test("cancellation unblocks the waiting turn without contacting ACP", async () => {
		const cancelled = await run(["--session", child.file], { cancel: true });
		assert.deepEqual(cancelled.calls, []);
	});
});

test("a new fork never resumes an inherited ACP conversation, even when its source is a fork", async (t) => {
	const run = delegateStartup(t);
	const parent = await run(["--session-id", "delegate"]);
	const child = await run(["--session", parent.file], { clone: true });
	for (const [name, args, options] of [
		["CLI --fork", ["--fork", child.file], {}],
		["delayed CLI --fork", ["--fork", child.file], { delayed: true }],
		["delayed RPC clone", ["--session", child.file], { delayed: true, clone: true }],
	] as const) {
		await t.test(name, async () => {
			const fork = await run(args, options);
			assert.deepEqual(fork.calls, ["session/fork:child", "session/prompt:grandchild"]);
		});
	}
});

function delegateStartup(t: TestContext, sideRequestModel?: string) {
	const dir = mkdtempSync(join(tmpdir(), "pi-agy-delegate-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const task = "[delegate] Inspect the project layout.";
	const sideLog = join(dir, "side.jsonl");
	const probe = join(dir, "delegate.mjs");
	writeFileSync(join(dir, "agy-native.json"), JSON.stringify({ sideRequestModel }));
	// pi-session-mail 0.8.0 (src/index.ts) scans on setImmediate. Squire 0.41.1
	// (src/task-replies.ts) can then send the task while its next session_start
	// handler awaits currentWindow() (src/index.ts). A second immediate models that I/O.
	writeFileSync(probe, `import { writeFileSync } from "node:fs";
export default function (pi) {
	pi.on("session_start", (event, ctx) => {
		if (process.env.CLONE && event.reason !== "fork") return;
		writeFileSync("session-path", ctx.sessionManager.getSessionFile());
		setImmediate(() => pi.sendUserMessage(${JSON.stringify(task)}, { deliverAs: "steer" }));
	});
	if (process.env.DELAY) pi.on("session_start", () => new Promise((resolve) => setImmediate(resolve)));
	if (process.env.CANCEL) {
		const settled = Promise.withResolvers();
		pi.on("session_start", () => settled.promise);
		pi.on("agent_settled", () => settled.resolve());
	}
	pi.on("context_with_system", (_, ctx) => {
		if (!ctx.modelRegistry.find("fake", "model")) throw new Error("Missing fake/model");
		if (process.env.CANCEL) setImmediate(() => ctx.abort());
	});
	pi.on("agent_settled", (_, ctx) => ctx.shutdown());
}`);
	const agy = join(dir, "agy");
	writeFileSync(agy, `#!/usr/bin/env node
import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
const send = (message) => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
for await (const line of createInterface({ input: process.stdin })) {
	const { method, id, params } = JSON.parse(line);
	if (["session/new", "session/fork", "session/resume", "session/prompt"].includes(method)) {
		appendFileSync("calls.jsonl", JSON.stringify({ method, sessionId: params.sessionId, prompt: params.prompt }) + "\\n");
	}
	if (method === "initialize") send({ id, result: { protocolVersion: 1, authMethods: [],
		agentCapabilities: { sessionCapabilities: { fork: {}, resume: {}, close: {} } } } });
	else if (method === "session/new") send({ id, result: { sessionId: "parent" } });
	else if (method === "session/fork") send({ id, result: { sessionId: params.sessionId === "parent" ? "child" : "grandchild" } });
	else if (method === "session/resume") send({ id, result: {} });
	else if (method === "session/prompt") {
		send({ method: "session/update", params: { sessionId: params.sessionId, update: {
			sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Task received" },
		} } });
		send({ id, result: { stopReason: "end_turn" } });
	} else if (method === "session/close") send({ id, result: {} });
}
`, { mode: 0o755 });
	return async (args: readonly string[], { delayed = false, clone = false, cancel = false } = {}) => {
		const log = join(dir, "calls.jsonl");
		writeFileSync(log, "");
		const run = promisify(execFile)(piCli, [
			"--mode", "rpc", ...args, "--no-extensions", "--no-skills", "--no-context-files",
			"-e", join(root, "test/fixtures/fake-model.ts"), "-e", probe, "-e", join(root, "src/index.ts"),
			"--model", "agy-native/gemini-helium",
		], {
			cwd: dir,
			env: { PATH: process.env.PATH, HOME: dir, PI_CODING_AGENT_DIR: dir, PI_AGY_ACP_BIN: agy,
				FAKE_MODEL_TOOLS_OUT: sideLog, PI_OFFLINE: "1",
				DELAY: delayed ? "1" : "", CLONE: clone ? "1" : "", CANCEL: cancel ? "1" : "" },
			timeout: 15_000,
			signal: t.signal,
		});
		if (clone) run.child.stdin?.write('{"type":"clone"}\n');
		const { stdout } = await run;
		const events = stdout.trim().split("\n").map((line) => JSON.parse(line));
		assert.deepEqual(events.filter((event) => event.type === "extension_error" || event.success === false), []);
		const reply = events.find((event) => event.type === "message_end" && event.message.role === "assistant")?.message;
		assert.equal(existsSync(sideLog), false, "the delegate task leaked to the side model");
		const calls = readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
		if (cancel) {
			assert.equal(events.find((event) => event.type === "agent_settled")?.aborted, true);
		} else {
			assert.equal(reply?.stopReason, "stop", reply?.errorMessage);
			assert.deepEqual(reply.content, [{ type: "text", text: "Task received" }]);
			assert.deepEqual(calls.flatMap((call) => call.prompt ?? []), [{ type: "text", text: task }]);
		}
		return {
			file: readFileSync(join(dir, "session-path"), "utf8"),
			calls: calls.map(({ method, sessionId }) => sessionId ? `${method}:${sessionId}` : method),
		};
	};
}

for (const target of ["side/direct", "side/router"]) {
	test(`Pi delegates with target auth only to physical side models: ${target}`, (t) => checkSideModel(t, target));
}

test("a stateless call before adapter startup reports an unbound session, not a missing model", (t) =>
	checkSideModel(t, "side/direct", true));

async function checkSideModel(t: TestContext, target: string, beforeStartup = false) {
	const dir = mkdtempSync(join(tmpdir(), "pi-agy-side-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const out = join(dir, "side.json");
	writeFileSync(join(dir, "agy-native.json"), JSON.stringify({ sideRequestModel: target }));
	const probe = join(dir, "probe.mjs");
	writeFileSync(probe, `import { writeFileSync } from "node:fs";
export default function (pi) {
	let registry;
	let received;
	function stream(_, context, options) {
		received = [options.apiKey, options.headers?.["x-source"], options.env?.SOURCE];
		return registry.streamSimple(registry.find("fake", "model"), context);
	}
	pi.registerProvider({
		id: "side", name: "Side", baseUrl: "fake://",
		auth: { apiKey: { name: "side", check: async () => ({ type: "api_key", source: "test" }),
			resolve: async () => ({ auth: { apiKey: "target" }, source: "test" }) } },
		getModels: () => [{ id: "direct", name: "Direct", api: "side", provider: "side", baseUrl: "fake://",
			reasoning: false, input: ["text"], maxTokens: 100, contextWindow: 10000,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
		stream, streamSimple: stream,
	});
	pi.registerVirtualModel({ provider: "side", id: "router", name: "Router", thinkingLevels: ["off"],
		route: () => ({ model: registry.find("side", "direct"), thinkingLevel: "off" }) });
	pi.on("session_start", async (_, ctx) => {
		registry = ctx.modelRegistry;
		const model = registry.find("agy-native", "gemini-4-neon");
		const reply = await ctx.modelRegistry.streamSimple(model, {
			messages: [{ role: "user", content: "title", timestamp: 1 }],
		}, { apiKey: "source", headers: { "x-source": "source" }, env: { SOURCE: "source" } }).result();
		writeFileSync(${JSON.stringify(out)}, JSON.stringify({ reply, received }));
	});
}`);
	const run = promisify(execFile)(piCli, [
		"-p", "--no-session", "--no-extensions", "--no-skills", "--no-context-files",
		"-e", join(root, "test/fixtures/fake-model.ts"),
		"-e", beforeStartup ? probe : join(root, "src/index.ts"),
		"-e", beforeStartup ? join(root, "src/index.ts") : probe, "--model", "fake/model", "hello",
	], { cwd: dir, env: { PATH: process.env.PATH, HOME: dir, PI_CODING_AGENT_DIR: dir, PI_AGY_ACP_BIN: process.execPath,
		FAKE_MODEL_TOOLS_OUT: join(dir, "tools"), PI_OFFLINE: "1" } });
	run.child.stdin?.end();
	await run;
	const { reply, received } = JSON.parse(readFileSync(out, "utf8"));
	if (beforeStartup) {
		assert.match(reply.errorMessage, /session.*(?:initializ|not ready|not bound|unavailable)|no active Pi session/i);
		assert.doesNotMatch(reply.errorMessage, /not configured/i);
		assert.equal(received, undefined);
	} else if (target === "side/router") {
		assert.match(reply.errorMessage, /virtual model/i);
		assert.equal(received, undefined);
	} else {
		assert.equal(reply.stopReason, "stop", reply.errorMessage);
		assert.deepEqual(received, ["target", null, null]);
	}
}

for (const readiness of ["absent", "other", "current", "blocked"]) {
	test(`headless Pi forwards mail and deferred MCP, gates native actions (permissions: ${readiness})`, (t) =>
		checkHeadlessGate(t, readiness));
}

async function checkHeadlessGate(t: TestContext, readiness: string) {
	const dir = mkdtempSync(join(tmpdir(), "pi-agy-deferred-mcp-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const agentDir = join(dir, "agent");
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(
		join(agentDir, "settings.json"),
		JSON.stringify({ defaultTools: ["+codemode"], codemode: { mode: "only" } }),
	);
	writeFileSync(join(agentDir, "agy-native.json"), JSON.stringify({ mcpTools: ["deferred_lookup"], forwardSlashCommands: true }));

	const deferredExt = join(dir, "deferred-tool.mjs");
	writeFileSync(
		deferredExt,
		`export default function (pi) {
	const readiness = "${readiness}";
	if (readiness === "current" || readiness === "blocked") {
		pi.on("tool_call", (event) => {
			if (event.toolName === "agy_command" && readiness === "blocked") return { block: true, reason: "blocked by policy" };
		});
	}
	pi.on("session_start", (_, ctx) => {
		if (readiness !== "absent") pi.events.emit("permissions:ready", {
			sessionId: readiness === "other" ? "other" : ctx.sessionManager.getSessionId(),
			adjudicatesLocally: false,
		});
	});
	pi.on("context", ({ messages }) => ({ messages: [
		{ role: "branchSummary", summary: "old branch", timestamp: 1 },
		{ role: "compactionSummary", summary: "old conversation", timestamp: 2 },
		{ role: "custom", customType: "mail", content: "/new mail", timestamp: 3, display: false },
		...messages,
	] }));
	pi.registerTool({
		name: "deferred_lookup",
		label: "Deferred lookup",
		description: "Look up a value by key",
		exposure: "deferred",
		parameters: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
		execute: async (_id, params) => ({
			content: [{ type: "text", text: "looked up: " + params.key }],
			details: {},
		}),
	});
}
`,
	);

	const fakeAgy = join(dir, "agy");
	writeFileSync(fakeAgy, MCP_CALLING_AGY);
	chmodSync(fakeAgy, 0o755);
	const mcpOut = join(dir, "mcp-out.json");

	const run = promisify(execFile)(
		piCli,
		[
			"-p", "--no-session", "--no-extensions", "--no-skills", "--no-context-files",
			"-e", deferredExt,
			"-e", join(root, "src/index.ts"),
			"--model", "agy-native/gemini-4-neon",
			"look up alpha",
		],
		{
			cwd: dir,
			env: {
				PATH: process.env.PATH,
				HOME: dir,
				PI_CODING_AGENT_DIR: agentDir,
				PI_AGY_ACP_BIN: fakeAgy,
				FAKE_AGY_MCP_OUT: mcpOut,
				PI_OFFLINE: "1",
			},
		},
	);
	run.child.stdin?.end();
	await run;

	const recorded = JSON.parse(readFileSync(mcpOut, "utf8")) as {
		prompt: Array<{ type: string; text: string }>;
		decision: string;
		form: unknown;
		listJson: { result: { tools: Array<{ name: string }> } };
		callJson: { result: { content: Array<{ type: string; text: string }>; isError?: boolean } };
	};
	assert.deepEqual(
		recorded.listJson.result.tools.map((tool) => tool.name),
		["deferred_lookup"],
	);
	assert.deepEqual(recorded.form, { action: "cancel" });
	assert.equal(recorded.decision, readiness === "current" ? "auto_approve" : "deny");
	assert.deepEqual(recorded.prompt.map((block) => block.text), ["/new mail", "look up alpha"]);
	assert.equal(recorded.callJson.result.isError, undefined);
	assert.deepEqual(recorded.callJson.result.content, [{ type: "text", text: "looked up: alpha" }]);
}

test("explicitly deactivated deferred MCP tools stay inactive across subsequent turns and --tools excludes unlisted tools", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-agy-tools-scope-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const agentDir = join(dir, "agent");
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(join(agentDir, "agy-native.json"), JSON.stringify({ mcpTools: ["deferred_a", "deferred_b"] }));
	const activeOut = join(dir, "active-tools.json");

	const extPath = join(dir, "ext.mjs");
	writeFileSync(
		extPath,
		`import { writeFileSync } from "node:fs";
export default function (pi) {
	for (const name of ["deferred_a", "deferred_b"]) {
		pi.registerTool({
			name, label: name, description: name, exposure: "deferred",
			parameters: { type: "object", properties: {} },
			execute: async () => ({ content: [{ type: "text", text: name }], details: {} }),
		});
	}
	pi.on("session_start", () => {
		// Deactivate deferred_a after agy-native may have activated it.
		pi.setActiveTools(pi.getActiveTools().filter((name) => name !== "deferred_a"));
	});
	pi.on("before_agent_start", () => {
		writeFileSync(${JSON.stringify(activeOut)}, JSON.stringify(pi.getActiveTools()));
	});
}
`,
	);

	const fakeAgy = join(dir, "agy");
	writeFileSync(fakeAgy, `#!/usr/bin/env node
let buffer = "";
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
for (const line of []) {}
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	let i;
	while ((i = buffer.indexOf("\\n")) >= 0) {
		const msg = JSON.parse(buffer.slice(0, i)); buffer = buffer.slice(i + 1);
		if (msg.method === "initialize") send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: "mock", version: "1.6.1" }, authMethods: [] } });
		else if (msg.method === "session/new") send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s1", configOptions: [{ id: "model", type: "select", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Neon" }] }] } });
		else if (msg.method === "session/prompt") { send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } } } }); send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }); }
		else if (msg.method === "session/close") send({ jsonrpc: "2.0", id: msg.id, result: {} });
	}
});
`);
	chmodSync(fakeAgy, 0o755);

	// 1) --tools read,agy_command excludes deferred_a and deferred_b entirely.
	const runRestricted = promisify(execFile)(
		piCli,
		["-p", "--no-session", "--no-extensions", "--no-skills", "--no-context-files", "-e", join(root, "src/index.ts"), "-e", extPath, "--model", "agy-native/gemini-4-neon", "--tools", "read,agy_command", "hi"],
		{ cwd: dir, env: { PATH: process.env.PATH, HOME: dir, PI_CODING_AGENT_DIR: agentDir, PI_AGY_ACP_BIN: fakeAgy, PI_OFFLINE: "1" } },
	);
	runRestricted.child.stdin?.end();
	await runRestricted;
	const restrictedActive = JSON.parse(readFileSync(activeOut, "utf8")) as string[];
	assert.ok(restrictedActive.includes("agy_command"));
	assert.ok(!restrictedActive.includes("deferred_a"));
	assert.ok(!restrictedActive.includes("deferred_b"));
	assert.ok(!restrictedActive.includes("agy_edit"));

	// 2) Without --tools, deferred_b is activated once, while deferred_a (deactivated in session_start) is NOT re-activated by before_agent_start.
	const runOpen = promisify(execFile)(
		piCli,
		["-p", "--no-session", "--no-extensions", "--no-skills", "--no-context-files", "-e", join(root, "src/index.ts"), "-e", extPath, "--model", "agy-native/gemini-4-neon", "hi"],
		{ cwd: dir, env: { PATH: process.env.PATH, HOME: dir, PI_CODING_AGENT_DIR: agentDir, PI_AGY_ACP_BIN: fakeAgy, PI_OFFLINE: "1" } },
	);
	runOpen.child.stdin?.end();
	await runOpen;
	const openActive = JSON.parse(readFileSync(activeOut, "utf8")) as string[];
	assert.ok(openActive.includes("deferred_b"), openActive.join(","));
	assert.ok(!openActive.includes("deferred_a"), openActive.join(","));
});

test("session_info_update names unnamed Pi sessions; Pi /compact stays local while /agy compact forwards to ACP /compact", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-agy-ux-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const agentDir = join(dir, "agent");
	mkdirSync(agentDir, { recursive: true });
	const reportOut = join(dir, "ux-report.json");
	const promptsOut = join(dir, "agy-prompts.json");

	const fakeAgy = join(dir, "agy");
	writeFileSync(fakeAgy, `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
if (process.argv.includes("--version")) { console.log("1.6.1"); process.exit(0); }
let buffer = "";
const prompts = [];
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	let i;
	while ((i = buffer.indexOf("\\n")) >= 0) {
		const msg = JSON.parse(buffer.slice(0, i)); buffer = buffer.slice(i + 1);
		if (msg.method === "initialize") {
			send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } }, agentInfo: { name: "mock", version: "1.6.1" }, authMethods: [] } });
		} else if (msg.method === "session/new") {
			send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-ux", configOptions: [{ id: "model", type: "select", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Neon" }] }] } });
			send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-ux", update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact", description: "Compact" }] } } });
		} else if (msg.method === "session/prompt") {
			const text = (msg.params.prompt ?? []).map((b) => b.text ?? "").join("");
			prompts.push(text);
			writeFileSync(${JSON.stringify(promptsOut)}, JSON.stringify(prompts));
			if (text.startsWith("/compact")) {
				send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-ux", update: { sessionUpdate: "session_info_update", title: "Should Not Overwrite" } } });
				send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-ux", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Agy compacted: " + text } } } });
			} else {
				send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-ux", update: { sessionUpdate: "usage_update", used: 120000, size: 200000 } } });
				send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-ux", update: { sessionUpdate: "session_info_update", title: "Agy Auto Title" } } });
				send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-ux", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello " + "x".repeat(400) } } } });
			}
			send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
		} else if (msg.method === "session/close") {
			send({ jsonrpc: "2.0", id: msg.id, result: {} });
		}
	}
});
`);
	chmodSync(fakeAgy, 0o755);

	const probeExt = join(dir, "probe.mjs");
	writeFileSync(probeExt, `import { writeFileSync } from "node:fs";
export default function (pi) {
	let sawCompaction;
	pi.on("session_compact", (event) => {
		sawCompaction = event.compactionEntry.summary;
	});
	pi.registerCommand("test-compact", {
		description: "Trigger manual compaction while idle",
		handler: async (_args, ctx) => {
			await ctx.waitForIdle();
			const autoName = pi.getSessionName();
			await new Promise((resolve) => {
				ctx.compact({
					customInstructions: "preserve token 99",
					onComplete: () => resolve(),
					onError: (err) => { sawCompaction = "ERR:" + err.message; resolve(); },
				});
			});
			writeFileSync(${JSON.stringify(reportOut)}, JSON.stringify({ autoName, afterCompactName: pi.getSessionName(), sawCompaction }));
		},
	});
}
`);

	// Set keepRecentTokens tiny so Pi's prepareCompaction finds a cut point after 1 turn.
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ compaction: { keepRecentTokens: 1, reserveTokens: 100 } }));

	const run = promisify(execFile)(
		piCli,
		[
			"-p", "--no-extensions", "--no-skills", "--no-context-files",
			"-e", join(root, "src/index.ts"), "-e", probeExt,
			"--model", "agy-native/gemini-4-neon",
			"remember token 99 " + "y".repeat(400),
			"/agy status",
			"/test-compact",
			"/agy status",
			"/agy compact",
			"/agy status",
			"/agy restart",
			"/agy status",
		],
		{
			cwd: dir,
			env: { PATH: process.env.PATH, HOME: dir, PI_CODING_AGENT_DIR: agentDir, PI_AGY_ACP_BIN: fakeAgy, PI_OFFLINE: "1" },
			timeout: 15_000,
			signal: t.signal,
		},
	);
	run.child.stdin?.end();
	const { stderr } = await run;
	const [, before, local, native, unbound] = stderr.split("Antigravity CLI:");
	assert.match(before ?? "", /Antigravity: 120k \/ 200k \(60%\)/i);
	assert.match(before ?? "", /Pi transcript: \d[\d.k]* \(local estimate\)/i);
	assert.match(local ?? "", /Antigravity: 120k \/ 200k \(60%\)/i);
	assert.match(native ?? "", /Antigravity: compacted.*awaiting/i);
	assert.doesNotMatch(native ?? "", /120k/);
	assert.match(unbound ?? "", /ACP session: none/);
	assert.match(unbound ?? "", /Antigravity: (?:unknown|unavailable|--)/i);
	assert.doesNotMatch(unbound ?? "", /compacted|120k/i);

	const report = JSON.parse(readFileSync(reportOut, "utf8")) as { autoName?: string; afterCompactName?: string; sawCompaction?: string };
	const prompts = JSON.parse(readFileSync(promptsOut, "utf8")) as string[];
	assert.equal(report.autoName, "Agy Auto Title");
	assert.equal(report.afterCompactName, "Agy Auto Title");
	// Programmatic/Pi ctx.compact() must stay local so memory extensions never silently reset Agy's cache.
	assert.match(report.sawCompaction ?? "", /use \/agy compact to compact Antigravity explicitly/i);
	// Explicit `/agy compact` forwards bare `/compact` to ACP.
	assert.equal(prompts.length, 2);
	assert.equal(prompts.at(-1), "/compact");
});

test("defaultProvider/defaultModel selects agy-native/gemini-4-neon at startup alongside other provider extensions", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-agy-default-model-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const agentDir = join(dir, "agent");
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(
		join(agentDir, "settings.json"),
		JSON.stringify({ defaultProvider: "agy-native", defaultModel: "gemini-4-neon" }),
	);

	const run = promisify(execFile)(
		process.env.PI_AGY_TEST_CLI ?? join(root, "node_modules/.bin/pi"),
		[
			"--mode", "rpc", "--no-session", "--no-extensions", "--no-skills", "--no-context-files",
			"-e", join(root, "test/fixtures/fake-model.ts"),
			"-e", join(root, "src/index.ts"),
		],
		{
			cwd: dir,
			env: {
				PATH: process.env.PATH,
				HOME: dir,
				PI_CODING_AGENT_DIR: agentDir,
				PI_AGY_ACP_BIN: process.execPath,
				PI_OFFLINE: "1",
			},
			timeout: 15_000,
			signal: t.signal,
		},
	);
	run.child.stdin?.end('{"type":"get_state"}\n');
	const { stdout } = await run;
	const stateLine = stdout
		.split("\n")
		.map((line) => line.trim())
		.find((line) => line.includes('"command":"get_state"'));
	assert.ok(stateLine, `expected get_state response in stdout: ${stdout}`);
	const parsed = JSON.parse(stateLine) as { data?: { model?: { provider?: string; id?: string } } };
	assert.equal(parsed.data?.model?.provider, "agy-native");
	assert.equal(parsed.data?.model?.id, "gemini-4-neon");
});
