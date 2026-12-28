import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { createAssistantMessageEventStream, normalizeContext, type Message } from "@earendil-works/pi-ai";
import type { AcpSessionForkOptions, AcpTransport, AcpUpdateListener } from "../src/acp-client.ts";
import { parseSessionConfig, type AcpSessionUpdate } from "../src/acp-wire.ts";
import { createTurnBridge, mergeToolUpdate, type TurnBridgeOptions } from "../src/bridge-turn.ts";
import { BASELINE_MODELS } from "../src/models.ts";
import { agyTurnMark, AgySessionDivergedError, SessionManager, type SessionManagerOptions } from "../src/session-manager.ts";
import { createMessageWriter, newAssistantMessage } from "../src/stream-writer.ts";

const model = BASELINE_MODELS[0];
const noServers = async () => [];
const mark = { acpSessionId: "parent", timestamp: 10 };
const anchored = { ...mark, messageId: "step-3" };
const info = {
	protocolVersion: 1, name: "test", version: "1", authMethods: [], supportsResume: true,
	supportsClose: true, supportsSystemPromptAppend: true, supportsFork: true,
};

function setup(t: TestContext, options: Partial<SessionManagerOptions> = {}, bridgeOptions: TurnBridgeOptions = {}) {
	const forks: AcpSessionForkOptions[] = [];
	const resumed: string[] = [];
	const closed: string[] = [];
	const workers: AcpTransport[] = [];
	const disposed: AcpTransport[] = [];
	const config = parseSessionConfig({});
	let listener: AcpUpdateListener | undefined;
	const emit = (update: AcpSessionUpdate) => listener?.(update, { update });
	const sessions = new SessionManager({ geminiDir: "/tmp/agy", ...options }, async () => {
		const transport: AcpTransport = {
			ensureReady: async () => info,
			agentInfo: () => info,
			createSession: async () => ({ sessionId: "new", config }),
			resumeSession: async ({ sessionId }) => {
				resumed.push(sessionId);
				return { sessionId, config };
			},
			forkSession: async (options) => {
				forks.push(options);
				return { sessionId: "child", config };
			},
			closeSession: async (id) => { closed.push(id); },
			sessionConfig: () => config,
			setConfigOption: async () => config,
			setUpdateListener: (_, next) => { listener = next; },
			prompt: async () => {
				emit({ type: "agent_message_chunk", text: "hello" });
				return { stopReason: "end_turn", usage: undefined };
			},
			cancel() {},
			dispose() { disposed.push(transport); },
		};
		workers.push(transport);
		return transport;
	});
	const bridge = createTurnBridge({ parkBatchMs: 0, ...bridgeOptions }, sessions);
	t.after(async () => {
		bridge.abandonParkedTurn();
		await sessions.dispose();
		await bridge.dispose();
	});
	async function turn(messages: Message[] = []) {
		const { transport, sessionId } = await sessions.acquireSession(noServers, messages, model);
		const message = newAssistantMessage(model);
		const writer = createMessageWriter(createAssistantMessageEventStream(), message);
		const context = normalizeContext({ messages });
		await bridge.startTurn({ model, message, writer, context }, transport, sessionId, [{ type: "text", text: "hi" }]);
		return message;
	}
	return { sessions, bridge, turn, emit, forks, resumed, closed, workers, disposed };
}

test("Agy marks read legacy session IDs and step-keyed replies", () => {
	const reply = { ...newAssistantMessage(model), timestamp: 10, responseId: "agy:parent" };
	assert.deepEqual(agyTurnMark(reply), mark);
	assert.deepEqual(agyTurnMark({ ...reply, responseId: "agy:parent@step-3" }), anchored);
});

test("a retired tip forks with the session options, with or without an anchor", async (t) => {
	let branchMark = mark;
	const { sessions, forks } = setup(t, {
		getSystemPromptAppend: () => "role",
		getSessionView: () => ({ branchMark, retired: new Set(["parent"]), latestTimestamp: () => 10 }),
	});
	sessions.cwd = "/work";
	const signal = new AbortController().signal;
	const mcpServers = [{ type: "http" as const, name: "host", url: "http://localhost", headers: [] }];
	const start = { sessionId: "parent", cwd: "/work", systemPromptAppend: "role", signal, mcpServers };
	for (branchMark of [mark, anchored]) {
		const result = await sessions.acquireSession(async () => mcpServers, [], model, { signal });
		assert.equal(result.sessionId, "child");
		assert.deepEqual(result.continuedFrom, branchMark);
	}
	assert.deepEqual(forks, [start, { ...start, messageId: "step-3" }]);
});

test("a rewind forks at the kept message and never falls back to a tip fork", async (t) => {
	let branchMark = mark;
	const { sessions, forks, resumed } = setup(t, {
		getSessionView: () => ({ branchMark, retired: new Set(), latestTimestamp: () => 20 }),
	});
	await assert.rejects(sessions.acquireSession(noServers, [], model), /could not fork.*\/new/i);
	assert.deepEqual(forks, []);
	branchMark = anchored;
	const result = await sessions.acquireSession(noServers, [], model);
	assert.equal(result.sessionId, "child");
	assert.deepEqual(forks.map(({ sessionId, messageId }) => [sessionId, messageId]), [["parent", "step-3"]]);
	assert.deepEqual(resumed, []);
});

