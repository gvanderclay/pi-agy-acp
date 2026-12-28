import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	createInitialSystemMessage,
	type AssistantMessage,
	type Message,
	type StreamOptions,
	type Tool,
	type ToolResultMessage,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import type {
	AcpPromptCall,
	AcpSessionResumeOptions,
	AcpSessionStartOptions,
	AcpTransport,
	AcpUpdateListener,
} from "../src/acp-client.ts";
import type { AcpAgentInfo, AcpPromptResult, AcpSessionConfig, AcpSessionUpdate } from "../src/acp-wire.ts";
import { GATE_URL_ENV, type HookToolCall } from "../src/hook-gate.ts";
import {
	agyRoleInstructions,
	approvalToolCall,
	BASELINE_MODELS,
	createAgyNativeProvider,
	modelsFromSessionConfig,
	normalizeTurnUsage,
	type AgyNativeProviderHandle,
	type AgyNativeProviderOptions,
	type SessionView,
} from "../src/provider.ts";

// Codemode can hide Pi's read declaration; Agy reads must still go through Pi's read.
function makeContext(messages: Message[], tools: Tool[] = []): TranscriptContext {
	const sys = createInitialSystemMessage("Pi prompt", tools);
	return { messages: sys ? [sys, ...messages] : [...messages] } as TranscriptContext;
}

const user = (content: string, timestamp: number): Message => ({ role: "user", content, timestamp });

function makeMockConfig(): AcpSessionConfig {
	return {
		model: {
			configId: "model",
			currentValue: "gemini-4-neon",
			choices: [
				{ value: "gemini-4-neon", name: "Gemini 4 Neon", description: undefined },
				{ value: "gemini-3.8-flash", name: "Gemini 3.8 Flash", description: undefined },
				{ value: "claude-opus-5-5", name: "Claude Opus 5.5", description: undefined },
				{ value: "gpt-oss-120b-medium", name: "GPT-OSS 120B", description: undefined },
			],
		},
		thoughtLevel: {
			configId: "thought_level",
			currentValue: "high",
			choices: [
				{ value: "low", name: "Low", description: undefined },
				{ value: "medium", name: "Medium", description: undefined },
				{ value: "high", name: "High", description: undefined },
				{ value: "xhigh", name: "Extra", description: undefined },
			],
		},
		availableModelVariants: [
			{ value: "gemini-4-neon-low", name: "Neon Low", description: undefined },
			{ value: "gemini-4-neon-medium", name: "Neon Medium", description: undefined },
			{ value: "gemini-4-neon-high", name: "Neon High", description: undefined },
			{ value: "gemini-4-neon-xhigh", name: "Neon Extra", description: undefined },
			{ value: "gemini-3.8-flash-low", name: "Flash Low", description: undefined },
			{ value: "gemini-3.8-flash-medium", name: "Flash Medium", description: undefined },
			{ value: "gemini-3.8-flash-high", name: "Flash High", description: undefined },
			{ value: "claude-opus-5-5-low", name: "Opus Low", description: undefined },
			{ value: "claude-opus-5-5-high", name: "Opus High", description: undefined },
			{ value: "gpt-oss-120b-medium", name: "GPT-OSS", description: undefined },
		],
	};
}

const USAGE = { inputTokens: 100_000, outputTokens: 20, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 100_020 };

class MockAcpTransport implements AcpTransport {
	readonly createdSessions: AcpSessionStartOptions[] = [];
	readonly resumedSessions: AcpSessionResumeOptions[] = [];
	readonly cancelledSessions: string[] = [];
	readonly prompts: AcpPromptCall[] = [];
	gateUrl = "";
	allowPermission: (toolCallId: string | undefined) => boolean = () => false;
	private seq = 0;
	private readonly configs = new Map<string, AcpSessionConfig>();
	private readonly listeners = new Map<string, AcpUpdateListener>();
	private readonly observers = new Set<(sessionId: string, update: AcpSessionUpdate | undefined, raw: unknown) => void>();
	promptImpl: (req: AcpPromptCall) => Promise<AcpPromptResult> = async () => ({ stopReason: "end_turn", usage: USAGE });

	async ensureReady(): Promise<AcpAgentInfo> {
		return { protocolVersion: 1, name: "mock", version: "1.5.18", authMethods: [], supportsResume: true, supportsClose: true, supportsSystemPromptAppend: true };
	}

	async createSession(options: AcpSessionStartOptions) {
		this.createdSessions.push(options);
		const sessionId = `acp-${++this.seq}`;
		this.configs.set(sessionId, makeMockConfig());
		return { sessionId, config: makeMockConfig() };
	}

	async resumeSession(options: AcpSessionResumeOptions) {
		this.resumedSessions.push(options);
		this.configs.set(options.sessionId, makeMockConfig());
		return { sessionId: options.sessionId, config: makeMockConfig() };
	}

	async closeSession(sessionId: string) {
		this.configs.delete(sessionId);
	}

	sessionConfig(sessionId: string) {
		return this.configs.get(sessionId);
	}

	async setMode(sessionId: string, modeId: string) {
		const config = this.configs.get(sessionId)!;
		config.mode = { configId: "mode", currentValue: modeId, choices: [] };
		return config;
	}

	async setConfigOption(sessionId: string, configId: string, value: string) {
		const cfg = this.configs.get(sessionId) ?? makeMockConfig();
		if (configId === "model" && cfg.model) cfg.model = { ...cfg.model, currentValue: value };
		if (configId === "thought_level" && cfg.thoughtLevel) cfg.thoughtLevel = { ...cfg.thoughtLevel, currentValue: value };
		this.configs.set(sessionId, cfg);
		return cfg;
	}

	setUpdateListener(sessionId: string, listener: AcpUpdateListener | undefined) {
		if (listener) this.listeners.set(sessionId, listener);
		else this.listeners.delete(sessionId);
	}

	observeSessionUpdates(observer: (sessionId: string, update: AcpSessionUpdate | undefined, raw: unknown) => void) {
		this.observers.add(observer);
		return () => this.observers.delete(observer);
	}

	emit(sessionId: string, update: AcpSessionUpdate) {
		const raw = { sessionId, update };
		this.listeners.get(sessionId)?.(update, raw);
		for (const observer of this.observers) observer(sessionId, update, raw);
	}

	emitRaw(sessionId: string, rawUpdate: Record<string, unknown>) {
		const raw = { sessionId, update: rawUpdate };
		for (const observer of this.observers) observer(sessionId, undefined, raw);
	}

	text(sessionId: string, text: string) {
		this.emit(sessionId, { type: "agent_message_chunk", text });
	}

	/** Runs the pi-gate hook the way Agy would, returning Pi's decision. */
	async hook(toolCall: { id: string; name: string; args: Record<string, unknown> }, conversationId: string) {
		const response = await fetch(this.gateUrl, { method: "POST", body: JSON.stringify({ toolCall, conversationId }) });
		return (await response.json()) as { decision: string; reason?: string };
	}

	async prompt(request: AcpPromptCall): Promise<AcpPromptResult> {
		this.prompts.push(request);
		const onAbort = () => this.cancel(request.sessionId);
		request.signal?.addEventListener("abort", onAbort, { once: true });
		try {
			return await this.promptImpl(request);
		} finally {
			request.signal?.removeEventListener("abort", onAbort);
		}
	}

	cancel(sessionId: string) {
		this.cancelledSessions.push(sessionId);
	}

	dispose() {}
}

const promptText = (call: AcpPromptCall) => call.prompt.map((block) => (block.type === "text" ? block.text : `[${block.type}]`)).join("\n");

function setup(overrides: Partial<AgyNativeProviderOptions> = {}) {
	const transport = new MockAcpTransport();
	const notices: string[] = [];
	const handle = createAgyNativeProvider({
		cacheDir: "/tmp/pi-agy-native-unit-test",
		geminiDir: "/tmp/pi-agy-native-unit-test/gemini",
		parkBatchMs: 0,
		checkAvailable: () => true,
		installGate: () => {},
		notify: (message) => notices.push(message),
		createTransport: (env, allowPermission) => {
			transport.gateUrl = env[GATE_URL_ENV];
			transport.allowPermission = allowPermission;
			return transport;
		},
		...overrides,
	});
	handle.syncSession({ piSessionId: "pi-1", cwd: "/work" });
	const model = handle.provider.getModels().find((m) => m.id === "gemini-4-neon")!;
	const send = (messages: Message[], options: Partial<StreamOptions> = {}) =>
		handle.provider.streamSimple(model, makeContext(messages), live(handle, options)).result();
	return { handle, transport, model, send, notices };
}

