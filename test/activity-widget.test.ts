import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate, setTimeout } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { normalizeContext } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	AgyAcpClient,
	type AcpPromptCall,
	type AcpTransport,
	type AcpUpdateListener,
	type AcpUpdateObserver,
} from "../src/acp-client.ts";
import {
	parseSessionConfig,
	parseSessionUpdate,
	type AcpAgentInfo,
	type AcpPromptResult,
	type AcpSessionConfig,
} from "../src/acp-wire.ts";
import { createAgyNativeProvider } from "../src/provider.ts";
import { ACTIVITY_WIDGET_KEY, ActivityWidget } from "../src/activity-widget.ts";

type Host = Pick<ExtensionContext, "hasUI" | "ui">;

const MOCK_THEME = {
	bold: (s: string) => s,
	fg: (_color: string, s: string) => s,
};

function setup(hasUI = true) {
	const widgetCalls: Array<{ key: string; lines: string[] | undefined; placement?: string }> = [];
	const statusCalls: Array<{ key: string; text: string | undefined }> = [];
	const ui = {
		setWidget(
			key: string,
			content: string[] | ((tui: unknown, theme: typeof MOCK_THEME) => { render(width: number): string[] }) | undefined,
			options?: { placement?: string },
		) {
			const lines = typeof content === "function" ? content({}, MOCK_THEME).render(80) : content;
			widgetCalls.push({ key, lines, placement: options?.placement });
		},
		setStatus(key: string, text: string | undefined) {
			statusCalls.push({ key, text });
		},
	};
	const host = { hasUI, ui } as unknown as Host;
	const widget = new ActivityWidget();
	const lastWidget = () => widgetCalls.at(-1)?.lines;
	const lastStatus = () => statusCalls.at(-1)?.text;
	return { host, widget, widgetCalls, statusCalls, lastWidget, lastStatus };
}

const enableClock = (t: TestContext) => {
	t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"] });
};

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => (resolve = r));
	return { promise, resolve };
}

class ActivityTransport implements AcpTransport {
	readonly observers = new Set<AcpUpdateObserver>();
	private listener: AcpUpdateListener | undefined;
	private readonly disconnectObservers = new Set<() => void>();
	private readonly config: AcpSessionConfig = parseSessionConfig({});
	promptImpl: (request: AcpPromptCall) => Promise<AcpPromptResult> = async () => ({ stopReason: "end_turn", usage: undefined });

	async ensureReady(): Promise<AcpAgentInfo> {
		return {
			protocolVersion: 1,
			name: "mock",
			version: "1.6.1",
			authMethods: [],
			supportsResume: true,
			supportsClose: true,
			supportsSystemPromptAppend: true,
		};
	}

	async createSession() {
		return { sessionId: "acp-1", config: this.config };
	}

	async resumeSession(options: { sessionId: string }) {
		return { sessionId: options.sessionId, config: this.config };
	}

	async closeSession() {}

	sessionConfig() {
		return this.config;
	}

	async setConfigOption() {
		return this.config;
	}

	setUpdateListener(_sessionId: string, listener: AcpUpdateListener | undefined) {
		this.listener = listener;
	}

	observeSessionUpdates(observer: AcpUpdateObserver, onDisconnect?: () => void): () => void {
		this.observers.add(observer);
		if (onDisconnect) this.disconnectObservers.add(onDisconnect);
		return () => {
			this.observers.delete(observer);
			if (onDisconnect) this.disconnectObservers.delete(onDisconnect);
		};
	}

	emit(sessionId: string, update: Record<string, unknown>): void {
		const params = { sessionId, update };
		const parsed = parseSessionUpdate(params) ?? undefined;
		if (parsed) this.listener?.(parsed, params);
		for (const observer of [...this.observers]) observer(sessionId, parsed, params);
	}

	async prompt(request: AcpPromptCall): Promise<AcpPromptResult> {
		return await this.promptImpl(request);
	}

	cancel() {}
	dispose() {
		this.observers.clear();
		for (const onDisconnect of this.disconnectObservers) onDisconnect();
		this.disconnectObservers.clear();
	}
}

async function waitFor(condition: () => boolean): Promise<void> {
	for (let attempt = 0; attempt < 200; attempt++) {
		if (condition()) return;
		await setImmediate();
	}
	assert.fail("condition was not met");
}