test("unsupported or rejected ACP forks ask for /new instead of replaying", async (t) => {
	const { sessions, forks } = setup(t, {
		getSessionView: () => ({ branchMark: anchored, retired: new Set(), latestTimestamp: () => 20 }),
	});
	const transport = await sessions.getTransport();
	transport.agentInfo = () => ({ ...info, supportsFork: false });
	await assert.rejects(sessions.acquireSession(noServers, [], model), /could not fork.*\/new/i);
	assert.deepEqual(forks, []);
	transport.agentInfo = () => info;
	delete transport.forkSession;
	await assert.rejects(sessions.acquireSession(noServers, [], model), AgySessionDivergedError);
	transport.forkSession = async () => { throw new Error("unknown step"); };
	await assert.rejects(sessions.acquireSession(noServers, [], model), /could not fork.*\/new/i);
});

test("a transport without fork capabilities cannot silently create a fresh session", async (t) => {
	const { sessions } = setup(t, {
		getSessionView: () => ({ branchMark: mark, retired: new Set(), latestTimestamp: () => 20 }),
	});
	const transport = await sessions.getTransport();
	transport.agentInfo = () => ({ ...info, supportsFork: undefined });
	delete transport.forkSession;
	await assert.rejects(sessions.acquireSession(noServers, [], model), /could not fork.*\/new/i);
});

test("turns keep the last chunk anchor and prefer per-turn usage over cumulative usage", async (t) => {
	const { sessions, turn, emit } = setup(t);
	const transport = await sessions.getTransport();
	const usage = { inputTokens: 90, outputTokens: 9, totalTokens: 99, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0 };
	for (const type of ["agent_message_chunk", "agent_thought_chunk"] as const) {
		transport.prompt = async () => {
			emit({ type: "agent_message_chunk", text: "hello", messageId: "first" });
			emit({ type, text: "more", messageId: "last" });
			emit({ type: "agent_message_chunk", text: "!" });
			emit({ type: "usage_update", used: 99, size: 500, turnUsage: { ...usage, inputTokens: 12 } });
			return { stopReason: "end_turn", usage, turnUsage: type === "agent_message_chunk" ? { ...usage, inputTokens: 5 } : undefined };
		};
		const reply = await turn();
		assert.equal(reply.responseId, "agy:new@last");
		assert.equal(reply.usage.input, type === "agent_message_chunk" ? 5 : 12);
	}
});

test("idle release waits for busy and temporary work, then restarts and resumes", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	let busy = true;
	const { sessions, turn, workers, disposed, closed, resumed } = setup(t, { isBusy: () => busy });
	const reply = await turn();
	assert.equal(reply.responseId, "agy:new");
	const minutes = (n: number) => t.mock.timers.tick(n * 60_000);
	minutes(30);
	assert.deepEqual(closed, []);
	busy = false;
	await sessions.withTemporarySession(undefined, () => {
		minutes(30);
		assert.deepEqual(closed, []);
	});
	minutes(29);
	assert.equal(closed.length, 1);
	minutes(1);
	await setImmediate();
	assert.equal(closed.length, 2);
	assert.deepEqual(disposed, [workers[0]]);
	await turn([reply]);
	assert.equal(workers.length, 2);
	assert.deepEqual(resumed, ["new"]);
});

test("a new turn cancels the old deadline and disposal cancels the next one", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { sessions, turn, closed, disposed } = setup(t, { idleReleaseMs: 100 });
	const reply = await turn();
	t.mock.timers.tick(90);
	const transport = await sessions.getTransport();
	const prompt = transport.prompt;
	transport.prompt = async (call) => {
		t.mock.timers.tick(100);
		return prompt(call);
	};
	await turn([reply]);
	assert.deepEqual(closed, []);
	await sessions.dispose();
	const next = await sessions.getTransport();
	t.mock.timers.tick(100);
	await setImmediate();
	assert.deepEqual(disposed, [transport]);
	assert.equal(await sessions.getTransport(), next);
});

test("zero minutes keeps the worker warm", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { turn, closed } = setup(t, { idleReleaseMinutes: 0 });
	await turn();
	t.mock.timers.tick(60 * 60_000);
	assert.deepEqual(closed, []);
});

test("partial tool updates retain every omitted field and replace supplied fields", () => {
	const call = {
		type: "tool_call" as const, toolCallId: "call", title: "List", kind: "execute", status: "pending",
		rawInput: { command: "ls" }, content: [{ type: "content", content: { text: "a" } }], rawOutput: { output: "a" },
	};
	const completed = mergeToolUpdate(call, {
		type: "tool_call_update", toolCallId: "call", status: "completed", title: undefined, kind: undefined,
		rawInput: undefined, content: undefined, rawOutput: undefined,
	});
	assert.deepEqual(completed, { ...call, type: "tool_call_update", status: "completed" });
});