function live(handle: AgyNativeProviderHandle, options: Partial<StreamOptions> = {}): StreamOptions {
	const signal = options.signal ?? new AbortController().signal;
	handle.expectLiveRequest(signal);
	return { signal, sessionId: "pi-1", onProviderStreamEvent: () => {}, ...options };
}

const textOf = (message: AssistantMessage) =>
	message.content.map((part) => (part.type === "text" ? part.text : "")).join("");

const toolResult = (call: AssistantMessage, text: string, isError: boolean, timestamp: number): ToolResultMessage => {
	const toolCall = call.content.find((part) => part.type === "toolCall");
	assert.ok(toolCall && toolCall.type === "toolCall");
	return { role: "toolResult", toolCallId: toolCall.id, toolName: toolCall.name, content: [{ type: "text", text }], isError, timestamp };
};

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => (resolve = r));
	return { promise, resolve };
}


test("modelsFromSessionConfig maps per-model thinking levels and context windows accurately", () => {
	const models = modelsFromSessionConfig(makeMockConfig());
	const byId = new Map(models.map((m) => [m.id, m]));

	assert.equal(byId.get("gemini-4-neon")?.reasoning, true);
	assert.equal(byId.get("gemini-4-neon")?.thinkingLevelMap?.xhigh, "xhigh");
	assert.equal(byId.get("gemini-4-neon")?.contextWindow, 512_000);
	assert.equal(byId.get("gemini-4-neon")?.thinkingLevelMap?.off, null);

	assert.equal(byId.get("claude-opus-5-5")?.reasoning, true);
	assert.equal(byId.get("claude-opus-5-5")?.thinkingLevelMap?.xhigh, null);
	assert.equal(byId.get("claude-opus-5-5")?.contextWindow, 1_000_000);
	assert.equal(byId.get("claude-opus-5-5")?.maxTokens, 128_000);

	assert.equal(byId.get("gpt-oss-120b-medium")?.reasoning, false);
	assert.equal(byId.get("gpt-oss-120b-medium")?.thinkingLevelMap, undefined);
	assert.equal(byId.get("gpt-oss-120b-medium")?.contextWindow, 128_000);
});

test("the offline roster contains only active baseline models", () => {
	assert.deepEqual(BASELINE_MODELS.map((model) => model.id).sort(), [
		"claude-opus-5-5", "claude-sonnet-5-5", "gemini-4-carbon", "gemini-4-hydrogen", "gemini-4-neon", "gemini-helium",
	]);
	assert.equal(BASELINE_MODELS.find((model) => model.id === "gemini-4-neon")?.contextWindow, 512_000);
});

test("contextWindow overrides baseline, cached, and newly discovered models", async (t) => {
	const { handle, model } = setup({ contextWindow: 320_000 });
	t.after(() => handle.dispose());
	assert.equal(model.contextWindow, 320_000);
	const { provider } = handle;
	assert.ok(provider.refreshModels);
	for (const allowNetwork of [false, true]) {
		await provider.refreshModels({
			stored: { models: [{ ...model, contextWindow: 1_048_576 }] },
			allowNetwork,
			signal: new AbortController().signal,
			publish: async ({ update }) => {
				update?.();
				return true;
			},
		});
		assert.equal(provider.getModels().length, allowNetwork ? 4 : 1);
		assert.equal(provider.getModels().find((entry) => entry.id === model.id)?.contextWindow, 320_000);
	}
});

test("an advertised none effort enables Pi's off level", () => {
	const config = makeMockConfig();
	config.availableModelVariants.push({ value: "gemini-4-neon-none", name: "Neon None", description: undefined });
	const models = modelsFromSessionConfig(config);
	assert.equal(models.find((model) => model.id === "gemini-4-neon")?.thinkingLevelMap?.off, "none");
});

test("usage is scaled even when Agy runs tools without Pi approval steps", () => {
	for (const steps of [0, 1]) {
		const usage = normalizeTurnUsage(BASELINE_MODELS[0], { ...USAGE, inputTokens: 40_000, cachedReadTokens: 60_000 },
			{ used: 10_020, size: 450_000 }, steps);
		assert.equal(usage.input, 4_000);
		assert.equal(usage.cacheRead, 6_000);
		assert.equal(usage.totalTokens, 10_020);
	}
});

test("normalizeTurnUsage scales multi-step cumulative usage to final context occupancy while preserving cache ratio", () => {
	const model = modelsFromSessionConfig(makeMockConfig())[1];
	const normalized = normalizeTurnUsage(
		model,
		{ inputTokens: 6000, outputTokens: 200, cachedReadTokens: 21000, cachedWriteTokens: 3000, thoughtTokens: 50, totalTokens: 30200 },
		{ used: 10200, size: 1_048_576 },
		3,
	);
	// Target prompt context = 10200 - 200 = 10000; 20% input (2000) + 70% cacheRead (7000) + 10% cacheWrite (1000)
	assert.equal(normalized.input, 2000);
	assert.equal(normalized.cacheRead, 7000);
	assert.equal(normalized.cacheWrite, 1000);
	assert.equal(normalized.output, 200);
	assert.equal(normalized.reasoning, 50);
	assert.equal(normalized.totalTokens, 10200);
});

test("a typed message reaches Agy and the next typed message continues the same Agy session", async () => {
	const { transport, send, handle } = setup();
	transport.promptImpl = async (req) => {
		transport.text(req.sessionId, `reply ${transport.prompts.length}`);
		return { stopReason: "end_turn", usage: USAGE };
	};
	try {
		const first = user("hello", 1);
		const reply1 = await send([first]);
		assert.equal(reply1.stopReason, "stop");
		assert.equal(textOf(reply1), "reply 1");

		const reply2 = await send([first, reply1, user("and again", reply1.timestamp + 1)]);
		assert.equal(textOf(reply2), "reply 2");
		assert.equal(transport.createdSessions.length, 1);
		assert.deepEqual(transport.prompts.map((p) => p.sessionId), ["acp-1", "acp-1"]);
		assert.deepEqual(transport.prompts.map(promptText), ["hello", "and again"]);
	} finally {
		await handle.dispose();
	}
});

test("Pi's context meter counts Pi's transcript, not Agy's own context", async () => {
	const { send, handle } = setup();
	try {
		const reply = await send([user("hello", 1)]);
		assert.ok(reply.usage.input === USAGE.inputTokens);
		assert.ok(reply.usage.totalTokens > 0 && reply.usage.totalTokens < 1_000, `totalTokens ${reply.usage.totalTokens}`);
	} finally {
		await handle.dispose();
	}
});

test("an allowed Agy command runs and its output becomes the Pi tool result", async () => {
	const { transport, send, handle } = setup();
	const decisions: unknown[] = [];
	transport.promptImpl = async (req) => {
		transport.text(req.sessionId, "Running. ");
		decisions.push(await transport.hook({ id: "tc-1", name: "run_command", args: { CommandLine: "echo hi", Cwd: "/work" } }, req.sessionId));
		transport.emit(req.sessionId, { type: "tool_call_update", toolCallId: "tc-1", title: "echo hi", status: "completed", rawOutput: { output: "hi\n", exit_code: 0 }, content: undefined });
		transport.text(req.sessionId, "Printed hi.");
		return { stopReason: "end_turn", usage: USAGE };
	};
	try {
		const first = user("say hi in the shell", 1);
		const parked = await send([first]);
		assert.equal(parked.stopReason, "toolUse");
		const call = parked.content.find((part) => part.type === "toolCall");
		assert.ok(call && call.type === "toolCall");
		assert.equal(call.name, "agy_command");
		assert.deepEqual(call.arguments, { command: "echo hi", cwd: "/work" });

		const output = await handle.runApprovedTool(call.id, undefined);
		assert.deepEqual(output, {
			text: "hi\n", isError: false,
			details: { command: "echo hi", output: "hi\n", exitCode: 0 },
		});
		assert.deepEqual(decisions, [{ decision: "auto_approve" }]);
		assert.equal(transport.allowPermission("tc-1"), true);
		assert.equal(transport.allowPermission("tc-other"), false);

		const done = await send([first, parked, toolResult(parked, "hi\n", false, 3)]);
		assert.equal(done.stopReason, "stop");
		assert.equal(textOf(done), "Printed hi.");
		assert.equal(transport.prompts.length, 1);
	} finally {
		await handle.dispose();
	}
});