test("tracks running subagent and background task through partial updates and terminal states", (t) => {
	enableClock(t);
	const { host, widget, widgetCalls, statusCalls, lastWidget, lastStatus } = setup();
	t.after(() => widget.dispose());
	widget.attach(host);
	widget.setSession("acp-1");

	widget.handleUpdate("acp-1", {
		sessionUpdate: "tool_call",
		toolCallId: "sub-1",
		name: "invoke_subagent",
		title: "Invoke subagent",
		status: "pending",
		rawInput: { Role: "explorer", Prompt: "Check tests" },
	});
	assert.equal(widget.isBusy(), true);
	assert.equal(widgetCalls.at(-1)?.placement, undefined);
	assert.equal(lastWidget()?.[0], "Background tasks (1)");
	assert.equal(lastWidget()?.[1], "    0s  subagent: Invoke subagent (pending)");
	assert.equal(lastStatus(), undefined);

	widget.handleUpdate("acp-1", { sessionUpdate: "tool_call_update", toolCallId: "sub-1", status: "in_progress" });
	t.mock.timers.tick(2_000);
	assert.equal(lastWidget()?.[1], "    2s  subagent: Invoke subagent");

	widget.handleUpdate("acp-1", {
		sessionUpdate: "tool_call",
		toolCallId: "task-1",
		name: "schedule",
		title: "Wait for CI",
		status: "in_progress",
	});
	assert.equal(lastWidget()?.[0], "Background tasks (2)");
	assert.equal(lastWidget()?.[1], "    2s  subagent: Invoke subagent");
	assert.equal(lastWidget()?.[2], "    0s  Wait for CI");
	assert.equal(lastStatus(), undefined);

	widget.handleUpdate("acp-1", { sessionUpdate: "tool_call_update", toolCallId: "task-1", status: "completed" });
	assert.equal(widget.isBusy(), true);
	assert.equal(lastWidget()?.[0], "Background tasks (1)");
	assert.equal(lastWidget()?.[1], "    2s  subagent: Invoke subagent");
	assert.equal(lastStatus(), undefined);

	t.mock.timers.tick(1_000);
	assert.equal(lastWidget()?.[1], "    3s  subagent: Invoke subagent");

	widget.handleUpdate("acp-1", { sessionUpdate: "tool_call_update", toolCallId: "sub-1", status: "failed" });
	assert.equal(widget.isBusy(), false);
	assert.equal(lastWidget(), undefined);
	assert.equal(lastStatus(), undefined);
	assert.equal(widgetCalls.at(-1)?.key, ACTIVITY_WIDGET_KEY);
	assert.equal(statusCalls.length, 0);

	const widgetCount = widgetCalls.length;
	const statusCount = statusCalls.length;
	t.mock.timers.tick(5_000);
	assert.equal(widgetCalls.length, widgetCount);
	assert.equal(statusCalls.length, statusCount);
});

test("partial frames keep omitted fields, reset null status, and late terminal frames do not resurrect work", (t) => {
	enableClock(t);
	const { host, widget, lastWidget } = setup();
	t.after(() => widget.dispose());
	widget.attach(host);
	widget.setSession("acp-1");

	widget.handleUpdate("acp-1", {
		sessionUpdate: "tool_call",
		toolCallId: "cmd-1",
		name: "run_command",
		title: "Start dev server",
		status: "in_progress",
		rawInput: { CommandLine: "npm run dev", IsDaemon: true },
	});
	assert.equal(lastWidget()?.[1], "    0s  Start dev server");

	widget.handleUpdate("acp-1", { sessionUpdate: "tool_call_update", toolCallId: "cmd-1", status: null });
	assert.equal(lastWidget()?.[1], "    0s  Start dev server (pending)");

	widget.handleUpdate("acp-1", { sessionUpdate: "tool_call_update", toolCallId: "cmd-1", status: "cancelled" });
	assert.equal(widget.isBusy(), false);
	assert.equal(lastWidget(), undefined);

	widget.handleUpdate("acp-1", { sessionUpdate: "tool_call_update", toolCallId: "cmd-1", status: "in_progress" });
	assert.equal(widget.isBusy(), false);
	assert.equal(lastWidget(), undefined);
});