test("approved tools retain output across partial in-progress and completion frames", async (t) => {
	let working: string | undefined;
	const { sessions, bridge, turn, emit } = setup(t, {}, { onWorkingStatus: (label) => { working = label; } });
	const url = await bridge.gate.start();
	const transport = await sessions.getTransport();
	transport.prompt = async ({ sessionId }) => {
		const toolCall = { id: "call", name: "run_command", args: { CommandLine: "echo hi" } };
		emit({ type: "tool_call", toolCallId: "call", title: "echo", kind: "execute", status: "pending",
			rawInput: toolCall.args, rawOutput: undefined, content: undefined });
		const response = await fetch(url, { method: "POST", body: JSON.stringify({ toolCall, conversationId: sessionId }) });
		await response.json();
		const update = { type: "tool_call_update" as const, toolCallId: "call", title: undefined, content: undefined };
		emit({ ...update, status: "in_progress", rawOutput: { output: "hi" } });
		emit({ ...update, status: "completed", rawOutput: undefined });
		return { stopReason: "end_turn", usage: undefined };
	};
	assert.equal((await turn()).stopReason, "toolUse");
	assert.match(working ?? "", /Pi permission/i);
	const output = bridge.runApprovedTool("call", undefined);
	assert.equal(working, "Antigravity: echo");
	assert.deepEqual(await output, {
		text: "hi", isError: false,
		details: { command: "echo hi", output: "hi" },
	});
	assert.equal(working, undefined);
});

test("a projected tool stays visible through the Pi tool round without showing its arguments", async (t) => {
	let working: string | undefined;
	const { sessions, bridge, turn, emit } = setup(t, {}, {
		onWorkingStatus: (label) => { working = label; },
		mcpToolPatterns: ["delegate"],
		getAvailableTools: () => [{ name: "delegate", description: "Delegate", parameters: { type: "object", properties: {} } }],
	});
	const [server] = await bridge.ensureMcpServers();
	const transport = await sessions.getTransport();
	transport.prompt = async () => {
		const response = await fetch(server.url, {
			method: "POST",
			headers: { "content-type": "application/json", [server.headers[0].name]: server.headers[0].value },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "delegate", arguments: { task: "private" } } }),
		});
		await response.json();
		emit({ type: "agent_message_chunk", text: "done" });
		return { stopReason: "end_turn", usage: undefined };
	};
	const parked = await turn();
	const call = parked.content.find((part) => part.type === "toolCall");
	assert.ok(call);
	assert.match(working ?? "", /extension tool.*delegate/i);
	assert.doesNotMatch(working ?? "", /private/i);
	const message = newAssistantMessage(model);
	const writer = createMessageWriter(createAssistantMessageEventStream(), message);
	const context = normalizeContext({ messages: [parked, {
		role: "toolResult", toolCallId: call.id, toolName: call.name, isError: false, content: [{ type: "text", text: "ok" }], timestamp: 2,
	}] });
	const resumed = bridge.resumeParkedTurn({ model, message, writer, context });
	assert.equal(working, undefined);
	assert.equal(await resumed, true);
	assert.equal(message.stopReason, "stop");
});

test("an unavailable spinner cannot prevent a native permission decision or turn cleanup", async (t) => {
	const { sessions, bridge, turn, emit } = setup(t, {}, {
		onWorkingStatus: () => { throw new Error("UI unavailable"); },
		onPermissionRequest: () => "deny-once",
	});
	const transport = await sessions.getTransport();
	transport.prompt = async ({ sessionId }) => {
		const decision = await bridge.handleAgyPermission({ sessionId, toolCallId: "call", title: "Run",
			kind: "execute", rawInput: {}, options: [{ name: "Deny", optionId: "deny-once", kind: "reject_once" }] });
		assert.equal(decision, "deny-once");
		emit({ type: "agent_message_chunk", text: "done" });
		return { stopReason: "end_turn", usage: undefined };
	};
	assert.equal((await turn()).stopReason, "stop");
});

test("interactive waits outrank tool updates and late answers cannot overwrite a replacement turn", async (t) => {
	let working: string | undefined;
	const answer = Promise.withResolvers<boolean>();
	const { sessions, bridge, emit } = setup(t, {}, {
		onWorkingStatus: (label) => { working = label; },
		onPermissionRequest: () => answer.promise,
	});
	const { transport, sessionId } = await sessions.acquireSession(noServers, [], model);
	transport.prompt = async ({ signal }) => {
		await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }));
		return { stopReason: "cancelled", usage: undefined };
	};
	const start = (signal?: AbortSignal) => {
		const message = newAssistantMessage(model);
		const writer = createMessageWriter(createAssistantMessageEventStream(), message);
		return bridge.startTurn({ model, message, writer, context: normalizeContext({ messages: [] }), streamOptions: { signal } },
			transport, sessionId, [{ type: "text", text: "hi" }]);
	};
	const controller = new AbortController();
	const cancelled = start(controller.signal);
	const pending = bridge.handleAgyPermission({ sessionId, toolCallId: "interaction_q1", title: "Private question",
		kind: "other", rawInput: {}, options: [] });
	const tool = { type: "tool_call" as const, toolCallId: "call", status: "in_progress", rawOutput: undefined, content: undefined };
	emit({ ...tool, title: "old tool" });
	assert.match(working ?? "", /answer|input|question/i);
	assert.doesNotMatch(working ?? "", /private/i);
	controller.abort();
	assert.equal(working, undefined);
	const replacement = start();
	emit({ ...tool, title: "current tool" });
	answer.resolve(false);
	await Promise.all([cancelled, pending]);
	assert.equal(working, "Antigravity: current tool");
	bridge.abandonParkedTurn();
	await replacement;
	assert.equal(working, undefined);
});