test("a call Pi blocks is denied to Agy with Pi's reason", async () => {
	const { transport, send, handle } = setup();
	const decisions: unknown[] = [];
	transport.promptImpl = async (req) => {
		decisions.push(await transport.hook({ id: "tc-1", name: "run_command", args: { CommandLine: "printenv MY_KEY" } }, req.sessionId));
		transport.text(req.sessionId, "Blocked.");
		return { stopReason: "end_turn", usage: USAGE };
	};
	try {
		const first = user("print the key", 1);
		const parked = await send([first]);
		const done = await send([first, parked, toolResult(parked, "Blocked by rule: secrets", true, 3)]);
		assert.equal(textOf(done), "Blocked.");
		assert.deepEqual(decisions, [{ decision: "deny", reason: "Blocked by rule: secrets" }]);
	} finally {
		await handle.dispose();
	}
});

test("Agy reads become Pi read calls, and Agy reads the file once Pi allows it", async () => {
	const { transport, send, handle } = setup();
	const decisions: unknown[] = [];
	transport.promptImpl = async (req) => {
		decisions.push(await transport.hook({ id: "tc-1", name: "read_file", args: { Path: "/work/notes.txt" } }, req.sessionId));
		return { stopReason: "end_turn", usage: USAGE };
	};
	try {
		const first = user("read notes", 1);
		const parked = await send([first]);
		const call = parked.content.find((part) => part.type === "toolCall");
		assert.ok(call && call.type === "toolCall");
		assert.equal(call.name, "read");
		assert.deepEqual(call.arguments, { path: "/work/notes.txt" });
		await send([first, parked, toolResult(parked, "file text", false, 3)]);
		assert.deepEqual(decisions, [{ decision: "auto_approve" }]);
	} finally {
		await handle.dispose();
	}
});

test("Agy writes and other calls on a file carry the path Pi's path rules check", async () => {
	const { transport, send, handle } = setup();
	transport.promptImpl = async (req) => {
		await transport.hook({ id: "tc-1", name: "write_file", args: { Path: "/work/a.txt", Content: "hi" } }, req.sessionId);
		await transport.hook({ id: "tc-2", name: "list_dir", args: { AbsolutePath: "/home/me/.ssh" } }, req.sessionId);
		return { stopReason: "end_turn", usage: USAGE };
	};
	try {
		const first = user("write", 1);
		const parked = await send([first]);
		const write = parked.content.find((part) => part.type === "toolCall");
		assert.ok(write && write.type === "toolCall");
		assert.equal(write.name, "agy_write");
		assert.deepEqual(write.arguments, { path: "/work/a.txt", content: "hi" });
		const parked2 = await send([first, parked, toolResult(parked, "ok", false, 3)]);
		const list = parked2.content.find((part) => part.type === "toolCall");
		assert.ok(list && list.type === "toolCall");
		assert.deepEqual(list.arguments, { tool: "list_dir", arguments: { AbsolutePath: "/home/me/.ssh" }, path: "/home/me/.ssh" });
	} finally {
		await handle.dispose();
	}
});

test("subagent and unknown tool calls are shown as such and return without output", async () => {
	const { transport, send, handle } = setup();
	transport.promptImpl = async () => {
		await transport.hook({ id: "tc-1", name: "search_web", args: { query: "pi" } }, "subagent-conversation");
		return { stopReason: "end_turn", usage: USAGE };
	};
	try {
		const parked = await send([user("research", 1)]);
		const call = parked.content.find((part) => part.type === "toolCall");
		assert.ok(call && call.type === "toolCall");
		assert.equal(call.name, "agy_search_web");
		assert.deepEqual(call.arguments, { query: "pi", subagent: true });
		const output = await handle.runApprovedTool(call.id, undefined);
		assert.equal(output.isError, false);
		assert.match(output.text, /subagent/);
	} finally {
		await handle.dispose();
	}
});

test("each known Agy tool gets its own approval tool, so Pi rules can tell them apart", () => {
	const call = (name: string, args: Record<string, unknown>) => approvalToolCall({ toolCallId: "tc", toolName: name, args } as HookToolCall, false, "/work");
	assert.deepEqual(call("edit_file", { Path: "/work/a.ts", Target: "old", Replacement: "new" }), {
		name: "agy_edit",
		arguments: { path: "/work/a.ts", oldText: "old", newText: "new" },
	});
	assert.deepEqual(call("write_file", { Path: "/work/b.ts", Content: "body", Overwrite: true, Append: false }), {
		name: "agy_write",
		arguments: { path: "/work/b.ts", content: "body", overwrite: true, append: false },
	});
	const huge = "x".repeat(3000);
	const bounded = call("write_file", { Path: "/work/big.ts", Content: huge });
	assert.equal(bounded.name, "agy_write");
	assert.ok(typeof bounded.arguments.content === "string" && bounded.arguments.content.length < huge.length && bounded.arguments.content.endsWith("…"));
	assert.deepEqual(call("search_web", { query: "pi" }), { name: "agy_search_web", arguments: { query: "pi" } });
	assert.deepEqual(call("invoke_subagent", { Prompt: "go", Role: "r" }), { name: "agy_invoke_subagent", arguments: { arguments: { Prompt: "go", Role: "r" } } });
	assert.deepEqual(call("define_subagent", { name: "helper" }), { name: "agy_invoke_subagent", arguments: { tool: "define_subagent", arguments: { name: "helper" } } });
	assert.deepEqual(call("manage_subagents", { Action: "list" }), { name: "agy_invoke_subagent", arguments: { tool: "manage_subagents", arguments: { Action: "list" } } });
	assert.deepEqual(call("send_message", { Message: "hi" }), { name: "agy_send_message", arguments: { arguments: { Message: "hi" } } });
	assert.deepEqual(call("manage_task", { Action: "status", TaskId: "t-1" }), {
		name: "agy_manage_task",
		arguments: { action: "status", taskId: "t-1", arguments: { Action: "status", TaskId: "t-1" } },
	});
	assert.deepEqual(call("new_tool", { X: 1 }), { name: "agy_tool", arguments: { tool: "new_tool", arguments: { X: 1 } } });
});

test("a hook call with no Pi turn running is denied", async () => {
	const { transport, send, handle } = setup();
	try {
		await send([user("hello", 1)]);
		const decision = await transport.hook({ id: "late", name: "run_command", args: { CommandLine: "ls" } }, "acp-1");
		assert.equal(decision.decision, "deny");
	} finally {
		await handle.dispose();
	}
});

test("a side request without sideRequestModel is refused without creating an Agy session", async () => {
	const { transport, handle, model } = setup();
	try {
		const sideContext = {
			messages: [createInitialSystemMessage("Summarize the conversation.", [])!, user("<conversation>hello</conversation>", 5)],
		} as TranscriptContext;
		const side = await handle.provider.streamSimple(model, sideContext, { signal: new AbortController().signal }).result();
		assert.equal(side.stopReason, "error");
		assert.match(side.errorMessage ?? "", /Antigravity does not serve stateless side requests/);
		assert.match(side.errorMessage ?? "", /sideRequestModel/);
		assert.equal(transport.createdSessions.length, 0);
		assert.equal(transport.prompts.length, 0);
	} finally {
		await handle.dispose();
	}
});

test("a side request is refused without sending its transcript or disturbing the live session", async (t) => {
	const { transport, send, handle, model } = setup();
	t.after(() => handle.dispose());
	transport.promptImpl = async ({ sessionId }) => {
		transport.text(sessionId, "ok");
		return { stopReason: "end_turn", usage: USAGE };
	};
	const first = user("hello", 1);
	const reply = await send([first]);
	assert.equal(reply.stopReason, "stop");
	const side = await handle.provider.streamSimple(model, makeContext([first, reply, user("summarize", 5)])).result();
	assert.equal(side.stopReason, "error");
	assert.match(side.errorMessage ?? "", /side request/i);
	await send([first, reply, user("next", reply.timestamp + 1)]);
	assert.equal(transport.createdSessions.length, 1);
	assert.deepEqual(transport.prompts.map(promptText), ["hello", "next"]);
	assert.equal(transport.prompts[1].sessionId, "acp-1");
});