test("ignores other sessions and resets state and UI on session bind, clear, and cancel", (t) => {
	enableClock(t);
	const { host, widget, lastWidget, lastStatus } = setup();
	t.after(() => widget.dispose());
	widget.attach(host);
	widget.setSession("acp-1");

	widget.handleUpdate("acp-1", {
		sessionUpdate: "tool_call",
		toolCallId: "task-1",
		name: "schedule",
		title: "Timer",
		status: "pending",
	});
	assert.equal(widget.isBusy(), true);

	widget.handleUpdate("acp-2", {
		sessionUpdate: "tool_call",
		toolCallId: "task-2",
		name: "schedule",
		title: "Other session",
		status: "in_progress",
	});
	assert.equal(lastWidget()?.[1], "    0s  Timer (pending)");

	widget.setSession("acp-2");
	assert.equal(widget.isBusy(), false);
	assert.equal(lastWidget(), undefined);
	assert.equal(lastStatus(), undefined);

	widget.handleUpdate("acp-1", {
		sessionUpdate: "tool_call",
		toolCallId: "task-3",
		name: "schedule",
		title: "Stale session",
		status: "in_progress",
	});
	assert.equal(widget.isBusy(), false);

	widget.handleUpdate("acp-2", {
		sessionUpdate: "tool_call",
		toolCallId: "task-4",
		name: "schedule",
		title: "Fresh timer",
		status: "in_progress",
	});
	assert.equal(widget.isBusy(), true);
	widget.cancel();
	assert.equal(widget.isBusy(), false);
	assert.equal(lastStatus(), undefined);
});

test("tracks headless work without rendering and disposes UI, state, and timers", (t) => {
	enableClock(t);
	const headless = setup(false);
	t.after(() => headless.widget.dispose());
	headless.widget.attach(headless.host);
	headless.widget.setSession("acp-1");
	headless.widget.handleUpdate("acp-1", {
		sessionUpdate: "tool_call",
		toolCallId: "task-1",
		name: "schedule",
		title: "Headless task",
		status: "in_progress",
	});
	assert.equal(headless.widget.isBusy(), true);
	assert.equal(headless.widgetCalls.length, 0);
	assert.equal(headless.statusCalls.length, 0);
	headless.widget.handleUpdate("acp-1", { sessionUpdate: "tool_call_update", toolCallId: "task-1", status: "completed" });
	assert.equal(headless.widget.isBusy(), false);

	const visible = setup();
	t.after(() => visible.widget.dispose());
	visible.widget.attach(visible.host);
	visible.widget.setSession("acp-1");
	visible.widget.handleUpdate("acp-1", {
		sessionUpdate: "tool_call",
		toolCallId: "task-2",
		name: "schedule",
		title: "Disposable task",
		status: "in_progress",
	});
	const widgetCalls = visible.widgetCalls.length;
	visible.widget.dispose();
	assert.equal(visible.widget.isBusy(), false);
	assert.equal(visible.widgetCalls.at(-1)?.lines, undefined);
	assert.equal(visible.statusCalls.at(-1)?.text, undefined);
	t.mock.timers.tick(5_000);
	assert.equal(visible.widgetCalls.length, widgetCalls + 1);
	assert.equal(visible.statusCalls.length, 0);
	visible.widget.handleUpdate("acp-1", {
		sessionUpdate: "tool_call",
		toolCallId: "task-3",
		name: "schedule",
		title: "After dispose",
		status: "in_progress",
	});
	assert.equal(visible.widget.isBusy(), false);
});

test("uses official background snapshots and announced subagent child sessions", (t) => {
	enableClock(t);
	const { host, widget, lastWidget, lastStatus } = setup();
	t.after(() => widget.dispose());
	widget.attach(host);
	widget.setSession("parent-1");

	widget.handleUpdate("parent-1", {
		sessionUpdate: "tool_call",
		toolCallId: "cmd-1",
		name: "run_command",
		title: "npm test",
		status: "in_progress",
		rawInput: { CommandLine: "npm test" },
	});
	assert.equal(widget.isBusy(), false);

	widget.handleUpdate("parent-1", {
		sessionUpdate: "state_update",
		state: "idle",
		background: [{ type: "tool_call", toolCallId: "cmd-1" }],
	});
	assert.equal(widget.isBusy(), true);
	assert.equal(lastWidget()?.[1], "    0s  npm test");

	widget.handleUpdate("parent-1", {
		sessionUpdate: "subagent_update",
		sessionId: "child-1",
		title: "Test investigator",
		description: "Investigates failures",
		state: { state: "running" },
	});
	assert.equal(lastWidget()?.[0], "Background tasks (2)");
	assert.equal(lastWidget()?.[1], "    0s  subagent: Test investigator");
	assert.equal(lastWidget()?.[2], "    0s  npm test");
	assert.equal(lastStatus(), undefined);

	widget.handleUpdate("child-1", { sessionUpdate: "state_update", state: "idle" });
	assert.equal(lastWidget()?.[1], "    0s  npm test");

	widget.handleUpdate("parent-1", {
		sessionUpdate: "state_update",
		state: "idle",
		background: [],
	});
	assert.equal(widget.isBusy(), false);
	assert.equal(lastWidget(), undefined);
	assert.equal(lastStatus(), undefined);
});