test("idle stall watchdog cancels silent turns, resets on updates, and pauses while busy", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	let busy = false;
	const { sessions, emit } = setup(t, { isBusy: () => busy });
	const bridge = createTurnBridge({ parkBatchMs: 0, watchdogIdleMs: 1_000, isBusy: () => busy }, sessions);
	t.after(async () => {
		bridge.abandonParkedTurn();
		await bridge.dispose();
	});
	const transport = await sessions.getTransport();
	let aborted = false;
	transport.prompt = async ({ signal }) => {
		await new Promise<void>((resolve) => {
			signal?.addEventListener("abort", () => {
				aborted = true;
				resolve();
			}, { once: true });
		});
		return { stopReason: "cancelled", usage: undefined };
	};
	const { sessionId } = await sessions.acquireSession(noServers, [], model);
	const message = newAssistantMessage(model);
	const writer = createMessageWriter(createAssistantMessageEventStream(), message);
	const pending = bridge.startTurn(
		{ model, message, writer, context: normalizeContext({ messages: [] }) },
		transport,
		sessionId,
		[{ type: "text", text: "hang" }],
	);
	// Updates reset the watchdog.
	t.mock.timers.tick(800);
	emit({ type: "agent_thought_chunk", text: "still thinking" });
	t.mock.timers.tick(800);
	assert.equal(aborted, false);
	// Busy state pauses the watchdog.
	busy = true;
	t.mock.timers.tick(5_000);
	assert.equal(aborted, false);
	// Once idle again, full silence fires the watchdog.
	busy = false;
	t.mock.timers.tick(2_000);
	await pending;
	assert.equal(aborted, true);
	assert.equal(message.stopReason, "error");
	assert.match(message.errorMessage ?? "", /stalled/i);
});

test("idle stall watchdog pauses on open foreground tools, runs in 60s slices, and updates working status during silence", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const statuses: Array<string | undefined> = [];
	const { sessions, emit } = setup(t);
	const bridge = createTurnBridge(
		{
			parkBatchMs: 0,
			watchdogIdleMs: 120_000,
			silenceStatusMs: 15_000,
			onWorkingStatus: (label) => statuses.push(label),
			onPermissionRequest: async () => true,
			onElicitationRequest: async () => ({ action: "decline" }),
		},
		sessions,
	);
	t.after(async () => {
		bridge.abandonParkedTurn();
		await bridge.dispose();
	});
	const transport = await sessions.getTransport();
	let aborted = false;
	transport.prompt = async ({ signal }) => {
		await new Promise<void>((resolve) => {
			signal?.addEventListener("abort", () => {
				aborted = true;
				resolve();
			}, { once: true });
		});
		return { stopReason: "cancelled", usage: undefined };
	};
	const { sessionId } = await sessions.acquireSession(noServers, [], model);
	const message = newAssistantMessage(model);
	const writer = createMessageWriter(createAssistantMessageEventStream(), message);
	const pending = bridge.startTurn(
		{ model, message, writer, context: normalizeContext({ messages: [] }) },
		transport,
		sessionId,
		[{ type: "text", text: "edit big file" }],
	);

	// Silence updates the working spinner every 15s without firing the 120s watchdog.
	t.mock.timers.tick(15_000);
	assert.equal(statuses.at(-1), "Antigravity: waiting for response (15s)…");
	t.mock.timers.tick(15_000);
	assert.equal(statuses.at(-1), "Antigravity: waiting for response (30s)…");
	assert.equal(aborted, false);

	// An open foreground tool clears the silence label, shows its title, and pauses the watchdog past 120s.
	emit({ type: "tool_call", toolCallId: "tc-1", name: "run_command", title: "cargo check", status: "in_progress", rawOutput: undefined, content: undefined });
	assert.equal(statuses.at(-1), "Antigravity: cargo check");
	t.mock.timers.tick(180_000);
	assert.equal(aborted, false);

	const permission = bridge.handleAgyPermission({ sessionId, toolCallId: "tc-1", title: "cargo check",
		kind: "execute", rawInput: {}, options: [] });
	assert.match(statuses.at(-1) ?? "", /permission/i);
	await permission;
	assert.match(statuses.at(-1) ?? "", /cargo check/);
	const form = bridge.handleElicitation(transport, { sessionId, toolCallId: "tc-1", requestId: 1, mode: "form",
		message: "Private question", requestedSchema: {}, url: undefined, elicitationId: undefined });
	assert.match(statuses.at(-1) ?? "", /answer|input|question/i);
	assert.doesNotMatch(statuses.at(-1) ?? "", /Private/);
	await form;
	assert.match(statuses.at(-1) ?? "", /cargo check/);
	emit({ type: "tool_call", toolCallId: "tc-2", title: "cargo fmt", status: "in_progress", rawOutput: undefined, content: undefined });
	emit({ type: "tool_call_update", toolCallId: "tc-2", title: undefined, status: "completed", rawOutput: undefined, content: undefined });
	assert.match(statuses.at(-1) ?? "", /cargo check/);

	// Completing the foreground tool resumes the 120s sliced watchdog.
	emit({ type: "tool_call_update", toolCallId: "tc-1", title: undefined, status: "completed", rawOutput: undefined, content: undefined });
	assert.equal(statuses.at(-1), undefined);
	t.mock.timers.tick(60_000);
	assert.equal(aborted, false);
	t.mock.timers.tick(60_000);
	await pending;
	assert.equal(aborted, true);
	assert.equal(message.stopReason, "error");
	assert.match(message.errorMessage ?? "", /stalled.*120s/i);
});