test("returning to Agy after another model answered keeps the bound session and sends a bounded intervening summary once", async (t) => {
	const { transport, send, handle } = setup();
	t.after(() => handle.dispose());
	transport.promptImpl = async ({ sessionId }) => {
		transport.text(sessionId, "Agy reply");
		return { stopReason: "end_turn", usage: USAGE };
	};
	const first = user("hello", 1);
	const reply = await send([first]);
	const other: AssistantMessage = {
		...reply, provider: "anthropic", model: "claude", responseId: undefined,
		content: [{ type: "text", text: "Claude answered" }], timestamp: reply.timestamp + 2,
	};
	const afterSwitch = [first, reply, user("question for claude", reply.timestamp + 1), other, user("back", reply.timestamp + 3)];
	const returned = await send(afterSwitch);
	assert.equal(returned.stopReason, "stop");
	assert.equal(transport.createdSessions.length, 1);
	assert.equal(transport.resumedSessions.length, 0);
	assert.equal(transport.prompts.length, 2);
	assert.equal(transport.prompts[1].sessionId, "acp-1");
	assert.equal(transport.prompts[1].prompt.length, 2);
	assert.match(promptText(transport.prompts[1]), /<chat-history-summary>[\s\S]*Intervening chat history[\s\S]*question for claude[\s\S]*Claude answered[\s\S]*<\/chat-history-summary>/);
	assert.doesNotMatch(promptText(transport.prompts[1]), /\[User\] hello/);
	assert.equal(transport.prompts[1].prompt[1]?.type === "text" ? transport.prompts[1].prompt[1].text : "", "back");

	// Next Agy turn after returning sends only the new user prompt (no repeated summary).
	const next = await send([...afterSwitch, returned, user("follow up", returned.timestamp + 1)]);
	assert.equal(next.stopReason, "stop");
	assert.equal(promptText(transport.prompts[2]), "follow up");
});

test("switching from another model into Agy starts a fresh session with a bounded summary once", async (t) => {
	const { transport, send, handle } = setup();
	t.after(() => handle.dispose());
	transport.promptImpl = async ({ sessionId }) => {
		transport.text(sessionId, "Agy took over");
		return { stopReason: "end_turn", usage: USAGE };
	};
	const foreign: AssistantMessage = {
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "hidden" },
			{ type: "text", text: "OpenAI answered" },
			{ type: "toolCall", id: "t1", name: "edit", arguments: { path: "src/app.ts" } },
		],
		api: "openai-responses",
		provider: "openai",
		model: "gpt-5",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop",
		timestamp: 2,
	};
	const tr: ToolResultMessage = {
		role: "toolResult",
		toolCallId: "t1",
		toolName: "edit",
		content: [{ type: "text", text: "RAW TOOL DUMP" }],
		isError: false,
		timestamp: 3,
	};
	const messages: Message[] = [user("initial question", 1), foreign, tr, user("continue on agy", 4)];
	const firstAgy = await send(messages);
	assert.equal(firstAgy.stopReason, "stop");
	assert.equal(transport.createdSessions.length, 1);
	assert.match(promptText(transport.prompts[0]), /<chat-history-summary>[\s\S]*openai\/gpt-5[\s\S]*initial question[\s\S]*OpenAI answered[\s\S]*\[Edit\] src\/app\.ts[\s\S]*<\/chat-history-summary>/);
	assert.doesNotMatch(promptText(transport.prompts[0]), /RAW TOOL DUMP|hidden/);
	assert.equal(transport.prompts[0].prompt[1]?.type === "text" ? transport.prompts[0].prompt[1].text : "", "continue on agy");

	const secondAgy = await send([...messages, firstAgy, user("next question", firstAgy.timestamp + 1)]);
	assert.equal(secondAgy.stopReason, "stop");
	assert.equal(transport.createdSessions.length, 1);
	assert.equal(promptText(transport.prompts[1]), "next question");
});

test("a diverged branch without a native continuation fails instead of sending kept messages", async (t) => {
	let view: SessionView | undefined;
	const { transport, send, handle } = setup({ getSessionView: () => view });
	t.after(() => handle.dispose());
	const first = user("hello", 1);
	const reply = await send([first]);
	const mark = { acpSessionId: "acp-1", timestamp: reply.timestamp };
	view = { branchMark: mark, latestTimestamp: () => reply.timestamp + 100, retired: new Set() };
	const result = await send([first, reply, user("different path", reply.timestamp + 1)]);
	assert.equal(result.stopReason, "error");
	assert.match(result.errorMessage ?? "", /could not fork.*\/new/i);
	assert.equal(transport.createdSessions.length, 1);
	assert.deepEqual(transport.prompts.map(promptText), ["hello"]);
});

test("a payload failure releases the idle worker", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { transport, handle, send } = setup({ idleReleaseMs: 100, permissions: "agy" });
	t.after(() => handle.dispose());
	let disposed = false;
	transport.dispose = () => { disposed = true; };
	const result = await send([user("hello", 1)], { onPayload: () => { throw new Error("bad payload"); } });
	assert.equal(result.errorMessage, "bad payload");
	t.mock.timers.tick(100);
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(disposed, true);
});

test("compaction can hide a valid anchor without losing the native continuation", async (t) => {
	const { transport, handle, send } = setup({
		getSessionView: () => ({ branchMark: { acpSessionId: "old", timestamp: 10 }, latestTimestamp: () => 10, retired: new Set() }),
	});
	t.after(() => handle.dispose());
	await send([user("already seen", 1), user("continue", 11)]);
	assert.deepEqual(transport.resumedSessions.map((s) => s.sessionId), ["old"]);
	assert.deepEqual(transport.prompts.map(promptText), ["continue"]);
});

test("an unavailable Agy session fails without starting a fresh one", async (t) => {
	const { transport, handle, send } = setup({
		getSessionView: () => ({ branchMark: { acpSessionId: "gone", timestamp: 1 }, latestTimestamp: () => 1, retired: new Set() }),
	});
	t.after(() => handle.dispose());
	transport.resumeSession = async () => { throw new Error("unknown session"); };
	const result = await send([user("continue", 2)]);
	assert.equal(result.stopReason, "error");
	assert.match(result.errorMessage ?? "", /resume.*\/new/i);
	assert.equal(transport.createdSessions.length, 0);
	assert.equal(transport.prompts.length, 0);
});

test("a warm session receives unseen extension messages and queued prompts exactly once", async (t) => {
	const { transport, send, handle } = setup();
	t.after(() => handle.dispose());
	transport.promptImpl = async ({ sessionId }) => {
		transport.text(sessionId, "ok");
		return { stopReason: "end_turn", usage: USAGE };
	};
	const first = user("hello", 1);
	const reply = await send([first]);
	const messages: Message[] = [
		first, reply,
		{ role: "user", content: [{ type: "text", text: "Session Mail" }], timestamp: reply.timestamp },
		user("Squire finished", reply.timestamp + 2),
		user("follow up", reply.timestamp + 3),
	];
	const next = await send(messages);
	assert.deepEqual(transport.prompts[1].prompt, [
		{ type: "text", text: "Session Mail" },
		{ type: "text", text: "Squire finished" },
		{ type: "text", text: "follow up" },
	]);
	await send([...messages, { ...next, timestamp: reply.timestamp + 4 }, user("again", reply.timestamp + 5)]);
	assert.deepEqual(transport.prompts.map(promptText), ["hello", "Session Mail\nSquire finished\nfollow up", "again"]);
});

test("role instructions and configured Agy mode apply to new and resumed sessions", async () => {
	const fresh = setup({ getSystemPromptAppend: () => "ROLE", agyMode: "plan" });
	const resumed = setup({
		agyMode: "accept-edits",
		getSystemPromptAppend: () => "ROLE",
		getSessionView: () => ({ branchMark: { acpSessionId: "old-acp", timestamp: 10 }, latestTimestamp: () => 10, retired: new Set() }),
	});
	try {
		await fresh.send([user("hello", 1)]);
		assert.deepEqual(fresh.transport.createdSessions.map((s) => s.systemPromptAppend), ["ROLE"]);
		const earlier: AssistantMessage = { role: "assistant", content: [{ type: "text", text: "old" }], api: "agy-native", provider: "agy-native", model: "gemini-4-neon", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: 10 };
		await resumed.send([user("hello", 1), earlier, user("still there?", 11)]);
		assert.deepEqual(resumed.transport.resumedSessions.map((s) => s.systemPromptAppend), ["ROLE"]);
		assert.equal(fresh.transport.sessionConfig("acp-1")?.mode?.currentValue, "plan");
		assert.equal(resumed.transport.sessionConfig("old-acp")?.mode?.currentValue, "accept-edits");
	} finally {
		await fresh.handle.dispose();
		await resumed.handle.dispose();
	}
});