test("tracks scheduled timers and ACP background terminals with runtime updates", (t) => {
	enableClock(t);
	const { host, widget, lastWidget } = setup();
	t.after(() => widget.dispose());
	widget.attach(host);
	widget.setSession("acp-1");

	widget.handleUpdate("acp-1", {
		sessionUpdate: "tool_call",
		toolCallId: "schedule-1",
		title: "Check deploy",
		status: "pending",
		rawInput: { DurationSeconds: 300, Prompt: "Check deploy" },
	});
	assert.equal(lastWidget()?.[1], "    0s  Check deploy (pending)");

	widget.handleUpdate("acp-1", {
		sessionUpdate: "terminal_update",
		terminalId: "term-1",
		command: "npm run build",
	});
	widget.handleUpdate("acp-1", {
		sessionUpdate: "state_update",
		state: "idle",
		background: [{ type: "terminal", terminalId: "term-1" }],
	});
	assert.equal(lastWidget()?.[1], "    0s  npm run build");
	assert.equal(lastWidget()?.[2], "    0s  Check deploy (pending)");

	t.mock.timers.tick(1_000);
	assert.equal(lastWidget()?.[1], "    1s  npm run build");
	assert.equal(lastWidget()?.[2], "    1s  Check deploy (pending)");

	widget.handleUpdate("acp-1", {
		sessionUpdate: "terminal_update",
		terminalId: "term-1",
		exitStatus: { exitCode: 0 },
	});
	assert.equal(lastWidget()?.[1], "    1s  Check deploy (pending)");
});

function setupProvider(t: TestContext, createTransport: () => AcpTransport, idleReleaseMs?: number) {
	const { host, widget, lastWidget, lastStatus } = setup();
	widget.attach(host);
	let working: string | undefined;
	const handle = createAgyNativeProvider({
		onWorkingStatus: (label) => { working = label; },
		cacheDir: "/tmp/pi-agy-activity-test",
		geminiDir: "/tmp/pi-agy-activity-test/gemini",
		parkBatchMs: 0,
		checkAvailable: () => true,
		installGate: () => {},
		createTransport,
		idleReleaseMs,
		isBusy: () => widget.isBusy(),
		onActivityUpdate: (sessionId, raw) => widget.handleUpdate(sessionId, raw),
		onActivitySession: (sessionId) => widget.setSession(sessionId),
		onActivityClear: () => widget.clear(),
	});
	t.after(async () => {
		widget.dispose();
		await handle.dispose();
	});
	handle.syncSession({ piSessionId: "pi-1", cwd: "/work" });
	const model = handle.provider.getModels().find((entry) => entry.id === "gemini-4-neon")!;
	const user = { role: "user" as const, content: "hi", timestamp: 1 };
	const send = (signal: AbortSignal) => {
		handle.expectLiveRequest(signal);
		return handle.provider.streamSimple(model, normalizeContext({ messages: [user] }), {
			signal,
			sessionId: "pi-1",
			onProviderStreamEvent: () => {},
		}).result();
	};
	return { handle, widget, lastWidget, lastStatus, lastWorking: () => working, send };
}

const runningSubagent = {
	sessionUpdate: "tool_call",
	toolCallId: "sub-1",
	name: "invoke_subagent",
	title: "Explore",
	status: "in_progress",
};

test("the spinner reports observed retries and silence, then yields to native subagent activity", async (t) => {
	enableClock(t);
	const dir = mkdtempSync(join(tmpdir(), "pi-agy-activity-retry-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const logFile = join(dir, "agy.log");
	const transport = new ActivityTransport();
	const { lastWorking, lastWidget, send } = setupProvider(t, () => Object.assign(transport, { logFile: () => logFile }));
	const started = deferred<string>();
	const finish = deferred<void>();
	transport.promptImpl = async ({ sessionId }) => {
		started.resolve(sessionId);
		await finish.promise;
		return { stopReason: "end_turn", usage: undefined };
	};
	const turn = send(new AbortController().signal);
	const sessionId = await started.promise;
	writeFileSync(logFile, "I1222 10:00:00.000000 123 run.go:308] Run: attempt 3 failed (503 private detail), retrying in 4s\n");
	t.mock.timers.tick(2_000);
	assert.equal(lastWorking(), "Antigravity: retrying (attempt 3)…");
	t.mock.timers.tick(13_000);
	assert.equal(lastWorking(), "Antigravity: retrying (attempt 3, 15s)…");
	transport.emit(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } });
	assert.equal(lastWorking(), undefined);
	t.mock.timers.tick(15_000);
	assert.equal(lastWorking(), "Antigravity: waiting for response (15s)…");
	transport.emit(sessionId, { sessionUpdate: "subagent_update", sessionId: "child", state: "running", title: "Explore" });
	assert.equal(lastWorking(), undefined);
	t.mock.timers.tick(15_000);
	assert.equal(lastWorking(), undefined);
	assert.equal(lastWidget()?.[1], "   15s  subagent: Explore");
	finish.resolve();
	assert.equal((await turn).stopReason, "stop");
	assert.equal(lastWorking(), undefined);
});