test("session-only mode changes reset on clearSessionMode while persisted changes update defaultMode", async (t) => {
	const { sessions } = setup(t, { agyMode: "default" });
	const transport = await sessions.getTransport();
	transport.setMode = async (_sid, modeId) => parseSessionConfig({ modes: { currentModeId: modeId, availableModes: [] } });
	await sessions.changeMode("plan");
	assert.equal(sessions.getSessionStatus().mode, "plan");
	assert.equal(sessions.getSessionStatus().configuredMode, "default");

	sessions.clearSessionMode();
	assert.equal(sessions.getSessionStatus().mode, "default");

	await sessions.changeMode("auto", undefined, true);
	sessions.clearSessionMode();
	assert.equal(sessions.getSessionStatus().mode, "auto");
	assert.equal(sessions.getSessionStatus().configuredMode, "auto");
});

test("compactSession always sends bare ACP /compact when advertised and skips otherwise", async (t) => {
	const prompts: Array<{ sessionId: string; text: string }> = [];
	let advertised = false;
	const { sessions, turn, emit, resumed } = setup(t, {
		getSessionView: () => ({ branchMark: mark, retired: new Set(), latestTimestamp: () => 10 }),
	});
	const transport = await sessions.getTransport();
	transport.availableCommands = () => (advertised ? [{ name: "compact", description: "Compact" }] : []);
	transport.prompt = async ({ sessionId, prompt }) => {
		const text = prompt.map((block) => (block.type === "text" ? block.text : "")).join("");
		prompts.push({ sessionId, text });
		emit({ type: "agent_message_chunk", text: "Compacted summary." });
		return { stopReason: "end_turn", usage: undefined };
	};

	// Without advertisement, resumes branchMark to check availableCommands and never sends /compact.
	const resumeOnlyPhases: string[] = [];
	const skipped = await sessions.compactSession({
		customInstructions: "keep decisions",
		onPhase: (phase) => resumeOnlyPhases.push(phase),
	});
	assert.equal(skipped.status, "skipped");
	assert.equal(skipped.reason, "unsupported");
	assert.deepEqual(resumeOnlyPhases, ["resuming"]);
	assert.deepEqual(prompts, []);

	// With advertisement, sends bare /compact so Antigravity compacts and stops instead of compact-and-continue.
	advertised = true;
	const phases: string[] = [];
	const compacted = await sessions.compactSession({
		customInstructions: "keep decisions",
		onPhase: (phase) => phases.push(phase),
	});
	assert.equal(compacted.status, "compacted");
	assert.equal(compacted.sessionId, "parent");
	assert.equal(compacted.summary, "Compacted summary.");
	assert.deepEqual(phases, ["compacting"]);
	assert.deepEqual(resumed, ["parent"]);
	assert.deepEqual(prompts, [{ sessionId: "parent", text: "/compact" }]);

	// Already bound session compacts directly without extra resume.
	prompts.length = 0;
	phases.length = 0;
	await turn();
	const bareCompacted = await sessions.compactSession({ onPhase: (phase) => phases.push(phase) });
	assert.equal(bareCompacted.status, "compacted");
	assert.equal(bareCompacted.summary, "Compacted summary.");
	assert.deepEqual(phases, ["compacting"]);
	assert.deepEqual(prompts.at(-1), { sessionId: "parent", text: "/compact" });
});