test("a failed mode change cannot leave a resumed session running in the wrong mode", async (t) => {
	const { transport, send, handle } = setup({
		agyMode: "plan",
		getSessionView: () => ({ branchMark: { acpSessionId: "old-acp", timestamp: 10 }, latestTimestamp: () => 10, retired: new Set() }),
	});
	t.after(() => handle.dispose());
	transport.setMode = async () => { throw new Error("mode unavailable"); };
	for (const text of ["plan", "retry"]) {
		const reply = await send([user(text, 11)]);
		assert.equal(reply.errorMessage, "mode unavailable");
	}
	assert.equal(transport.prompts.length, 0);
});

test("Agy gets the appended system prompt and Squire's delegate section, not the rest of Pi's prompt", () => {
	const role = agyRoleInstructions({
		appendSystemPrompt: "Find the evidence the parent needs.",
		sections: { squire_delegate_task: "You are a delegate.", posthorse: "Pi rolls context over automatically." },
	});
	assert.equal(role, "You are a delegate.\n\nFind the evidence the parent needs.");
	assert.equal(agyRoleInstructions({ appendSystemPrompt: "", sections: { posthorse: "x" } }), undefined);
});

test("an Agy session from an earlier Pi process is resumed, not replayed", async () => {
	const { transport, send, handle } = setup({
		getSessionView: () => ({ branchMark: { acpSessionId: "old-acp", timestamp: 10 }, latestTimestamp: () => 10, retired: new Set() }),
	});
	try {
		const earlier: AssistantMessage = { role: "assistant", content: [{ type: "text", text: "old" }], api: "agy-native", provider: "agy-native", model: "gemini-4-neon", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: 10 };
		await send([user("hello", 1), earlier, user("still there?", 11)]);
		assert.deepEqual(transport.resumedSessions.map((s) => s.sessionId), ["old-acp"]);
		assert.equal(transport.createdSessions.length, 0);
		assert.equal(promptText(transport.prompts[0]), "still there?");
	} finally {
		await handle.dispose();
	}
});

test("Esc cancels the Agy turn and denies the parked tool call", async () => {
	const { transport, send, handle } = setup();
	const decision = deferred<unknown>();
	transport.promptImpl = async (req) => {
		decision.resolve(await transport.hook({ id: "tc-1", name: "run_command", args: { CommandLine: "sleep 60" } }, req.sessionId));
		return { stopReason: "cancelled", usage: undefined };
	};
	try {
		const controller = new AbortController();
		const first = user("wait", 1);
		const parked = await send([first], { signal: controller.signal });
		assert.equal(parked.stopReason, "toolUse");
		controller.abort();
		const resumed = await send([first, parked, toolResult(parked, "aborted", true, 3)], { signal: controller.signal });
		assert.equal(resumed.stopReason, "aborted");
		assert.equal((await decision.promise as { decision: string }).decision, "deny");
		assert.deepEqual(transport.cancelledSessions, ["acp-1"]);
	} finally {
		await handle.dispose();
	}
});

for (const forwardSlashCommands of [false, true]) {
	test(`steering preserves mail and respects forwardSlashCommands=${forwardSlashCommands}`, async () => {
		const { transport, send, handle } = setup({ forwardSlashCommands });
		const steered = deferred<void>();
		transport.promptImpl = async (req) => {
			if (req.steer) {
				transport.text(req.sessionId, "Switched.");
				steered.resolve();
				return { stopReason: "end_turn", usage: USAGE };
			}
			await transport.hook({ id: "tc-1", name: "run_command", args: { CommandLine: "ls" } }, req.sessionId);
			await steered.promise;
			return { stopReason: "end_turn", usage: USAGE };
		};
		try {
			const first = user("list files", 1);
			const parked = await send([first]);
			const done = await send([first, parked, toolResult(parked, "denied", true, 3), user("/plan", 4), user("Session Mail", 5)]);
			assert.equal(textOf(done), "Switched.");
			assert.equal(transport.prompts.at(-1)?.steer, true);
			assert.equal(promptText(transport.prompts.at(-1)!), (forwardSlashCommands ? "" : "\u200b") + "/plan\nSession Mail");
		} finally {
			await handle.dispose();
		}
	});
}

test("mid-stream quota retry notices cancel the turn and fail without leaking warning text", async () => {
	const { transport, send, handle } = setup();
	const cancelled = deferred<void>();
	transport.promptImpl = async (req) => {
		transport.text(req.sessionId, "⚠ API error (attempt 1): RESOURCE_EXHAUSTED (code 429): Quota reached\n");
		req.signal?.addEventListener("abort", () => cancelled.resolve(), { once: true });
		if (req.signal?.aborted) cancelled.resolve();
		await cancelled.promise;
		return { stopReason: "cancelled", usage: undefined };
	};
	try {
		const reply = await send([user("hello", 1)]);
		assert.equal(reply.stopReason, "error");
		assert.match(reply.errorMessage ?? "", /Antigravity quota exceeded:.*RESOURCE_EXHAUSTED/);
		assert.equal(textOf(reply), "");
		assert.deepEqual(transport.cancelledSessions, ["acp-1"]);
	} finally {
		await handle.dispose();
	}
});

test("final quota warning line fails the turn even without a code 429 suffix", async () => {
	const { transport, send, handle } = setup();
	transport.promptImpl = async (req) => {
		transport.text(req.sessionId, "⚠ Individual quota reached. Resets in 2h.");
		return { stopReason: "end_turn", usage: USAGE };
	};
	try {
		const reply = await send([user("hello", 1)]);
		assert.equal(reply.stopReason, "error");
		assert.match(reply.errorMessage ?? "", /Individual quota reached/);
		assert.equal(textOf(reply), "");
	} finally {
		await handle.dispose();
	}
});

test("effort-suffixed model rosters select the matching variant and skip thought_level", async () => {
	const setCalls: Array<{ configId: string; value: string }> = [];
	const { transport, handle } = setup();
	const suffixedConfig = (): AcpSessionConfig => ({
		model: {
			configId: "model",
			currentValue: "gemini-4-hydrogen-medium",
			choices: [
				{ value: "gemini-4-hydrogen-low", name: "Hydrogen Low", description: undefined },
				{ value: "gemini-4-hydrogen-medium", name: "Hydrogen Medium", description: undefined },
				{ value: "gemini-4-hydrogen-high", name: "Hydrogen High", description: undefined },
			],
		},
		thoughtLevel: {
			configId: "thought_level",
			currentValue: "medium",
			choices: [
				{ value: "low", name: "Low", description: undefined },
				{ value: "medium", name: "Medium", description: undefined },
				{ value: "high", name: "High", description: undefined },
			],
		},
		availableModelVariants: [],
	});
	transport.createSession = async (options) => {
		transport.createdSessions.push(options);
		const cfg = suffixedConfig();
		return { sessionId: "acp-1", config: cfg };
	};
	transport.sessionConfig = () => suffixedConfig();
	transport.setConfigOption = async (_sessionId, configId, value) => {
		setCalls.push({ configId, value });
		const cfg = suffixedConfig();
		if (configId === "model" && cfg.model) cfg.model.currentValue = value;
		return cfg;
	};
	try {
		transport.promptImpl = async (req) => {
			transport.text(req.sessionId, "Chosen.");
			return { stopReason: "end_turn", usage: USAGE };
		};
		const hydrogen = handle.provider.getModels().find((m) => m.id === "gemini-4-hydrogen")!;
		const reply = await handle.provider
			.streamSimple(hydrogen, makeContext([user("hi", 1)]), { ...live(handle), reasoning: "high" } as StreamOptions)
			.result();
		assert.equal(reply.stopReason, "stop", reply.errorMessage);
		assert.deepEqual(setCalls, [{ configId: "model", value: "gemini-4-hydrogen-high" }]);
	} finally {
		await handle.dispose();
	}
});