test("provider forwards active and post-turn updates through an additive observer without replacing the turn listener", async (t) => {
	const transport = new ActivityTransport();
	const { handle, widget, lastWidget, send } = setupProvider(t, () => transport);
	transport.promptImpl = async ({ sessionId }) => {
		transport.emit(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" }, messageId: "m-1" });
		transport.emit(sessionId, runningSubagent);
		return { stopReason: "end_turn", usage: undefined };
	};
	const reply = await send(new AbortController().signal);
	assert.equal(reply.stopReason, "stop");
	assert.equal(reply.content.map((part) => (part.type === "text" ? part.text : "")).join(""), "hello");
	assert.equal(widget.isBusy(), true);
	assert.equal(lastWidget()?.[1], "    0s  subagent: Explore");
	assert.equal(transport.observers.size, 1);
	handle.abandonParkedTurn();
	assert.equal(widget.isBusy(), true);

	transport.emit("acp-1", { sessionUpdate: "tool_call_update", toolCallId: "sub-1", status: "completed" });
	assert.equal(widget.isBusy(), false);
	assert.equal(lastWidget(), undefined);

	transport.emit("acp-1", {
		sessionUpdate: "tool_call",
		toolCallId: "post-1",
		name: "schedule",
		title: "Post-turn timer",
		status: "in_progress",
	});
	assert.equal(widget.isBusy(), true);
	handle.syncSession({ piSessionId: "pi-1", cwd: "/work" });
	assert.equal(widget.isBusy(), false);
	assert.equal(transport.observers.size, 0);

	const started = deferred<void>();
	transport.promptImpl = async ({ sessionId, signal }) => {
		transport.emit(sessionId, {
			sessionUpdate: "tool_call",
			toolCallId: "task-2",
			name: "schedule",
			title: "Wait",
			status: "in_progress",
		});
		started.resolve();
		await new Promise<void>((resolve) => {
			if (signal?.aborted) return resolve();
			signal?.addEventListener("abort", () => resolve(), { once: true });
		});
		return { stopReason: "cancelled", usage: undefined };
	};
	const cancelledReply = send(new AbortController().signal);
	await started.promise;
	await waitFor(() => widget.isBusy());
	handle.abandonParkedTurn("cancelled");
	const cancelled = await cancelledReply;
	assert.equal(cancelled.stopReason, "aborted");
	assert.equal(widget.isBusy(), false);
	assert.equal(transport.observers.size, 0);
});

test("a rejected ACP prompt clears running activity even on a bare agent_end", async (t) => {
	const transport = new ActivityTransport();
	const { handle, widget, lastWidget, lastStatus, send } = setupProvider(t, () => transport);
	transport.promptImpl = async ({ sessionId }) => {
		transport.emit(sessionId, runningSubagent);
		assert.equal(widget.isBusy(), true);
		throw new Error("mock prompt failure");
	};
	const reply = await send(new AbortController().signal);
	handle.abandonParkedTurn();
	assert.equal(reply.stopReason, "error");
	assert.equal(reply.errorMessage, "mock prompt failure");
	assert.equal(widget.isBusy(), false);
	assert.equal(lastWidget(), undefined);
	assert.equal(lastStatus(), undefined);
	assert.equal(transport.observers.size, 0);
});

test("an ACP subprocess exit after a successful turn clears detached activity", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-agy-activity-exit-"));
	const binaryPath = join(dir, "agy");
	writeFileSync(binaryPath, `#!/usr/bin/env node
const readline = require("node:readline");
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
	const { id, method, params } = JSON.parse(line);
	if (method === "initialize") send({ id, result: { protocolVersion: 1 } });
	else if (method === "session/new") send({ id, result: { sessionId: "acp-1" } });
	else if (method === "session/prompt") {
		const update = (update) => send({ method: "session/update", params: { sessionId: params.sessionId, update } });
		update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } });
		update(${JSON.stringify(runningSubagent)});
		send({ id, result: { stopReason: "end_turn" } });
	} else if (method === "session/cancel") process.exit(1);
	else send({ id, result: {} });
});
`);
	chmodSync(binaryPath, 0o755);
	const client = new AgyAcpClient({ binaryPath });
	const { handle, widget, lastWidget, lastStatus, send } = setupProvider(t, () => client);
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const reply = await send(new AbortController().signal);
	handle.abandonParkedTurn();
	assert.equal(reply.stopReason, "stop");
	assert.equal(widget.isBusy(), true);

	// The mock treats this ACP notification as a signal to exit, after the prompt has completed.
	client.cancel("acp-1");
	for (let attempt = 0; widget.isBusy() && attempt < 100; attempt++) await setTimeout(10);
	assert.equal(widget.isBusy(), false);
	assert.equal(lastWidget(), undefined);
	assert.equal(lastStatus(), undefined);
});