test("compactSession treats silent CHECKPOINT end_turn as compacted, ignores summarizer usage_update, and handles cancel/error", async (t) => {
	const contextUpdates: Array<{ used: number; size: number; sessionId: string }> = [];
	const { sessions, turn, emit } = setup(t, {
		getSessionView: () => ({ branchMark: mark, retired: new Set(), latestTimestamp: () => 10 }),
		onContextUsage: (usage) => contextUpdates.push(usage),
	});
	const transport = await sessions.getTransport();
	transport.availableCommands = () => [
		{ name: "compact", description: "Compact" },
		{ name: "usage", description: "Usage" },
	];

	// Bare ACP /compact on an idle-released session resumes first, creates a CHECKPOINT step,
	// emits a usage_update for the summarizer call itself (e.g. 316k for a 312k session),
	// and returns end_turn with zero agent_message_chunk frames.
	const coldPhases: string[] = [];
	transport.prompt = async () => {
		emit({ type: "usage_update", used: 316_394, size: 1_048_576 });
		return { stopReason: "end_turn", usage: undefined };
	};
	const silent = await sessions.compactSession({ onPhase: (phase) => coldPhases.push(phase) });
	assert.deepEqual(coldPhases, ["resuming", "compacting"]);
	assert.equal(silent.status, "compacted");
	assert.equal(silent.sessionId, "parent");
	assert.equal(silent.summary, undefined);
	assert.equal(silent.contextUsage, undefined);
	assert.deepEqual(contextUpdates, [], "bare /compact summarizer usage_update must not clobber context usage");
	await turn();

	// Clean silent end_turn without usage_update still reports compacted (not skipped).
	transport.prompt = async () => ({ stopReason: "end_turn", usage: undefined });
	const bare = await sessions.compactSession();
	assert.equal(bare.status, "compacted");
	assert.equal(bare.summary, undefined);
	assert.equal(bare.contextUsage, undefined);

	// Bare `/agy run /compact` also ignores summarizer usage_update, while `/compact <text>` and other commands forward it.
	contextUpdates.length = 0;
	transport.prompt = async () => {
		emit({ type: "usage_update", used: 316_394, size: 1_048_576 });
		return { stopReason: "end_turn", usage: undefined };
	};
	await sessions.runSlashCommand("/compact");
	assert.deepEqual(contextUpdates, []);

	transport.prompt = async () => {
		emit({ type: "usage_update", used: 25_200, size: 1_048_576 });
		return { stopReason: "end_turn", usage: undefined };
	};
	await sessions.runSlashCommand("/compact continue working");
	assert.deepEqual(contextUpdates, [{ used: 25_200, size: 1_048_576, sessionId: "parent" }]);

	// Abort returns cancelled cleanly.
	const controller = new AbortController();
	transport.prompt = async ({ signal }) => {
		controller.abort();
		assert.equal(signal?.aborted, true);
		return { stopReason: "cancelled", usage: undefined };
	};
	assert.deepEqual(await sessions.compactSession({ signal: controller.signal }), { status: "cancelled" });

	// Refusal and quota warnings surface as structured errors instead of silent skips.
	transport.prompt = async () => ({ stopReason: "refusal", usage: undefined });
	const refused = await sessions.compactSession();
	assert.equal(refused.status, "error");
	assert.match(refused.message, /refused/i);

	transport.prompt = async () => {
		emit({ type: "agent_message_chunk", text: "⚠ RESOURCE_EXHAUSTED (code 429): resets in 2h" });
		return { stopReason: "end_turn", usage: { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 0 } };
	};
	const quotaErr = await sessions.compactSession();
	assert.equal(quotaErr.status, "error");
	assert.match(quotaErr.message, /quota|rate/i);
});

test("queryBoundUsage runs ACP /usage only on an already-bound session without spawning temporary sessions", async (t) => {
	const prompts: string[] = [];
	const { sessions, turn, emit, workers } = setup(t);
	// Before any session is bound, returns undefined and does not even create a worker/session.
	assert.equal(await sessions.queryBoundUsage(), undefined);
	assert.equal(workers.length, 0);
	assert.equal(prompts.length, 0);

	// Once bound, queries /usage in-place on the bound session.
	const transport = await sessions.getTransport();
	transport.availableCommands = () => [{ name: "usage", description: "Quota" }];
	transport.prompt = async ({ prompt }) => {
		const text = prompt.map((block) => (block.type === "text" ? block.text : "")).join("");
		prompts.push(text);
		emit({ type: "agent_message_chunk", text: "### Quota\n- Weekly Limit Remaining: 80%" });
		return { stopReason: "end_turn", usage: undefined };
	};
	await turn();
	prompts.length = 0;
	const usage = await sessions.queryBoundUsage();
	assert.equal(usage?.sessionId, "new");
	assert.match(usage?.text ?? "", /Weekly Limit Remaining: 80%/);
	assert.deepEqual(prompts, ["/usage"]);
});

test("compactSession skips empty, retired, unrecoverable, and rewound branches with specific reasons", async (t) => {
	let view: {
		branchMark: typeof mark | undefined;
		retired: Set<string>;
		unrecoverable?: Set<string>;
		latestTimestamp: () => number;
	} = {
		branchMark: undefined,
		retired: new Set(),
		latestTimestamp: () => 10,
	};
	const prompts: string[] = [];
	const { sessions, resumed } = setup(t, { getSessionView: () => view });
	const transport = await sessions.getTransport();
	transport.availableCommands = () => [{ name: "compact", description: "Compact" }];
	transport.prompt = async ({ prompt }) => {
		prompts.push(prompt.map((block) => (block.type === "text" ? block.text : "")).join(""));
		return { stopReason: "end_turn", usage: undefined };
	};

	const empty = await sessions.compactSession();
	assert.equal(empty.status, "skipped");
	assert.equal(empty.reason, "no_session");

	view = { branchMark: mark, retired: new Set(["parent"]), latestTimestamp: () => 10 };
	const retired = await sessions.compactSession();
	assert.equal(retired.status, "skipped");
	assert.equal(retired.reason, "retired");

	view = { branchMark: mark, retired: new Set(["parent"]), unrecoverable: new Set(["parent"]), latestTimestamp: () => 10 };
	const dead = await sessions.compactSession();
	assert.equal(dead.status, "skipped");
	assert.equal(dead.reason, "unrecoverable");

	view = { branchMark: mark, retired: new Set(), latestTimestamp: () => 20 };
	const rewound = await sessions.compactSession();
	assert.equal(rewound.status, "skipped");
	assert.equal(rewound.reason, "rewound");

	assert.deepEqual(resumed, []);
	assert.deepEqual(prompts, []);
});