test("ACP forks at the kept reply or retired tip, never at the tip after a rewind", async (t) => {
	let view: SessionView | undefined;
	const { transport, send, handle, notices } = setup({ getSessionView: () => view });
	t.after(() => handle.dispose());
	const forks: Array<{ sessionId: string; messageId?: string }> = [];
	const acp: AcpTransport = transport;
	acp.forkSession = async (options) => {
		forks.push(options);
		return { sessionId: `fork-${forks.length}`, config: makeMockConfig() };
	};
	transport.promptImpl = async ({ sessionId }) => {
		transport.emit(sessionId, { type: "agent_message_chunk", text: "ok", messageId: "chunk" });
		return { stopReason: "end_turn", usage: USAGE, messageId: "step-1" };
	};
	const first = user("hello", 1);
	const reply = await send([first]);
	assert.equal(reply.responseId, "agy:acp-1@step-1");
	const mark = { acpSessionId: "acp-1", timestamp: reply.timestamp };
	const anchored = { ...mark, messageId: "step-1" };
	view = { branchMark: anchored, latestTimestamp: () => reply.timestamp + 100, retired: new Set() };
	await send([first, reply, user("branched question", reply.timestamp + 1)]);
	assert.equal(forks[0].sessionId, "acp-1");
	assert.equal(forks[0].messageId, "step-1");
	assert.equal(transport.prompts[1].sessionId, "fork-1");
	assert.equal(promptText(transport.prompts[1]), "branched question");

	const legacy = { ...reply, responseId: "agy:acp-1" };
	view = { branchMark: mark, latestTimestamp: () => reply.timestamp, retired: new Set(["acp-1"]) };
	await send([first, legacy, user("tip", reply.timestamp + 2)]);
	assert.equal(forks[1].sessionId, "acp-1");
	assert.equal(forks[1].messageId, undefined);
	assert.equal(transport.prompts[2].sessionId, "fork-2");

	view = { ...view, latestTimestamp: () => reply.timestamp + 100 };
	const refused = await send([first, legacy, user("rewind", reply.timestamp + 3)]);
	assert.match(refused.errorMessage ?? "", /could not fork.*\/new/i);
	assert.equal(forks.length, 2);
	assert.equal(transport.prompts.length, 3);
	assert.equal(transport.createdSessions.length, 1);
	assert.equal(transport.resumedSessions.length, 0);
	assert.equal(notices.length, 0);
});

test("provider answers forms only during a live ACP prompt, including when the worker stays connected", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-agy-provider-"));
	const binaryPath = join(dir, "fake-agy.mjs");
	writeFileSync(binaryPath, `#!/usr/bin/env node
import { createInterface } from "node:readline";
const send = (message) => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
let promptId;
let list;
for await (const line of createInterface({ input: process.stdin })) {
	const { id, method, params, result } = JSON.parse(line);
	if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { list: {} } } } });
	else if (method === "session/new") send({ id, result: { sessionId: "fake", configOptions: [] } });
	else if (method === "session/list") {
		list = { id, cwd: params.cwd };
		send({ id: 100, method: "elicitation/create", params: { sessionId: "fake", message: "Post-turn form" } });
	} else if (id === 100) {
		send({ id: list.id, result: { sessions: [{ sessionId: "fake", cwd: list.cwd, title: result.action }] } });
	}
	else if (method === "session/prompt") {
		promptId = id;
		send({ id: 99, method: "elicitation/create", params: { sessionId: "fake", message: "Continue?" } });
	} else if (id === 99) {
		const text = JSON.stringify({ worker: process.argv.includes("--process-per-session"), action: result.action });
		send({ method: "session/update", params: { sessionId: "fake", update: {
			sessionUpdate: "agent_message_chunk", content: { type: "text", text }
		} } });
		send({ id: promptId, result: { stopReason: "end_turn" } });
	} else send({ id, result: {} });
}
`, { mode: 0o755 });
	const forms: Array<string | undefined> = [];
	const handle = createAgyNativeProvider({
		cacheDir: dir, geminiDir: dir, binaryPath, processPerSession: false,
		permissions: "agy", uninstallGate: () => {},
		onElicitationRequest: (request) => {
			forms.push(request.message);
			return { action: "accept" };
		},
	});
	t.after(async () => {
		await handle.dispose();
		rmSync(dir, { recursive: true, force: true });
	});
	handle.syncSession({ piSessionId: "pi-1", cwd: dir });
	const reply = await handle.provider.streamSimple(BASELINE_MODELS[0], makeContext([user("hi", 1)]), live(handle)).result();
	assert.equal(reply.stopReason, "stop", reply.errorMessage);
	assert.deepEqual(JSON.parse(textOf(reply)), { worker: false, action: "accept" });
	const sessions = await handle.listSessions({ cwd: dir });
	assert.equal(sessions[0]?.title, "cancel");
	assert.deepEqual(forms, ["Continue?"]);
});

test("provider MCP timers emit progress and detach a slow projected tool", async (t) => {
	const { transport, send, handle } = setup({
		mcpToolPatterns: ["delegate"],
		getAvailableTools: () => [{ name: "delegate", description: "Delegate", parameters: { type: "object", properties: {} } }],
		mcpProgressIntervalMs: 20,
		mcpPreDetachMs: 200,
	});
	t.after(() => handle.dispose());
	const started = deferred<void>();
	const finished = deferred<void>();
	transport.promptImpl = async () => {
		started.resolve();
		await finished.promise;
		return { stopReason: "end_turn", usage: USAGE };
	};
	const parked = send([user("delegate", 1)]);
	await started.promise;
	const mcp = transport.createdSessions[0].mcpServers?.[0];
	assert.ok(mcp);
	const headers = { "content-type": "application/json", [mcp.headers[0].name]: mcp.headers[0].value };
	const signal = AbortSignal.timeout(3_000);
	const events = await fetch(mcp.url, { headers, signal });
	const reader = events.body!.getReader();
	try {
		const call = fetch(mcp.url, {
			method: "POST", headers, signal,
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
				params: { name: "delegate", arguments: {}, _meta: { progressToken: "pending" } } }),
		});
		assert.equal((await parked).stopReason, "toolUse");
		const [progress, response] = await Promise.all([reader.read(), call]);
		assert.match(new TextDecoder().decode(progress.value), /notifications\/progress/);
		assert.match(await response.text(), /synchronous MCP window \(200ms\)/);
	} finally {
		finished.resolve();
		await reader.cancel();
	}
});

test("configured Pi tools are projected over MCP, auto-approved in PreToolUse, and executed through Pi", async () => {
	const delegateTool: Tool = {
		name: "delegate",
		description: "Delegate a task to a Squire worker",
		parameters: { type: "object", properties: { task: { type: "string" } }, required: ["task"] } as never,
	};
	const readTool: Tool = {
		name: "read",
		description: "Pi read",
		parameters: { type: "object", properties: { path: { type: "string" } } } as never,
	};
	const { transport, send, handle } = setup({
		mcpToolPatterns: ["delegate", "read"],
		getAvailableTools: () => [delegateTool, readTool],
	});
	let hookDecision: { decision: string; reason?: string } | undefined;
	let mcpResponse: unknown;
	transport.promptImpl = async (req) => {
		const mcp = transport.createdSessions[0]?.mcpServers?.[0];
		assert.ok(mcp, "expected HTTP MCP server on live session");
		const headers = { "content-type": "application/json", [mcp.headers[0].name]: mcp.headers[0].value };
		// Verify only `delegate` (not reserved `read`) is advertised.
		const listRes = await fetch(mcp.url, {
			method: "POST",
			headers,
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
		});
		const listJson = (await listRes.json()) as { result: { tools: Array<{ name: string }> } };
		assert.deepEqual(listJson.result.tools.map((t) => t.name), ["delegate"]);

		// Agy's PreToolUse hook fires first and should auto-approve our own MCP tool without double-gating.
		hookDecision = await transport.hook({ id: "tc-mcp-1", name: "mcp_host_delegate", args: { task: "fix bug" } }, req.sessionId);

		// Then Agy invokes the MCP server, which parks until Pi executes the real `delegate` tool.
		const callRes = await fetch(mcp.url, {
			method: "POST",
			headers,
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 2,
				method: "tools/call",
				params: { name: "delegate", arguments: { task: "fix bug" } },
			}),
		});
		mcpResponse = await callRes.json();
		transport.text(req.sessionId, "Delegated.");
		return { stopReason: "end_turn", usage: USAGE };
	};
	try {
		const first = user("delegate fixing the bug", 1);
		const parked = await send([first]);
		assert.equal(parked.stopReason, "toolUse");
		const call = parked.content.find((part) => part.type === "toolCall");
		assert.ok(call && call.type === "toolCall");
		assert.equal(call.name, "delegate");
		assert.deepEqual(call.arguments, { task: "fix bug" });
		assert.deepEqual(hookDecision, { decision: "auto_approve" });

		const done = await send([first, parked, toolResult(parked, "worker-123 launched", false, 3)]);
		assert.equal(done.stopReason, "stop");
		assert.equal(textOf(done), "Delegated.");
		assert.deepEqual(mcpResponse, {
			jsonrpc: "2.0",
			id: 2,
			result: { content: [{ type: "text", text: "worker-123 launched" }] },
		});
	} finally {
		await handle.dispose();
	}
});