test("an idle-released worker cannot change activity on its replacement", async (t) => {
	const old = new ActivityTransport();
	const replacement = new ActivityTransport();
	const observeOld = old.observeSessionUpdates.bind(old);
	let notifyOldDisconnect: (() => void) | undefined;
	old.observeSessionUpdates = (observer, onDisconnect) => {
		notifyOldDisconnect = onDisconnect;
		return observeOld(observer, onDisconnect);
	};
	const closing = deferred<void>();
	const closed = deferred<void>();
	old.closeSession = async () => {
		closing.resolve();
		await closed.promise;
	};
	let transport = old;
	const { widget, lastWidget, send } = setupProvider(t, () => transport, 10);
	for (const worker of [old, replacement]) {
		worker.promptImpl = async ({ sessionId }) => {
			worker.emit(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } });
			if (worker === replacement) worker.emit(sessionId, runningSubagent);
			return { stopReason: "end_turn", usage: undefined };
		};
	}
	const timeout = new AbortController();
	try {
		assert.equal((await send(new AbortController().signal)).stopReason, "stop");
		await Promise.race([closing.promise, setTimeout(1000, undefined, { signal: timeout.signal }).then(() => assert.fail("idle release did not start"))]);
		transport = replacement;
		assert.equal((await send(new AbortController().signal)).stopReason, "stop");
		assert.equal(widget.isBusy(), true);
		old.emit("acp-1", { sessionUpdate: "tool_call_update", toolCallId: "sub-1", status: "completed" });
		assert.equal(widget.isBusy(), true);
	} finally {
		timeout.abort();
		closed.resolve();
		await setImmediate();
	}
	// A disconnect already queued before unsubscribe can still be delivered.
	assert.ok(notifyOldDisconnect);
	notifyOldDisconnect();
	assert.equal(widget.isBusy(), true);
	assert.match(lastWidget()?.[1] ?? "", /^\s+\d+s\s+subagent: Explore$/);
	replacement.emit("acp-1", { sessionUpdate: "tool_call_update", toolCallId: "sub-1", status: "completed" });
	assert.equal(widget.isBusy(), false);
});

test("provider falls back to turn-listener activity when the transport cannot observe post-turn updates", async (t) => {
	const transport = new ActivityTransport();
	Object.defineProperty(transport, "observeSessionUpdates", { value: undefined, configurable: true });
	const { host, widget } = setup();
	widget.attach(host);
	const handle = createAgyNativeProvider({
		cacheDir: "/tmp/pi-agy-activity-fallback-test",
		geminiDir: "/tmp/pi-agy-activity-fallback-test/gemini",
		parkBatchMs: 0,
		checkAvailable: () => true,
		installGate: () => {},
		createTransport: () => transport,
		isBusy: () => widget.isBusy(),
		onActivityUpdate: (sessionId, raw) => widget.handleUpdate(sessionId, raw),
		onActivitySession: (sessionId) => widget.setSession(sessionId),
		onActivityClear: () => widget.clear(),
	});
	t.after(async () => {
		widget.dispose();
		await handle.dispose();
	});
	handle.syncSession({ piSessionId: "pi-1", cwd: "/work" });
	const model = handle.provider.getModels().find((entry) => entry.id === "gemini-4-neon")!;
	let busyDuringTurn = false;
	transport.promptImpl = async ({ sessionId }) => {
		transport.emit(sessionId, {
			sessionUpdate: "tool_call",
			toolCallId: "task-1",
			name: "schedule",
			title: "Fallback timer",
			status: "in_progress",
		});
		busyDuringTurn = widget.isBusy();
		return { stopReason: "end_turn", usage: undefined };
	};
	const signal = new AbortController().signal;
	handle.expectLiveRequest(signal);
	await handle.provider.streamSimple(model, normalizeContext({
		messages: [{ role: "user", content: "hi", timestamp: 1 }],
	}), { signal, sessionId: "pi-1", onProviderStreamEvent: () => {} }).result();
	assert.equal(busyDuringTurn, true);
	assert.equal(widget.isBusy(), false);
});