test("session_info_update forwards title only for the non-temporary bound session", async (t) => {
	const titles: string[] = [];
	const { sessions } = setup(t);
	const bridge = createTurnBridge({ parkBatchMs: 0, onSessionTitle: (title) => titles.push(title) }, sessions);
	t.after(async () => {
		bridge.abandonParkedTurn();
		await bridge.dispose();
	});
	const transport = await sessions.getTransport();
	let observer: ((sid: string, update: AcpSessionUpdate | undefined, raw: unknown) => void) | undefined;
	transport.observeSessionUpdates = (fn) => {
		observer = fn;
		return () => { observer = undefined; };
	};
	const { sessionId } = await sessions.acquireSession(noServers, [], model);
	const message = newAssistantMessage(model);
	const writer = createMessageWriter(createAssistantMessageEventStream(), message);
	await bridge.startTurn({ model, message, writer, context: normalizeContext({ messages: [] }) }, transport, sessionId, [{ type: "text", text: "hi" }]);

	observer?.(sessionId, { type: "session_info_update", title: "Fix Cache Bug", updatedAt: undefined }, {});
	observer?.("other-session", { type: "session_info_update", title: "Foreign Title", updatedAt: undefined }, {});
	assert.deepEqual(titles, ["Fix Cache Bug"]);
});

test("unexpected transport disconnect clears stale boundSession so the next turn resumes cleanly", async (t) => {
	let connected = true;
	const { sessions, resumed } = setup(t);
	const transport = await sessions.getTransport();
	transport.isConnected = () => connected;

	const first = await sessions.acquireSession(noServers, [], model);
	assert.equal(first.sessionId, "new");
	const reply = { ...newAssistantMessage(model), timestamp: 10, responseId: "agy:new" };

	// Simulate subprocess crash: transport reports disconnected and stale boundSession is cleared immediately.
	connected = false;
	assert.equal(sessions.getSessionStatus().sessionId, undefined);
	const second = await sessions.acquireSession(noServers, [reply], model);
	assert.equal(second.sessionId, "new");
	assert.deepEqual(resumed, ["new"]);
});

test("internal /usage suppresses autonomous updates and serializes with acquireSession", async (t) => {
	const autonomous: string[] = [];
	const { sessions, turn, emit } = setup(t);
	const bridge = createTurnBridge(
		{
			parkBatchMs: 0,
			onAutonomousUpdate: (_sid, update) => {
				if (update?.type === "agent_message_chunk") autonomous.push(update.text);
			},
		},
		sessions,
	);
	t.after(async () => {
		bridge.abandonParkedTurn();
		await bridge.dispose();
	});
	const transport = await sessions.getTransport();
	let observer: ((sid: string, update: AcpSessionUpdate | undefined, raw: unknown) => void) | undefined;
	transport.observeSessionUpdates = (fn) => {
		observer = fn;
		return () => {
			observer = undefined;
		};
	};
	transport.availableCommands = () => [{ name: "usage", description: "Quota" }];

	await turn();
	let releaseUsage!: () => void;
	const usageStarted = new Promise<void>((resolve) => {
		transport.prompt = async () => {
			resolve();
			await new Promise<void>((r) => {
				releaseUsage = r;
			});
			const chunk = { type: "agent_message_chunk" as const, text: "Quota 99%" };
			emit(chunk);
			observer?.("new", chunk, {});
			return { stopReason: "end_turn", usage: undefined };
		};
	});

	const usagePromise = sessions.queryBoundUsage();
	await usageStarted;
	assert.equal(sessions.isInternalPromptActive("new"), true);

	let acquireResolved = false;
	const acquirePromise = sessions.acquireSession(noServers, [], model).then((res) => {
		acquireResolved = true;
		return res;
	});
	await setImmediate();
	assert.equal(acquireResolved, false, "acquireSession must wait for in-flight internal command");

	releaseUsage();
	const usage = await usagePromise;
	assert.equal(usage?.text, "Quota 99%");
	assert.equal(sessions.isInternalPromptActive("new"), false);
	assert.deepEqual(autonomous, [], "internal /usage must not trigger autonomous cards");
	await acquirePromise;
	assert.equal(acquireResolved, true);
});

test("unrecoverable retired session starts a fresh session instead of fork-looping", async (t) => {
	const { sessions, forks, resumed } = setup(t, {
		getSessionView: () => ({
			branchMark: anchored,
			retired: new Set(["parent"]),
			unrecoverable: new Set(["parent"]),
			latestTimestamp: () => 10,
		}),
	});
	const acquired = await sessions.acquireSession(noServers, [], model);
	assert.equal(acquired.sessionId, "new");
	assert.equal(acquired.continuedFrom, undefined);
	assert.deepEqual(forks, []);
	assert.deepEqual(resumed, []);
});