test("mid-turn retry after a post-tool stall continues the warm ACP session instead of failing with no prompt content", async () => {
	const { transport, send, handle } = setup({ watchdogIdleMs: 100 });
	let promptCalls = 0;
	transport.promptImpl = async (req) => {
		promptCalls += 1;
		if (promptCalls === 1) {
			const decision = await transport.hook(
				{ id: "tc-edit-1", name: "edit_file", args: { Path: "/tmp/watch.rs", Target: "a", Replacement: "b" } },
				req.sessionId,
			);
			assert.equal(decision.decision, "auto_approve");
			// Stall after tool execution until the watchdog aborts the in-flight prompt.
			await new Promise<void>((resolve) => {
				req.signal?.addEventListener("abort", () => resolve(), { once: true });
			});
			return { stopReason: "cancelled", usage: USAGE };
		}
		transport.text(req.sessionId, "Finished watch.rs conversion.");
		return { stopReason: "end_turn", usage: USAGE };
	};
	try {
		const first = user("convert watch.rs", 1);
		const parked = await send([first]);
		assert.equal(parked.stopReason, "toolUse");

		// Step 2: Pi returns the tool result and resumes the parked turn, which then stalls on the watchdog.
		const result = toolResult(parked, "Edited /tmp/watch.rs", false, 3);
		const stalled = await send([first, parked, result]);
		assert.equal(stalled.stopReason, "error");
		assert.match(stalled.errorMessage ?? "", /Antigravity stalled/);

		// Step 3: Pi auto-retries by omitting the failed assistant message and re-invoking with the same tail.
		const recovered = await send([first, parked, result]);
		assert.equal(recovered.stopReason, "stop", recovered.errorMessage);
		assert.equal(textOf(recovered), "Finished watch.rs conversion.");
		assert.equal(transport.createdSessions.length, 1);
		assert.equal(transport.prompts.length, 2);
		assert.equal(transport.prompts[1]!.sessionId, transport.prompts[0]!.sessionId);
		assert.deepEqual(transport.prompts[1]!.prompt, [{ type: "text", text: "Continue from where you left off." }]);

		// A turn with no new user message after a completed reply still fails with no prompt content.
		const empty = await send([first, parked, result, recovered]);
		assert.equal(empty.stopReason, "error");
		assert.equal(empty.errorMessage, "No prompt content found to send to Antigravity.");
	} finally {
		await handle.dispose();
	}
});

test("runApprovedTool detaches immediately when state_update marks run_command as background", async () => {
	const { transport, send, handle } = setup();
	const finishPrompt = deferred<void>();
	transport.promptImpl = async (req) => {
		const decision = await transport.hook(
			{ id: "tc-bg-1", name: "run_command", args: { CommandLine: "sleep 60", WaitMsBeforeAsync: 500 } },
			req.sessionId,
		);
		assert.equal(decision.decision, "auto_approve");
		transport.emit(req.sessionId, {
			type: "tool_call",
			toolCallId: "tc-bg-1",
			name: "run_command",
			title: "sleep 60",
			kind: "execute",
			status: "in_progress",
			rawInput: { CommandLine: "sleep 60" },
			rawOutput: undefined,
			content: undefined,
		});
		transport.emitRaw(req.sessionId, {
			sessionUpdate: "state_update",
			state: "running",
			background: [{ type: "tool_call", toolCallId: "tc-bg-1" }],
		});
		await finishPrompt.promise;
		transport.text(req.sessionId, "Running in background now.");
		return { stopReason: "end_turn", usage: USAGE };
	};
	try {
		const first = user("run long task", 1);
		const parked = await send([first]);
		assert.equal(parked.stopReason, "toolUse");

		const approved = await Promise.race([
			handle.runApprovedTool("tc-bg-1", undefined),
			new Promise<never>((_, reject) => setTimeout(() => reject(new Error("runApprovedTool hung on backgrounded command")), 1000)),
		]);
		assert.equal(approved.isError, false);
		assert.match(approved.text, /background/i);

		finishPrompt.resolve();
		const done = await send([first, parked, toolResult(parked, approved.text, false, 3)]);
		assert.equal(done.stopReason, "stop");
		assert.equal(textOf(done), "Running in background now.");
	} finally {
		finishPrompt.resolve();
		await handle.dispose();
	}
});

test("runApprovedTool detaches immediately when Agy moves on to emit text while run_command stays non-terminal", async () => {
	const { transport, send, handle } = setup();
	const finishPrompt = deferred<void>();
	transport.promptImpl = async (req) => {
		const decision = await transport.hook(
			{ id: "tc-bg-2", name: "run_command", args: { CommandLine: "npm run dev", IsDaemon: true } },
			req.sessionId,
		);
		assert.equal(decision.decision, "auto_approve");
		transport.emit(req.sessionId, {
			type: "tool_call",
			toolCallId: "tc-bg-2",
			name: "run_command",
			title: "npm run dev",
			kind: "execute",
			status: "in_progress",
			rawInput: { CommandLine: "npm run dev", IsDaemon: true },
			rawOutput: undefined,
			content: undefined,
		});
		// Agy moves on to answer the user without ever sending a terminal tool_call_update for tc-bg-2.
		transport.text(req.sessionId, "Dev server started.");
		await finishPrompt.promise;
		return { stopReason: "end_turn", usage: USAGE };
	};
	try {
		const first = user("start dev server", 1);
		const parked = await send([first]);
		assert.equal(parked.stopReason, "toolUse");

		const approved = await Promise.race([
			handle.runApprovedTool("tc-bg-2", undefined),
			new Promise<never>((_, reject) => setTimeout(() => reject(new Error("runApprovedTool hung after Agy moved on")), 1000)),
		]);
		assert.equal(approved.isError, false);
		assert.match(approved.text, /background/i);

		finishPrompt.resolve();
		const done = await send([first, parked, toolResult(parked, approved.text, false, 3)]);
		assert.equal(done.stopReason, "stop");
		assert.equal(textOf(done), "Dev server started.");
	} finally {
		finishPrompt.resolve();
		await handle.dispose();
	}
});