test("ActivityWidget tracks recent finished tasks, last output line, exit code, getSnapshot(), and onTaskFinished", (t) => {
	enableClock(t);
	const finished: Array<{ id: string; kind: string; title: string; status: string; exitCode?: number; lastOutputLine?: string }> = [];
	const { host } = setup();
	const widget = new ActivityWidget({
		onTaskFinished: (item) => finished.push(item),
	});
	t.after(() => widget.dispose());
	widget.attach(host);
	widget.setSession("acp-1");

	widget.handleUpdate("acp-1", {
		sessionUpdate: "tool_call",
		toolCallId: "cmd-1",
		name: "run_command",
		title: "npm test",
		status: "in_progress",
		rawInput: { CommandLine: "npm test" },
	});
	widget.handleUpdate("acp-1", {
		sessionUpdate: "state_update",
		state: "idle",
		background: [{ type: "tool_call", toolCallId: "cmd-1" }],
	});
	widget.handleUpdate("acp-1", {
		sessionUpdate: "tool_call_update",
		toolCallId: "cmd-1",
		status: "in_progress",
		rawOutput: { output: "starting...\n\x1b[32m42 tests passed\x1b[0m\n" },
	});

	const runningSnap = widget.getSnapshot();
	assert.equal(runningSnap.running.length, 1);
	assert.equal(runningSnap.running[0]!.id, "tool:cmd-1");
	assert.equal(runningSnap.running[0]!.lastOutputLine, "42 tests passed");
	assert.equal(runningSnap.recent.length, 0);

	t.mock.timers.tick(5_000);
	widget.handleUpdate("acp-1", {
		sessionUpdate: "tool_call_update",
		toolCallId: "cmd-1",
		status: "completed",
		rawOutput: { exit_code: 0, output: "All done\n" },
	});

	const afterSnap = widget.getSnapshot();
	assert.equal(afterSnap.running.length, 0);
	assert.equal(afterSnap.recent.length, 1);
	assert.equal(afterSnap.recent[0]!.id, "tool:cmd-1");
	assert.equal(afterSnap.recent[0]!.status, "completed");
	assert.equal(afterSnap.recent[0]!.exitCode, 0);
	assert.equal(afterSnap.recent[0]!.lastOutputLine, "All done");
	const observed = widget.getTaskObservation("acp-1", { toolCallId: "cmd-1" });
	assert.partialDeepStrictEqual(observed, { status: "completed", exitCode: 0, toolCallId: "cmd-1" });
	assert.equal(observed!.endedAt! - observed!.startedAt!, 5_000);
	assert.equal(finished.length, 1);
	assert.equal(finished[0]!.id, "tool:cmd-1");
	assert.equal(finished[0]!.exitCode, 0);

	// Ring buffer caps recent history at 10 entries, newest first.
	for (let i = 2; i <= 13; i++) {
		const id = `cmd-${i}`;
		widget.handleUpdate("acp-1", {
			sessionUpdate: "tool_call",
			toolCallId: id,
			name: "run_command",
			title: `job ${i}`,
			status: "in_progress",
			rawInput: { CommandLine: `job ${i}`, IsDaemon: true },
		});
		widget.handleUpdate("acp-1", {
			sessionUpdate: "tool_call_update",
			toolCallId: id,
			status: i === 13 ? "failed" : "completed",
			rawOutput: { exit_code: i === 13 ? 1 : 0 },
		});
	}
	const capped = widget.getSnapshot();
	assert.equal(capped.recent.length, 10);
	assert.equal(capped.recent[0]!.id, "tool:cmd-13");
	assert.equal(capped.recent[0]!.status, "failed");
	assert.equal(capped.recent[0]!.exitCode, 1);
});