test("reconcileBoundSession drops stale bound session after branch switch and re-resumes once systemPromptAppend arrives", async (t) => {
	let systemPrompt: string | undefined;
	let currentMark: { acpSessionId: string; timestamp: number } | undefined = mark;
	const { sessions, resumed } = setup(t, {
		getSystemPromptAppend: () => systemPrompt,
		getSessionView: () => ({
			branchMark: currentMark,
			retired: new Set(),
			latestTimestamp: () => 10,
		}),
	});
	const first = await sessions.acquireSession(noServers, [], model);
	assert.equal(first.sessionId, "parent");
	assert.deepEqual(resumed, ["parent"]);

	// Once systemPromptAppend becomes available, acquireSession re-resumes to apply it.
	systemPrompt = "custom-instructions";
	await sessions.acquireSession(noServers, [], model);
	assert.deepEqual(resumed, ["parent", "parent"]);

	// Switching to a branch with a different mark clears boundSession via reconcileBoundSession.
	currentMark = { acpSessionId: "other-session", timestamp: 20 };
	sessions.reconcileBoundSession();
	assert.equal(sessions.getSessionStatus().sessionId, undefined);
});

test("askBtw prefers view.branchMark and forwards messageId on mid-branch rewinds", async (t) => {
	const { sessions, forks } = setup(t, {
		getSessionView: () => ({
			branchMark: anchored,
			retired: new Set(),
			latestTimestamp: () => 20,
		}),
	});
	const answer = await sessions.askBtw("what changed?");
	assert.equal(answer.sourceSessionId, "parent");
	assert.equal(forks.length, 1);
	assert.equal(forks[0]?.sessionId, "parent");
	assert.equal(forks[0]?.messageId, "step-3");
});

test("askBtw rejects mid-branch without a messageId anchor instead of leaking tip turns", async (t) => {
	const { sessions, forks } = setup(t, {
		getSessionView: () => ({
			branchMark: mark,
			retired: new Set(),
			latestTimestamp: () => 20,
		}),
	});
	await assert.rejects(sessions.askBtw("what changed?"), /mid-branch without a messageId/i);
	assert.deepEqual(forks, []);
});

test("waitForAvailableCommands uses additive observer so /agy commands mid-turn never clobbers turn listener", async (t) => {
	const { sessions } = setup(t);
	const transport = await sessions.getTransport();
	let turnListenerCalls = 0;
	let activeListener: AcpUpdateListener | undefined;
	const observers = new Set<(sid: string, u: AcpSessionUpdate | undefined, raw: unknown) => void>();
	transport.availableCommands = () => undefined;
	transport.setUpdateListener = (_sid, fn) => {
		activeListener = fn;
	};
	transport.observeSessionUpdates = (fn) => {
		observers.add(fn);
		return () => observers.delete(fn);
	};
	await sessions.acquireSession(noServers, [], model);
	transport.setUpdateListener("new", () => {
		turnListenerCalls += 1;
	});

	const cmdPromise = sessions.getAvailableCommands();
	await setImmediate();
	for (const obs of observers) {
		obs("new", { type: "available_commands_update", commands: [{ name: "usage", description: "Quota" }] }, {});
	}
	const cmds = await cmdPromise;
	assert.deepEqual(cmds, [{ name: "usage", description: "Quota" }]);
	activeListener?.({ type: "agent_message_chunk", text: "still alive" }, {});
	assert.equal(turnListenerCalls, 1, "active turn listener must remain intact");
});

test("concurrent internal commands serialize in FIFO order without clobbering each other's listeners", async (t) => {
	const { sessions, turn } = setup(t);
	const transport = await sessions.getTransport();
	let listener: AcpUpdateListener | undefined;
	transport.setUpdateListener = (_sid, fn) => {
		listener = fn;
	};
	transport.availableCommands = () => [
		{ name: "usage", description: "Quota" },
		{ name: "compact", description: "Compact" },
	];
	await turn();

	const order: string[] = [];
	let releaseFirst!: () => void;
	const firstStarted = new Promise<void>((resolve) => {
		transport.prompt = async ({ prompt }) => {
			const text = prompt.map((b) => (b.type === "text" ? b.text : "")).join("");
			order.push(`start:${text}`);
			if (text === "/usage") {
				resolve();
				await new Promise<void>((r) => {
					releaseFirst = r;
				});
				listener?.({ type: "agent_message_chunk", text: "USAGE_OUT" }, {});
			} else {
				listener?.({ type: "agent_message_chunk", text: "COMPACT_OUT" }, {});
			}
			order.push(`end:${text}`);
			return { stopReason: "end_turn", usage: undefined };
		};
	});

	const p1 = sessions.queryUsage();
	await firstStarted;
	const p2 = sessions.compactSession();
	await setImmediate();
	assert.deepEqual(order, ["start:/usage"], "second internal command must wait for first");
	releaseFirst();
	const [r1, r2] = await Promise.all([p1, p2]);
	assert.equal(r1?.text, "USAGE_OUT");
	assert.equal(r2.status, "compacted");
	assert.equal(r2.summary, "COMPACT_OUT");
	assert.deepEqual(order, ["start:/usage", "end:/usage", "start:/compact", "end:/compact"]);
});