test("runApprovedTool detaches non-daemon WaitMsBeforeAsync run_command when Agy moves on to text without state_update", async () => {
	const { transport, send, handle } = setup({ steerYieldQuietMs: 25 });
	const steered = deferred<void>();
	const textEmitted = deferred<void>();
	transport.promptImpl = async (req) => {
		if (req.steer) {
			transport.text(req.sessionId, "MANGO");
			steered.resolve();
			return { stopReason: "end_turn", usage: USAGE };
		}
		const decision = await transport.hook(
			{ id: "tc-bg-waitms", name: "run_command", args: { CommandLine: "sleep 30", WaitMsBeforeAsync: 500 } },
			req.sessionId,
		);
		assert.equal(decision.decision, "auto_approve");
		transport.emit(req.sessionId, {
			type: "tool_call",
			toolCallId: "tc-bg-waitms",
			name: "run_command",
			title: "sleep 30",
			kind: "execute",
			status: "in_progress",
			rawInput: { CommandLine: "sleep 30", WaitMsBeforeAsync: 500 },
			rawOutput: undefined,
			content: undefined,
		});
		// Real agy 1.6.4 auto-backgrounds past WaitMsBeforeAsync and emits text without IsDaemon or state_update.
		transport.text(req.sessionId, "Started 30s background command.");
		textEmitted.resolve();
		await steered.promise;
		return { stopReason: "end_turn", usage: USAGE };
	};
	try {
		const first = user("run 30s job", 1);
		const parked = await send([first]);
		assert.equal(parked.stopReason, "toolUse");

		const approved = await Promise.race([
			handle.runApprovedTool("tc-bg-waitms", undefined),
			new Promise<never>((_, reject) => setTimeout(() => reject(new Error("runApprovedTool hung on WaitMsBeforeAsync background command")), 1000)),
		]);
		assert.equal(approved.isError, false);
		assert.match(approved.text, /background/i);

		const resumePromise = send([first, parked, toolResult(parked, approved.text, false, 3)]);
		await textEmitted.promise;
		handle.notifySteerInputQueued(() => true);

		const yielded = await Promise.race([
			resumePromise,
			new Promise<never>((_, reject) => setTimeout(() => reject(new Error("steer_yield did not fire after detached WaitMsBeforeAsync command")), 1500)),
		]);
		assert.equal(yielded.stopReason, "stop");
		assert.equal(textOf(yielded), "Started 30s background command.");

		const steeredReply = await send([first, parked, toolResult(parked, approved.text, false, 3), yielded, user("hello", 4)]);
		assert.equal(steeredReply.stopReason, "stop");
		assert.equal(textOf(steeredReply), "MANGO");
		assert.equal(transport.prompts.at(-1)?.steer, true);
	} finally {
		steered.resolve();
		await handle.dispose();
	}
});

test("quiet-window steer_yield yields an active turn and delivers concurrent ACP steer without cancelling", async () => {
	const { transport, send, handle } = setup({ steerYieldQuietMs: 25 });
	const started = deferred<void>();
	const steered = deferred<void>();
	transport.promptImpl = async (req) => {
		if (req.steer) {
			transport.text(req.sessionId, "Checking lint now.");
			steered.resolve();
			return { stopReason: "end_turn", usage: USAGE };
		}
		transport.text(req.sessionId, "Starting long job.");
		transport.emitRaw(req.sessionId, {
			sessionUpdate: "state_update",
			state: "running",
			background: [{ type: "tool_call", toolCallId: "bg-job-1" }],
		});
		started.resolve();
		await steered.promise;
		return { stopReason: "end_turn", usage: USAGE };
	};
	try {
		const first = user("run long job", 1);
		const firstTurnPromise = send([first]);
		await started.promise;

		// User queues a steering message while Agy is waiting on background work.
		handle.notifySteerInputQueued(() => true);

		const yielded = await Promise.race([
			firstTurnPromise,
			new Promise<never>((_, reject) => setTimeout(() => reject(new Error("steer_yield did not yield the active turn")), 1500)),
		]);
		assert.equal(yielded.stopReason, "stop");
		assert.equal(textOf(yielded), "Starting long job.");
		assert.deepEqual(transport.cancelledSessions, []);

		// Pi immediately flushes the queued steering message into the next streamSimple call.
		const followUp = await send([first, yielded, user("Also check lint", 2)]);
		assert.equal(followUp.stopReason, "stop");
		assert.equal(textOf(followUp), "Checking lint now.");
		assert.equal(transport.prompts.length, 2);
		assert.equal(transport.prompts[1]!.steer, true);
		assert.equal(promptText(transport.prompts[1]!), "Also check lint");
		assert.deepEqual(transport.cancelledSessions, []);
	} finally {
		steered.resolve();
		await handle.dispose();
	}
});

test("steer_yield does not yield if pending steer messages clear before the quiet window expires", async () => {
	const { transport, send, handle } = setup({ steerYieldQuietMs: 30 });
	const started = deferred<void>();
	const release = deferred<void>();
	transport.promptImpl = async (req) => {
		transport.text(req.sessionId, "Working.");
		started.resolve();
		await release.promise;
		transport.text(req.sessionId, " Done.");
		return { stopReason: "end_turn", usage: USAGE };
	};
	try {
		let pending = true;
		const turnPromise = send([user("work", 1)]);
		await started.promise;
		handle.notifySteerInputQueued(() => pending);
		pending = false;
		await new Promise((r) => setTimeout(r, 70));
		release.resolve();
		const done = await turnPromise;
		assert.equal(done.stopReason, "stop");
		assert.equal(textOf(done), "Working. Done.");
	} finally {
		release.resolve();
		await handle.dispose();
	}
});

test("autonomous background wakeup parks PreToolUse hook, wakes a Pi turn, approves the tool, and settles without sending a new prompt", async () => {
	const wakeSessions: string[] = [];
	const { transport, send, handle } = setup({
		autonomousWakeAttachTimeoutMs: 2_000,
		autonomousWakeQuietMs: 40,
		onAutonomousWakeNeeded: (sessionId: string) => {
			wakeSessions.push(sessionId);
		},
	});
	try {
		// Step 1: Normal turn binds session acp-1 and finishes cleanly.
		transport.promptImpl = async (req) => {
			transport.text(req.sessionId, "Background job started.");
			return { stopReason: "end_turn", usage: USAGE };
		};
		const first = user("start job", 1);
		const reply1 = await send([first]);
		assert.equal(reply1.stopReason, "stop");
		assert.equal(transport.prompts.length, 1);

		// Step 2: While Pi is idle, Agy wakes autonomously and calls manage_task via pi-gate.
		const hookDecisionPromise = transport.hook(
			{ id: "tc-wake-1", name: "manage_task", args: { Action: "status", TaskId: "task-1" } },
			"acp-1",
		);
		await new Promise((r) => setTimeout(r, 20));
		assert.deepEqual(wakeSessions, ["acp-1"]);

		// Step 3: Pi triggers a wake turn. It should attach to the autonomous burst without calling session/prompt.
		const wakeMsg = user("Antigravity background task update", 2);
		const parked = await send([first, reply1, wakeMsg]);
		assert.equal(parked.stopReason, "toolUse");
		assert.equal(transport.prompts.length, 1);

		// Step 4: Pi approves the tool call, Agy emits final autonomous text, and the wake turn settles.
		const approvedPromise = handle.runApprovedTool("tc-wake-1", undefined);
		const decision = await hookDecisionPromise;
		assert.equal(decision.decision, "auto_approve");
		transport.emit("acp-1", {
			type: "tool_call_update",
			toolCallId: "tc-wake-1",
			name: "manage_task",
			title: "manage_task",
			status: "completed",
			rawInput: { Action: "status", TaskId: "task-1" },
			rawOutput: "exited 0",
			content: undefined,
		});
		const approved = await approvedPromise;
		assert.equal(approved.isError, false);

		const resumePromise = send([first, reply1, wakeMsg, parked, toolResult(parked, approved.text, false, 3)]);
		transport.text("acp-1", "Background job succeeded.");
		const done = await resumePromise;
		assert.equal(done.stopReason, "stop");
		assert.equal(textOf(done), "Background job succeeded.");
		assert.equal(transport.prompts.length, 1);
	} finally {
		await handle.dispose();
	}
});

test("autonomous wakeup denies parked PreToolUse hook and falls back to onAutonomousUpdate if Pi does not attach in time", async () => {
	const autonomousTexts: string[] = [];
	const { transport, send, handle } = setup({
		autonomousWakeAttachTimeoutMs: 40,
		onAutonomousWakeNeeded: () => {
			// Intentionally do not start a Pi wake turn.
		},
		onAutonomousUpdate: (_sid, update) => {
			if (update?.type === "agent_message_chunk") autonomousTexts.push(update.text);
		},
	});
	try {
		transport.promptImpl = async (req) => {
			transport.text(req.sessionId, "Bound.");
			return { stopReason: "end_turn", usage: USAGE };
		};
		await send([user("bind", 1)]);

		transport.text("acp-1", "Finished quietly.");
		const decision = await transport.hook(
			{ id: "tc-wake-timeout", name: "run_command", args: { CommandLine: "echo hi" } },
			"acp-1",
		);
		assert.equal(decision.decision, "deny");
		assert.match(decision.reason ?? "", /No Pi turn/i);
		assert.deepEqual(autonomousTexts, ["Finished quietly."]);
	} finally {
		await handle.dispose();
	}
});