test("background receipts distinguish cancellation, missing exits and replayed snapshots", (t) => {
	const finished: string[] = [];
	const widget = new ActivityWidget({ onTaskFinished: item => finished.push(item.id) });
	t.after(() => widget.dispose());
	widget.setSession("one");
	const background = [
		{ type: "tool_call", toolCallId: "cmd", taskId: "job" },
		{ type: "terminal", terminalId: "term", taskId: "other" },
	];
	for (let i = 0; i < 2; i++) {
		widget.handleUpdate("one", { sessionUpdate: "state_update", background });
		widget.handleUpdate("one", { sessionUpdate: "tool_call_update", toolCallId: "cmd", status: "canceled", rawOutput: { exit_code: 0 } });
		widget.handleUpdate("one", { sessionUpdate: "terminal_update", terminalId: "term", exitStatus: { signal: "TERM" } });
	}
	assert.deepEqual(finished, ["tool:cmd", "terminal:term"]);
	assert.equal(widget.isBusy(), false);
	assert.equal(widget.getSnapshot().recent[0]?.status, "unknown");
	assert.partialDeepStrictEqual(widget.getTaskObservation("one", { taskId: "job" }), { status: "cancelled", taskId: "job" });
	assert.equal(widget.getTaskObservation("one", { taskId: "job" })?.exitCode, undefined);
	assert.equal(widget.getTaskObservation("two", { taskId: "job" }), undefined);
	widget.setSession("two");
	widget.handleUpdate("one", { sessionUpdate: "state_update", background });
	assert.equal(widget.getTaskObservation("two", { taskId: "job" }), undefined);
});

test("background receipts require unambiguous explicit task IDs and never infer a successful exit", (t) => {
	const widget = new ActivityWidget();
	t.after(() => widget.dispose());
	widget.setSession("one");
	widget.markBackgroundTool("one", "cmd");
	assert.equal(widget.getTaskObservation("one", { toolCallId: "cmd" })?.status, "unknown");
	// An exit code on a progress/launch frame is not a terminal result.
	widget.handleUpdate("one", { sessionUpdate: "tool_call_update", toolCallId: "cmd", status: "in_progress", rawOutput: { task_id: "job", exit_code: 0 } });
	assert.equal(widget.getTaskObservation("one", { taskId: "job" })?.status, "running");
	assert.equal(widget.getTaskObservation("one", { taskId: "cmd" }), undefined);
	assert.equal(widget.getTaskObservation("one", { taskId: " job" }), undefined);
	widget.handleUpdate("one", { sessionUpdate: "tool_call_update", toolCallId: "cmd", status: "completed" });
	assert.equal(widget.getTaskObservation("one", { taskId: "job" })?.status, "unknown");
	widget.handleUpdate("one", { sessionUpdate: "state_update", background: [{ type: "terminal", terminalId: "term", taskId: "job" }] });
	assert.equal(widget.getTaskObservation("one", { taskId: "job" }), undefined);
	widget.cancel();
	assert.equal(widget.getTaskObservation("one", { taskId: "job" }), undefined);
});

test("markBackgroundTool surfaces detached WaitMsBeforeAsync commands with live output preview in widget", (t) => {
	enableClock(t);
	const { host, widget, lastWidget, lastStatus } = setup();
	t.after(() => widget.dispose());
	widget.attach(host);
	widget.setSession("acp-1");

	widget.handleUpdate("acp-1", {
		sessionUpdate: "tool_call",
		toolCallId: "cmd-waitms",
		name: "run_command",
		title: "sleep 30",
		status: "in_progress",
		rawInput: { CommandLine: "sleep 30", WaitMsBeforeAsync: 500 },
	});
	assert.equal(widget.isBusy(), false);
	assert.equal(lastWidget(), undefined);

	widget.markBackgroundTool("acp-1", "cmd-waitms", "sleep 30");
	assert.equal(widget.isBusy(), true);
	assert.equal(lastStatus(), undefined);
	assert.equal(lastWidget()?.[0], "Background tasks (1)");
	assert.equal(lastWidget()?.[1], "    0s  sleep 30");

	t.mock.timers.tick(4_000);
	widget.handleUpdate("acp-1", {
		sessionUpdate: "tool_call_update",
		toolCallId: "cmd-waitms",
		status: "in_progress",
		rawOutput: { output: "tick 1\ntick 2\n" },
	});
	assert.equal(lastWidget()?.length, 2);
	assert.equal(lastWidget()?.[1], "    4s  sleep 30");
	assert.equal(widget.getSnapshot().running[0]?.lastOutputLine, "tick 2");

	widget.handleUpdate("acp-1", {
		sessionUpdate: "tool_call_update",
		toolCallId: "cmd-waitms",
		status: "completed",
		rawOutput: { exit_code: 0 },
	});
	assert.equal(widget.isBusy(), false);
	assert.equal(lastWidget(), undefined);
	assert.equal(widget.getSnapshot().recent.length, 1);
});
