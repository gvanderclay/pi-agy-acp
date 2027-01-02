import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { promisify } from "node:util";
import { normalizeContext, type AssistantMessage, type Message } from "@earendil-works/pi-ai";
import type { ExecOptions, ExecResult, ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type {
	AcpPromptCall,
	AcpSessionForkOptions,
	AcpSessionResumeOptions,
	AcpSessionStartOptions,
	AcpTransport,
	AcpUpdateListener,
} from "../src/acp-client.ts";
import type {
	AcpAgentInfo,
	AcpPromptResult,
	AcpSessionConfig,
	AcpSessionSummary,
	AcpSessionUpdate,
} from "../src/acp-wire.ts";
import {
	AGY_COMMAND_MODES,
	formatUsageReport,
	handleAgyCommand,
	loginInvocation,
	parseAgyCommand,
	parseUsageJson,
	persistAgyMode,
	registerAgyCommands,
	type AgyCommandDeps,
	type AgyCommandHandle,
} from "../src/commands.ts";
import { defaultConfig, type AgyNativeConfig } from "../src/config.ts";
import { GATE_URL_ENV } from "../src/hook-gate.ts";
import { createAgyNativeProvider } from "../src/provider.ts";
import {
	agyEntryMarks,
	COMPACTED_SESSION_ENTRY_TYPE,
	LOADED_SESSION_ENTRY_TYPE,
	LOADED_SESSION_MARK_TIMESTAMP,
	retiredAgySessions,
	RETIRED_SESSION_ENTRY_TYPE,
	SessionManager,
} from "../src/session-manager.ts";

const USAGE = {
	inputTokens: 10,
	outputTokens: 2,
	cachedReadTokens: 0,
	cachedWriteTokens: 0,
	thoughtTokens: 0,
	totalTokens: 12,
};

const user = (content: string, timestamp: number): Message => ({ role: "user", content, timestamp });

const INFO: AcpAgentInfo = {
	protocolVersion: 1,
	name: "Antigravity ACP Server",
	version: "1.6.1",
	authMethods: [{ id: "oauth-personal", name: "Continue with Google", description: undefined }],
	supportsResume: true,
	supportsClose: true,
	supportsFork: true,
	supportsList: true,
	supportsLoad: true,
	supportsAdditionalDirectories: true,
	supportsSystemPromptAppend: true,
};

function makeConfig(mode = "default"): AcpSessionConfig {
	return {
		model: {
			configId: "model",
			currentValue: "gemini-4-neon",
			choices: [{ value: "gemini-4-neon", name: "Gemini 4 Neon", description: undefined }],
		},
		thoughtLevel: {
			configId: "thought_level",
			currentValue: "low",
			choices: [{ value: "low", name: "Low", description: undefined }],
		},
		mode: {
			configId: "mode",
			currentValue: mode,
			choices: AGY_COMMAND_MODES.map((value) => ({ value, name: value, description: undefined })),
		},
		availableModelVariants: [],
	};
}

class FakeTransport implements AcpTransport {
	readonly createdSessions: AcpSessionStartOptions[] = [];
	readonly resumedSessions: AcpSessionResumeOptions[] = [];
	readonly loadedSessions: AcpSessionResumeOptions[] = [];
	readonly forkedSessions: AcpSessionForkOptions[] = [];
	readonly listCalls: Array<{ cwd?: string; signal?: AbortSignal }> = [];
	readonly prompts: AcpPromptCall[] = [];
	readonly setModeCalls: Array<{ sessionId: string; modeId: string }> = [];
	readonly closedSessions: string[] = [];
	readonly disposed: AcpTransport[] = [];
	readonly configs = new Map<string, AcpSessionConfig>();
	readonly availableCommandsMap = new Map<string, Array<{ name: string; description: string | undefined }>>();
	readonly listeners = new Map<string, AcpUpdateListener>();
	gateUrl = "";
	allowPermission: (toolCallId: string | undefined) => boolean = () => false;
	info: AcpAgentInfo = INFO;
	listImpl?: (options: { cwd?: string; signal?: AbortSignal }) => Promise<AcpSessionSummary[]>;
	loadImpl?: (options: AcpSessionResumeOptions) => Promise<{ sessionId: string; config: AcpSessionConfig }>;
	promptImpl?: (call: AcpPromptCall) => Promise<AcpPromptResult>;
	setModeImpl?: (sessionId: string, modeId: string) => Promise<AcpSessionConfig>;
	private seq = 0;

	async ensureReady(): Promise<AcpAgentInfo> {
		return this.info;
	}

	agentInfo(): AcpAgentInfo | undefined {
		return this.info;
	}

	async createSession(options: AcpSessionStartOptions) {
		this.createdSessions.push(options);
		const sessionId = `acp-new-${++this.seq}`;
		const config = makeConfig();
		this.configs.set(sessionId, config);
		return { sessionId, config };
	}

	async resumeSession(options: AcpSessionResumeOptions) {
		this.resumedSessions.push(options);
		const config = makeConfig();
		this.configs.set(options.sessionId, config);
		return { sessionId: options.sessionId, config };
	}

	async forkSession(options: AcpSessionForkOptions) {
		this.forkedSessions.push(options);
		const sessionId = `acp-fork-${++this.seq}`;
		const config = makeConfig();
		this.configs.set(sessionId, config);
		return { sessionId, config };
	}

	async listSessions(options: { cwd?: string; signal?: AbortSignal } = {}): Promise<AcpSessionSummary[]> {
		this.listCalls.push(options);
		if (this.listImpl) return await this.listImpl(options);
		return [];
	}

	async loadSession(options: AcpSessionResumeOptions) {
		this.loadedSessions.push(options);
		if (this.loadImpl) return await this.loadImpl(options);
		const config = makeConfig();
		this.configs.set(options.sessionId, config);
		return { sessionId: options.sessionId, config };
	}

	async closeSession(sessionId: string) {
		this.closedSessions.push(sessionId);
		this.configs.delete(sessionId);
	}

	sessionConfig(sessionId: string): AcpSessionConfig | undefined {
		return this.configs.get(sessionId);
	}

	availableCommands(sessionId: string) {
		return this.availableCommandsMap.get(sessionId);
	}

	async setConfigOption(sessionId: string, configId: string, value: string): Promise<AcpSessionConfig> {
		const config = this.configs.get(sessionId) ?? makeConfig();
		if (configId === "model" && config.model) config.model = { ...config.model, currentValue: value };
		if (configId === "thought_level" && config.thoughtLevel) config.thoughtLevel = { ...config.thoughtLevel, currentValue: value };
		this.configs.set(sessionId, config);
		return config;
	}

	async setMode(sessionId: string, modeId: string): Promise<AcpSessionConfig> {
		this.setModeCalls.push({ sessionId, modeId });
		if (this.setModeImpl) return await this.setModeImpl(sessionId, modeId);
		const config = this.configs.get(sessionId) ?? makeConfig();
		config.mode = { configId: "mode", currentValue: modeId, choices: config.mode?.choices ?? [] };
		this.configs.set(sessionId, config);
		return config;
	}

	setUpdateListener(sessionId: string, listener: AcpUpdateListener | undefined): void {
		if (listener) this.listeners.set(sessionId, listener);
		else this.listeners.delete(sessionId);
	}

	emit(sessionId: string, update: AcpSessionUpdate): void {
		this.listeners.get(sessionId)?.(update, { sessionId, update });
	}

	async prompt(call: AcpPromptCall): Promise<AcpPromptResult> {
		this.prompts.push(call);
		if (this.promptImpl) return await this.promptImpl(call);
		this.emit(call.sessionId, { type: "agent_message_chunk", text: "ok", messageId: "m1" });
		return { stopReason: "end_turn", usage: USAGE, messageId: "m1" };
	}

	cancel(): void {}

	dispose(): void {
		this.disposed.push(this);
	}
}

function setupProvider(t: TestContext, overrides: Partial<Parameters<typeof createAgyNativeProvider>[0]> = {}) {
	const dir = mkdtempSync(join(tmpdir(), "pi-agy-commands-provider-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const transport = new FakeTransport();
	const handle = createAgyNativeProvider({
		cacheDir: join(dir, "cache"),
		geminiDir: join(dir, "gemini"),
		parkBatchMs: 0,
		checkAvailable: () => true,
		installGate: () => {},
		createTransport: (env, allowPermission) => {
			transport.gateUrl = env[GATE_URL_ENV] ?? "";
			transport.allowPermission = allowPermission;
			return transport;
		},
		...overrides,
	});
	handle.syncSession({ piSessionId: "pi-1", cwd: "/work" });
	t.after(() => handle.dispose());
	const model = handle.provider.getModels().find((candidate) => candidate.id === "gemini-4-neon")!;
	const send = (messages: Message[], signal = new AbortController().signal) => {
		const context = normalizeContext({ messages });
		handle.expectLiveRequest(signal);
		return handle.provider.streamSimple(model, context, {
			signal,
			sessionId: "pi-1",
			onProviderStreamEvent: () => {},
		}).result();
	};
	return { dir, transport, handle, send };
}

function makeCtx(overrides: {
	entries?: Array<{ type: string; message?: unknown; customType?: string; data?: unknown }>;
	cwd?: string;
	idle?: boolean;
	pending?: boolean;
	hasUI?: boolean;
	signal?: AbortSignal;
	selectResult?: string;
} = {}) {
	const entries = overrides.entries ?? [];
	const notifications: Array<{ message: string; type: string }> = [];
	const selectCalls: Array<{ title: string; options: string[] }> = [];
	let selectResult = overrides.selectResult;
	const ctx = {
		ui: {
			notify: (message: string, type?: string) => notifications.push({ message, type: type ?? "info" }),
			select: async (title: string, options: string[]) => {
				selectCalls.push({ title, options });
				return selectResult;
			},
			confirm: async () => false,
			input: async () => undefined,
		},
		mode: "tui",
		hasUI: overrides.hasUI ?? true,
		cwd: overrides.cwd ?? "/work",
		isIdle: () => overrides.idle ?? true,
		hasPendingMessages: () => overrides.pending ?? false,
		signal: overrides.signal,
		sessionManager: {
			getEntries: () => entries,
			getBranch: () => entries,
			getSessionId: () => "pi-1",
		},
	} as unknown as ExtensionCommandContext;
	return {
		ctx,
		entries,
		notifications,
		selectCalls,
		setSelectResult(value: string | undefined) {
			selectResult = value;
		},
	};
}

function stubHandle(overrides: Partial<AgyCommandHandle> = {}): AgyCommandHandle {
	return {
		getSessionStatus: () => ({}),
		setMode: async (mode) => ({ mode }),
		listSessions: async () => [],
		loadSession: async (sessionId) => ({ sessionId }),
		probeAgentInfo: async () => INFO,
		probeAuth: async () => {},
		probeMcpServers: async () => ({ configured: false, tools: [], ok: true }),
		isTurnActive: () => false,
		...overrides,
	};
}

function stubDeps(t: TestContext, overrides: Partial<AgyCommandDeps> = {}) {
	const dir = mkdtempSync(join(tmpdir(), "pi-agy-commands-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const { config: configOverride, ...restOverrides } = overrides;
	const config: AgyNativeConfig = { ...defaultConfig(), ...(configOverride ?? {}) };
	const execCalls: Array<{ command: string; args: string[]; options?: ExecOptions }> = [];
	const defaultExec = async (command: string, args: string[], options?: ExecOptions): Promise<ExecResult> => {
		execCalls.push({ command, args, options });
		if (args[0] === "--version") return { stdout: "1.6.1\n", stderr: "", code: 0, killed: false, truncated: false };
		return { stdout: "", stderr: "", code: 0, killed: false, truncated: false };
	};
	const deps: AgyCommandDeps = {
		configPath: join(dir, "agy-native.json"),
		config,
		geminiDir: join(dir, "gemini"),
		cacheDir: join(dir, "cache"),
		debugLogPath: join(dir, "cache", "debug.log"),
		resolveBinary: () => "/opt/homebrew/bin/agy",
		exec: defaultExec,
		handle: stubHandle(),
		getProjectedMcpTools: () => [],
		appendEntry: () => {},
		...restOverrides,
	};
	return { dir, config, deps, execCalls };
}

test("parseAgyCommand normalizes subcommands and keeps arguments", () => {
	assert.deepEqual(parseAgyCommand("  MODE   plan "), { subcommand: "mode", rest: ["plan"] });
	assert.deepEqual(parseAgyCommand(""), { subcommand: "", rest: [] });
	assert.deepEqual(parseAgyCommand("sessions"), { subcommand: "sessions", rest: [] });
});

test("/agy help and unknown subcommands explain the command set", async (t) => {
	const { deps } = stubDeps(t);
	const harness = makeCtx();
	await handleAgyCommand("", harness.ctx, deps);
	assert.match(harness.notifications.at(-1)?.message ?? "", /Usage: \/agy <command>/);
	await handleAgyCommand("bogus", harness.ctx, deps);
	assert.equal(harness.notifications.at(-1)?.type, "error");
	assert.match(harness.notifications.at(-1)?.message ?? "", /Unknown \/agy command "bogus"/);
});

test("/agy status reports the configured controls and actual bound session without probing", async (t) => {
	const { deps, execCalls } = stubDeps(t, {
		config: {
			...defaultConfig(),
			permissions: "agy",
			sandbox: true,
			sideRequestModel: "openai/gpt-5",
			mcpTools: ["delegate"],
		},
		handle: stubHandle({
			getSessionStatus: () => ({ sessionId: "acp-live", mode: "plan", configuredMode: "accept-edits" }),
		}),
		getProjectedMcpTools: () => ["delegate", "session_mail_send"],
	});
	const harness = makeCtx();
	await handleAgyCommand("status", harness.ctx, deps);
	const output = harness.notifications.at(-1)?.message ?? "";
	assert.match(output, /Antigravity CLI: \/opt\/homebrew\/bin\/agy \(version 1\.6\.1\)/);
	assert.match(output, /Permissions: agy/);
	assert.match(output, /ACP mode: plan \(default: accept-edits\)/);
	assert.match(output, /ACP session: acp-live/);
	assert.match(output, /Antigravity: (?:unknown|unavailable|--)/i);
	assert.match(output, /Pi transcript: (?:unknown|unavailable|--)/i);
	assert.match(output, /Sandbox: on/);
	assert.match(output, /Projected MCP tools: delegate, session_mail_send/);
	assert.match(output, /sideRequestModel: openai\/gpt-5/);
	assert.deepEqual(execCalls.map((call) => call.args), [["--version"]]);
});

test("/agy status handles a missing binary without running commands", async (t) => {
	const { deps, execCalls } = stubDeps(t, { resolveBinary: () => undefined });
	const harness = makeCtx();
	await handleAgyCommand("status", harness.ctx, deps);
	assert.match(harness.notifications.at(-1)?.message ?? "", /Antigravity CLI: not found/);
	assert.equal(execCalls.length, 0);
});

test("usage JSON parser handles snake/camel fields, nested wrappers, and hides unrelated data", () => {
	const snake = parseUsageJson(JSON.stringify({
		groups: [{
			display_name: "Personal",
			buckets: [
				{ bucket_id: "five_hour", display_name: "5-hour", window_seconds: 18000, remaining_fraction: 0.5, reset_time: "2026-12-20T10:00:00Z" },
				{ window: "weekly", remaining_amount: 7, reset_time: "2026-12-27T00:00:00Z", secret_token: "super-secret" },
				{ display_name: "Counted", remaining_amount: 3 },
			],
		}],
	}));
	const text = formatUsageReport(snake);
	assert.match(text, /^5-hour: \[#{10}-{10}\] 50% \(resets 2026-12-20T10:00:00Z\)$/m);
	assert.match(text, /^Weekly: 7 remaining \(resets 2026-12-27T00:00:00Z\)$/m);
	assert.match(text, /^Counted: 3 remaining$/m);
	assert.doesNotMatch(text, /super-secret/);

	const camel = parseUsageJson({
		quotaSummary: {
			groups: [{
				displayName: "Team",
				buckets: [
					{ windowSeconds: 604800, remainingFraction: 25, resetTime: "2026-12-27T00:00:00Z" },
					{ display_name: "Missing" },
				],
			}],
		},
	});
	const camelText = formatUsageReport(camel);
	assert.match(camelText, /Weekly: \[#{5}-{15}\] 25%/);
	assert.match(camelText, /Missing: quota info unavailable/);
	assert.throws(() => parseUsageJson("{"), /invalid JSON/);
	assert.throws(() => parseUsageJson({ status: "ok" }), /did not contain quota/);
	assert.equal(formatUsageReport(parseUsageJson({ groups: [] })), "No quota buckets returned by agy usage --json.");
});

test("/agy usage labels the default CLI quota and formats bars without leaking raw output", async (t) => {
	const payload = {
		groups: [{
			buckets: [
				{ bucket_id: "five_hour", window_seconds: 18000, remaining_fraction: 0.4 },
				{ bucket_id: "weekly", window_seconds: 604800, remaining_fraction: 0.8 },
			],
		}],
		email: "person@example.com",
	};
	const { deps, execCalls } = stubDeps(t, {
		exec: async (command, args) => {
			execCalls.push({ command, args });
			return { stdout: JSON.stringify(payload), stderr: "", code: 0, killed: false, truncated: false };
		},
	});
	const harness = makeCtx();
	await handleAgyCommand("usage", harness.ctx, deps);
	const output = harness.notifications.at(-1)?.message ?? "";
	assert.match(output, /default CLI account/i);
	assert.match(output, /5-hour: \[#{8}-{12}\] 40%/);
	assert.match(output, /Weekly: \[#{16}-{4}\] 80%/);
	assert.doesNotMatch(output, /person@example\.com/);
	assert.deepEqual(execCalls.map((call) => [call.command, call.args]), [["/opt/homebrew/bin/agy", ["usage", "--json"]]]);
});

test("/agy usage failures stay generic and never print stderr secrets", async (t) => {
	const { deps } = stubDeps(t, {
		exec: async () => ({ stdout: "", stderr: "token=super-secret", code: 1, killed: false, truncated: false }),
	});
	const harness = makeCtx();
	await handleAgyCommand("usage", harness.ctx, deps);
	const failure = harness.notifications.at(-1);
	assert.equal(failure?.type, "error");
	assert.match(failure?.message ?? "", /agy usage failed \(exit code 1\)/);
	assert.match(failure?.message ?? "", /default CLI account/i);
	assert.match(failure?.message ?? "", /\/opt\/homebrew\/bin\/agy login\b/);
	assert.doesNotMatch(failure?.message ?? "", /super-secret|(?:^|\s)\/agy login\b/);

	const malformed = stubDeps(t, {
		exec: async () => ({ stdout: "{\"secret\":\"nope\"", stderr: "", code: 0, killed: false, truncated: false }),
	});
	await handleAgyCommand("usage", harness.ctx, malformed.deps);
	const parseFailure = harness.notifications.at(-1);
	assert.equal(parseFailure?.type, "error");
	assert.match(parseFailure?.message ?? "", /invalid JSON/);
	assert.doesNotMatch(parseFailure?.message ?? "", /nope/);
});

test("/agy login prints the exact safe invocation and never executes it", async (t) => {
	const { deps, execCalls } = stubDeps(t, {
		geminiDir: "/tmp/my agent/agy-native",
		resolveBinary: () => "/opt/homebrew/bin/agy",
	});
	const harness = makeCtx();
	await handleAgyCommand("login", harness.ctx, deps);
	const output = harness.notifications.at(-1)?.message ?? "";
	assert.ok(output.includes(loginInvocation("/opt/homebrew/bin/agy", "/tmp/my agent/agy-native")), output);
	assert.ok(output.includes("'/tmp/my agent/agy-native'"), output);
	assert.equal(execCalls.length, 0);
});

test("/agy doctor reports actual checks and honest failures", async (t) => {
	const { deps } = stubDeps(t, {
		config: { ...defaultConfig(), mcpTools: ["delegate"] },
		getProjectedMcpTools: () => ["delegate"],
		handle: stubHandle({
			probeAgentInfo: async () => INFO,
			probeAuth: async () => {},
			probeMcpServers: async () => ({ configured: true, tools: ["delegate"], ok: true }),
		}),
	});
	mkdirSync(join(deps.geminiDir, "config"), { recursive: true });
	mkdirSync(deps.cacheDir, { recursive: true });
	const scriptPath = join(deps.cacheDir, "pi-gate-hook.mjs");
	writeFileSync(scriptPath, "// hook\n");
	writeFileSync(
		join(deps.geminiDir, "config", "hooks.json"),
		JSON.stringify({ "pi-gate": { PreToolUse: [{ hooks: [{ command: `node ${scriptPath}` }] }] } }),
	);
	const harness = makeCtx();
	await handleAgyCommand("doctor", harness.ctx, deps);
	const output = harness.notifications.at(-1)?.message ?? "";
	assert.equal(harness.notifications.at(-1)?.type, "info");
	assert.match(output, /ok\s+Binary: \/opt\/homebrew\/bin\/agy/);
	assert.match(output, /ok\s+Version: 1\.6\.1/);
	assert.match(output, /ACP initialize: Antigravity ACP Server 1\.6\.1; resume=yes, fork=yes, list=yes, load=yes, systemPrompt\.append=yes; auth methods: oauth-personal/);
	assert.match(output, /ok\s+Auth: temporary session\/new succeeded/);
	assert.match(output, /ok\s+pi-gate hook: configured/);
	assert.match(output, /ok\s+MCP self-test: tools\/list returned delegate/);
	assert.match(output, /ok\s+ToS policy configuration/);
	assert.match(output, /Debug log: .*disabled/);
	assert.doesNotMatch(output, /fail\s/);

	const failing = stubDeps(t, {
		config: { ...defaultConfig(), mcpTools: ["delegate"] },
		handle: stubHandle({
			probeAuth: async () => {
				throw new Error("not signed in; run login");
			},
			probeMcpServers: async () => ({ configured: true, tools: [], ok: false, detail: "HTTP 500" }),
		}),
	});
	const failHarness = makeCtx();
	await handleAgyCommand("doctor", failHarness.ctx, failing.deps);
	const failOutput = failHarness.notifications.at(-1)?.message ?? "";
	assert.equal(failHarness.notifications.at(-1)?.type, "warning");
	assert.match(failOutput, /fail\s+Auth: temporary session\/new failed.*not signed in/);
	assert.match(failOutput, /fail\s+MCP self-test: HTTP 500/);
});

test("/agy doctor skips session probes while a live ACP prompt is running", async (t) => {
	const { transport, handle, send } = setupProvider(t);
	const { deps } = stubDeps(t, { config: { ...defaultConfig(), mcpTools: ["delegate"] }, handle });
	const harness = makeCtx({ idle: false });
	let started!: () => void;
	let release!: () => void;
	const promptStarted = new Promise<void>((resolve) => { started = resolve; });
	const gate = new Promise<void>((resolve) => { release = resolve; });
	transport.promptImpl = async (call) => {
		started();
		await gate;
		transport.emit(call.sessionId, { type: "agent_message_chunk", text: "done", messageId: "m1" });
		return { stopReason: "end_turn", usage: USAGE, messageId: "m1" };
	};
	const pending = send([user("wait", 1)]);
	try {
		assert.equal(await Promise.race([promptStarted.then(() => "started"), pending.then((reply) => reply.errorMessage ?? reply.stopReason)]), "started");
		await handleAgyCommand("doctor", harness.ctx, deps);
		const output = harness.notifications.at(-1)?.message ?? "";
		assert.match(output, /skip\s+Auth:.*turn is active/);
		assert.match(output, /skip\s+MCP self-test:.*turn is active/);
		assert.equal(transport.createdSessions.length, 1);
		assert.equal(transport.prompts.length, 1);
		assert.deepEqual(transport.closedSessions, []);
	} finally {
		release();
		await pending;
	}
	assert.equal((await pending).stopReason, "stop");
});

test("/agy mode is session-only by default and persists only with --save without losing config keys", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-agy-mode-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const configPath = join(dir, "agy-native.json");
	writeFileSync(configPath, JSON.stringify({ mcpTools: ["delegate"], permissions: "agy" }));
	const setModeCalls: Array<{ mode: string; signal?: AbortSignal }> = [];
	const { deps, config } = stubDeps(t, {
		configPath,
		config: { ...defaultConfig(), mcpTools: ["delegate"], permissions: "agy" },
		handle: stubHandle({
			getSessionStatus: () => ({ sessionId: "acp-live", mode: "default" }),
			setMode: async (mode, signal) => {
				setModeCalls.push({ mode, signal });
				return { sessionId: "acp-live", mode };
			},
		}),
	});
	const harness = makeCtx();
	await handleAgyCommand("mode", harness.ctx, deps);
	assert.match(harness.notifications.at(-1)?.message ?? "", /Current Agy mode: default/);

	await handleAgyCommand("mode plan", harness.ctx, deps);
	assert.deepEqual(setModeCalls.map((call) => call.mode), ["plan"]);
	assert.match(harness.notifications.at(-1)?.message ?? "", /Agy mode set to plan for session acp-live \(this session only/);
	assert.equal(config.agyMode, undefined);
	assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), { mcpTools: ["delegate"], permissions: "agy" });

	await handleAgyCommand("mode auto --save", harness.ctx, deps);
	assert.deepEqual(setModeCalls.map((call) => call.mode), ["plan", "auto"]);
	assert.match(harness.notifications.at(-1)?.message ?? "", /Agy mode set to auto for session acp-live \(saved as default\)/);
	assert.equal(config.agyMode, "auto");
	const saved = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
	assert.deepEqual(saved, { mcpTools: ["delegate"], permissions: "agy", agyMode: "auto" });

	await handleAgyCommand("mode yolo", harness.ctx, deps);
	assert.equal(harness.notifications.at(-1)?.type, "error");
	await handleAgyCommand("mode plan --bogus", harness.ctx, deps);
	assert.equal(harness.notifications.at(-1)?.type, "error");
	assert.equal(setModeCalls.length, 2);
});

test("/agy mode leaves defaults untouched on transport failure and refuses mid-turn mutations", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-agy-mode-fail-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const configPath = join(dir, "agy-native.json");
	writeFileSync(configPath, JSON.stringify({ mcpTools: ["delegate"] }));
	const { deps, config } = stubDeps(t, {
		configPath,
		handle: stubHandle({
			setMode: async () => {
				throw new Error("mode rejected");
			},
		}),
	});
	const harness = makeCtx();
	await handleAgyCommand("mode plan", harness.ctx, deps);
	assert.equal(harness.notifications.at(-1)?.type, "error");
	assert.match(harness.notifications.at(-1)?.message ?? "", /mode rejected/);
	assert.equal(config.agyMode, undefined);
	assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), { mcpTools: ["delegate"] });

	let modeCalls = 0;
	const busy = stubDeps(t, {
		handle: stubHandle({
			setMode: async (mode) => {
				modeCalls += 1;
				return { mode };
			},
			isTurnActive: () => true,
		}),
	});
	await handleAgyCommand("mode plan", makeCtx().ctx, busy.deps);
	assert.equal(modeCalls, 0);
	await handleAgyCommand("mode plan", makeCtx({ idle: false }).ctx, busy.deps);
	await handleAgyCommand("mode plan", makeCtx({ pending: true }).ctx, busy.deps);
	assert.equal(modeCalls, 0);
	assert.equal(busy.config.agyMode, undefined);
});

test("persistAgyMode creates the config file when absent", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-agy-mode-new-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const configPath = join(dir, "nested", "agy-native.json");
	persistAgyMode(configPath, "auto");
	assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), { agyMode: "auto" });
});

function setupCommandCli(t: TestContext) {
	const root = resolve(import.meta.dirname, "..");
	const dir = mkdtempSync(join(tmpdir(), "pi-agy-command-cli-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const fakeAgy = join(dir, "fake-agy");
	writeFileSync(fakeAgy, `#!/usr/bin/env node
const { createInterface } = require("node:readline");
if (process.argv[2] === "--version") {
	console.log("1.6.1");
} else if (process.argv[2] === "acp") {
	createInterface({ input: process.stdin }).on("line", (line) => {
		const { id, method, params } = JSON.parse(line);
		let result;
		if (method === "initialize") {
			result = { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { list: {} } } };
		} else if (method === "session/new") {
			result = { sessionId: "probe", configOptions: [] };
		} else if (method === "session/close") {
			result = {};
		} else if (method === "session/list" && params.cwd === process.cwd()) {
			result = { sessions: [
				{ sessionId: "s-1", cwd: process.cwd(), title: "First" },
				{ sessionId: "s-2", cwd: process.cwd(), title: "Second" },
				{ sessionId: "s-other", cwd: process.cwd() + "/other", title: "Other" },
			] };
		} else {
			process.exit(1);
		}
		console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
	});
} else {
	process.exit(1);
}
`, { mode: 0o755 });
	const agentDir = join(dir, "agent");
	mkdirSync(agentDir);
	const modelCalls = join(dir, "model-calls.jsonl");
	const run = (...args: string[]) => promisify(execFile)(join(root, "node_modules/.bin/pi"), [
		"--no-session", "--no-extensions", "--no-skills", "--no-context-files",
		"-e", join(root, "src/index.ts"), "-e", join(root, "test/fixtures/fake-model.ts"),
		"--model", "fake/model", ...args,
	], {
		cwd: dir,
		env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, FAKE_MODEL_TOOLS_OUT: modelCalls, PI_AGY_ACP_BIN: fakeAgy, PI_OFFLINE: "1" },
		timeout: 10_000,
	});
	return { run, root, agentDir, modelCalls };
}

test("/agy doctor checks the active Pi registry without sending a model request", async (t) => {
	const { run, agentDir, modelCalls } = setupCommandCli(t);
	const probe = join(agentDir, "router.mjs");
	writeFileSync(probe, `export default function (pi) {
		const stream = () => { throw new Error("Doctor must not stream a prompt"); };
		pi.registerProvider({ id: "offline", name: "Missing auth", baseUrl: "fake://",
			auth: { apiKey: { name: "test", check: async () => undefined, resolve: async () => undefined } },
			getModels: () => [{ id: "direct", name: "Direct", api: "offline", provider: "offline", baseUrl: "fake://",
				reasoning: false, input: ["text"], maxTokens: 100, contextWindow: 10000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }], stream, streamSimple: stream });
		pi.registerVirtualModel({ provider: "side", id: "router", name: "Router", thinkingLevels: ["off"],
			route: () => { throw new Error("Doctor must not route a prompt"); } });
	}`);
	for (const [sideRequestModel, expected] of [
		[undefined, /info\s+.*side.*not configured/i],
		["fake/model", /ok\s+.*fake\/model/i],
		["fake/absent", /fail\s+.*fake\/absent.*(?:registry|not found|unknown)/i],
		["side/router", /fail\s+.*side\/router.*virtual/i],
		["offline/direct", /(?:fail|warn)\s+.*offline\/direct.*(?:auth|credentials)/i],
	] as const) {
		writeFileSync(join(agentDir, "agy-native.json"), JSON.stringify({ sideRequestModel }));
		const pending = run("-e", probe, "-p", "/agy doctor");
		pending.child.stdin?.end();
		const { stderr } = await pending;
		assert.match(stderr, /ok\s+.*Pi session.*(?:initialized|ready|bound)/i);
		assert.match(stderr, expected);
		assert.equal(existsSync(modelCalls), false);
	}
});

test("headless /agy doctor reports permission readiness for the bound session and rejects an Agy side target", async (t) => {
	const { run, agentDir, modelCalls } = setupCommandCli(t);
	const ready = join(agentDir, "permission-ready.mjs");
	writeFileSync(ready, `export default function (pi) {
		pi.on("session_start", (_, ctx) => pi.events.emit("permissions:ready", { sessionId: ctx.sessionManager.getSessionId() }));
	}`);
	writeFileSync(join(agentDir, "agy-native.json"), JSON.stringify({ sideRequestModel: "agy-native/gemini-4-neon" }));
	for (const args of [[], ["-e", ready]]) {
		const pending = run(...args, "-p", "/agy doctor");
		pending.child.stdin?.end();
		const { stderr } = await pending;
		assert.match(stderr, args.length
			? /ok\s+.*Permissions:.*headless.*ready/i
			: /(?:fail|warn)\s+.*Permissions:.*headless.*not ready/i);
		assert.match(stderr, /fail\s+.*sideRequestModel.*agy-native/i);
		assert.doesNotMatch(stderr, /info\s+.*sideRequestModel.*not configured/i);
	}
	assert.equal(existsSync(modelCalls), false);
});

test("pi -p '/agy sessions' displays cwd sessions without a model call", async (t) => {
	const { run, modelCalls } = setupCommandCli(t);
	const pending = run("-p", "/agy sessions");
	pending.child.stdin?.end();
	const { stdout, stderr } = await pending;
	assert.equal(stdout, "");
	assert.match(stderr, /First \[s-1\]/);
	assert.match(stderr, /Second \[s-2\]/);
	assert.doesNotMatch(stderr, /s-other|Loaded Antigravity session|Could not load/);
	assert.match(stderr, /Run \/agy sessions in interactive mode to load one/);
	assert.equal(existsSync(modelCalls), false);
});

test("pi --mode json '/agy help' keeps diagnostics off the event stream and out of model history", async (t) => {
	const { run, modelCalls } = setupCommandCli(t);
	const pending = run("--mode", "json", "/agy help");
	pending.child.stdin?.end();
	const { stdout, stderr } = await pending;
	const records = stdout.trim().split("\n").map((line) => JSON.parse(line));
	assert.equal(records[0]?.type, "session");
	assert.ok(records.every((record) => !/^(message_|agent_|entry_appended)/.test(record.type)), stdout);
	assert.equal(existsSync(modelCalls), false);
	assert.match(stderr, /Usage: \/agy <command>/);
	assert.match(stderr, /usage\s+.*default CLI account/i);
});

test("RPC /agy status notifies the client and only reports active MCP matches", async (t) => {
	const { run, root, agentDir, modelCalls } = setupCommandCli(t);
	writeFileSync(join(agentDir, "agy-native.json"), JSON.stringify({ mcpTools: ["diagnostic_*"] }));
	const pending = run("--mode", "rpc", "-e", join(root, "test/fixtures/diagnostic-tools.ts"));
	const lines = createInterface({ input: pending.child.stdout! });
	lines.on("line", (line) => {
		if (line.includes('"id":"status"')) pending.child.stdin?.end();
	});
	pending.child.stdin?.write(JSON.stringify({ id: "status", type: "prompt", message: "/agy status" }) + "\n");
	const { stdout, stderr } = await pending;
	const records = stdout.trim().split("\n").map((line) => JSON.parse(line));
	assert.ok(records.some((record) => record.id === "status" && record.success && record.data?.disposition === "handled"), stdout);
	const notice = records.find((record) => record.type === "extension_ui_request" && record.method === "notify");
	assert.equal(notice?.notifyType, "info", stdout);
	assert.match(notice?.message ?? "", /^Projected MCP tools: diagnostic_active$/m);
	assert.doesNotMatch(stderr, /Projected MCP tools/);
	assert.equal(existsSync(modelCalls), false);
});

test("/agy sessions loads only after explicit choice into an empty idle branch", async (t) => {
	const appended: Array<{ customType: string; data?: unknown }> = [];
	const loaded: string[] = [];
	const { deps } = stubDeps(t, {
		handle: stubHandle({
			listSessions: async () => [{ sessionId: "s-old", cwd: "/work", title: "Old chat" }],
			loadSession: async (sessionId) => {
				loaded.push(sessionId);
				return { sessionId, mode: "plan" };
			},
		}),
		appendEntry: (customType, data) => appended.push({ customType, data }),
	});
	const cancelHarness = makeCtx();
	await handleAgyCommand("sessions", cancelHarness.ctx, deps);
	assert.equal(cancelHarness.selectCalls.length, 1);
	assert.equal(loaded.length, 0);
	assert.equal(appended.length, 0);

	const first = makeCtx();
	first.setSelectResult("Old chat [s-old]");
	await handleAgyCommand("sessions", first.ctx, deps);
	assert.deepEqual(loaded, ["s-old"]);
	assert.deepEqual(appended, [{
		customType: LOADED_SESSION_ENTRY_TYPE,
		data: { acpSessionId: "s-old", timestamp: LOADED_SESSION_MARK_TIMESTAMP },
	}]);
	assert.match(first.notifications.at(-1)?.message ?? "", /Loaded Antigravity session s-old \(mode plan\)/);

	const nonEmpty = makeCtx({ entries: [{ type: "message", message: user("old", 1) }] });
	await handleAgyCommand("sessions", nonEmpty.ctx, deps);
	assert.equal(nonEmpty.selectCalls.length, 0);
	assert.match(nonEmpty.notifications.at(-1)?.message ?? "", /fresh empty Pi branch/);

	const busy = makeCtx({ idle: false });
	await handleAgyCommand("sessions", busy.ctx, deps);
	assert.equal(busy.selectCalls.length, 0);
	assert.equal(loaded.length, 1);
});

test("/agy sessions does not append a loaded marker when session/load fails", async (t) => {
	const appended: unknown[] = [];
	const { deps } = stubDeps(t, {
		handle: stubHandle({
			listSessions: async () => [{ sessionId: "s-bad", cwd: "/work", title: "Broken" }],
			loadSession: async () => {
				throw new Error("load rejected");
			},
		}),
		appendEntry: (customType, data) => appended.push({ customType, data }),
	});
	const harness = makeCtx({ selectResult: "Broken [s-bad]" });
	await handleAgyCommand("sessions", harness.ctx, deps);
	assert.equal(appended.length, 0);
	assert.equal(harness.notifications.at(-1)?.type, "error");
	assert.match(harness.notifications.at(-1)?.message ?? "", /load rejected/);
});

test("real provider mode changes use the bound ACP session and survive the next turn", async (t) => {
	const { transport, handle, send } = setupProvider(t);
	const first = await send([user("hello", 1)]);
	assert.equal(first.stopReason, "stop");
	assert.equal(transport.createdSessions.length, 1);
	const sessionId = handle.getSessionStatus().sessionId!;
	assert.ok(sessionId.length > 0);

	const changed = await handle.setMode("plan");
	assert.deepEqual(changed, { sessionId, mode: "plan" });
	assert.deepEqual(transport.setModeCalls, [{ sessionId, modeId: "plan" }]);
	assert.equal(handle.getSessionStatus().mode, "plan");

	const second = await send([user("hello", 1), first, user("again", first.timestamp + 1)]);
	assert.equal(second.stopReason, "stop");
	assert.equal(transport.createdSessions.length, 1);
	assert.equal(transport.prompts.length, 2);
	assert.equal(transport.prompts[1]?.sessionId, sessionId);
	assert.equal(transport.setModeCalls.length, 1);
});

test("real provider mode failure leaves the bound session usable and rejects mid-turn mutation", async (t) => {
	const { transport, handle, send } = setupProvider(t);
	const first = await send([user("hello", 1)]);
	const sessionId = handle.getSessionStatus().sessionId!;
	transport.setModeImpl = async () => {
		throw new Error("mode rejected by Agy");
	};
	await assert.rejects(handle.setMode("auto"), /mode rejected by Agy/);
	assert.equal(handle.getSessionStatus().mode, "default");
	assert.equal(handle.getSessionStatus().sessionId, sessionId);
	const second = await send([user("hello", 1), first, user("again", first.timestamp + 1)]);
	assert.equal(second.stopReason, "stop");
	assert.equal(transport.createdSessions.length, 1);

	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const active = setupProvider(t);
	active.transport.promptImpl = async (call) => {
		await gate;
		active.transport.emit(call.sessionId, { type: "agent_message_chunk", text: "done", messageId: "m2" });
		return { stopReason: "end_turn", usage: USAGE, messageId: "m2" };
	};
	const pending = active.send([user("wait", 1)]);
	await setImmediate();
	assert.equal(active.handle.isTurnActive(), true);
	await assert.rejects(active.handle.setMode("plan"), /turn is active/);
	await assert.rejects(active.handle.loadSession("old", { cwd: "/work" }), /turn is active/);
	assert.equal(active.transport.setModeCalls.length, 0);
	assert.equal(active.transport.loadedSessions.length, 0);
	release();
	const finished = await pending;
	assert.equal(finished.stopReason, "stop");
	assert.equal(active.handle.isTurnActive(), false);
});

test("session/list is scoped to cwd and session/load persists into the next prompt without session/new or replay", async (t) => {
	let view = {
		branchMark: undefined as { acpSessionId: string; timestamp: number } | undefined,
		incompatibleReason: undefined as string | undefined,
		latestTimestamp: (_id: string): number | undefined => undefined,
		retired: new Set<string>(),
	};
	const { transport, handle, send } = setupProvider(t, { getSessionView: () => view });
	transport.listImpl = async () => [
		{ sessionId: "s-work", cwd: "/work", title: "Work" },
		{ sessionId: "s-other", cwd: "/other", title: "Other" },
		{ sessionId: "s-no-cwd", title: "No cwd" },
	];
	const listed = await handle.listSessions({ cwd: "/work" });
	assert.deepEqual(listed.map((session) => session.sessionId), ["s-work"]);
	assert.deepEqual(transport.listCalls.map((call) => call.cwd), ["/work"]);

	await handle.setMode("accept-edits");
	const loaded = await handle.loadSession("s-work", { cwd: "/work" });
	assert.deepEqual(loaded, { sessionId: "s-work", mode: "accept-edits" });
	assert.equal(transport.loadedSessions.length, 1);
	assert.equal(transport.loadedSessions[0]?.sessionId, "s-work");
	assert.equal(transport.loadedSessions[0]?.cwd, "/work");
	assert.deepEqual(transport.setModeCalls, [{ sessionId: "s-work", modeId: "accept-edits" }]);
	assert.equal(handle.getSessionStatus().sessionId, "s-work");
	assert.equal(handle.getSessionStatus().mode, "accept-edits");

	view = {
		branchMark: { acpSessionId: "s-work", timestamp: LOADED_SESSION_MARK_TIMESTAMP },
		incompatibleReason: undefined,
		latestTimestamp: (id) => (id === "s-work" ? LOADED_SESSION_MARK_TIMESTAMP : undefined),
		retired: new Set(),
	};
	const reply = await send([user("continue", 1000)]);
	assert.equal(reply.stopReason, "stop");
	assert.equal(transport.createdSessions.length, 0);
	assert.equal(transport.resumedSessions.length, 0);
	assert.equal(transport.prompts.length, 1);
	assert.equal(transport.prompts[0]?.sessionId, "s-work");
	assert.deepEqual(transport.prompts[0]?.prompt, [{ type: "text", text: "continue" }]);
	assert.equal(reply.responseId, "agy:s-work@m1");
	assert.equal(handle.getSessionStatus().mode, "accept-edits");
});

test("/agy sessions load persists a branch marker that continues the next prompt and hands off intervening foreign answers", async (t) => {
	let view = {
		branchMark: undefined as { acpSessionId: string; timestamp: number } | undefined,
		incompatibleReason: undefined as string | undefined,
		latestTimestamp: (_id: string): number | undefined => undefined,
		retired: new Set<string>(),
	};
	const { transport, handle, send } = setupProvider(t, { getSessionView: () => view });
	transport.listImpl = async () => [{ sessionId: "s-loaded", cwd: "/work", title: "Loaded" }];
	const entries: Array<{ type: string; message?: unknown; customType?: string; data?: unknown }> = [];
	const harness = makeCtx({ entries, selectResult: "Loaded [s-loaded]" });
	const { deps } = stubDeps(t, {
		handle,
		appendEntry: (customType, data) => entries.push({ type: "custom", customType, data }),
	});
	await handleAgyCommand("sessions", harness.ctx, deps);
	assert.equal(entries.length, 1);
	const marks = agyEntryMarks(entries);
	assert.deepEqual(marks, [{ acpSessionId: "s-loaded", timestamp: LOADED_SESSION_MARK_TIMESTAMP }]);
	view = {
		branchMark: marks.at(-1),
		incompatibleReason: undefined,
		latestTimestamp: (id) => (marks.some((mark) => mark.acpSessionId === id) ? LOADED_SESSION_MARK_TIMESTAMP : undefined),
		retired: retiredAgySessions(entries),
	};

	const reply = await send([user("next prompt", 0)]);
	assert.equal(reply.stopReason, "stop");
	assert.equal(transport.createdSessions.length, 0);
	assert.deepEqual(transport.prompts[0]?.prompt, [{ type: "text", text: "next prompt" }]);
	assert.equal(reply.responseId, "agy:s-loaded@m1");

	const foreign: AssistantMessage = {
		role: "assistant",
		content: [{ type: "text", text: "other model" }],
		api: "other",
		provider: "other",
		model: "other-model",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop",
		timestamp: 3000,
	};
	const continued = await send([user("next prompt", 0), foreign, user("after", 3001)]);
	assert.equal(continued.stopReason, "stop");
	assert.equal(transport.createdSessions.length, 0);
	assert.equal(transport.prompts.length, 2);
	assert.equal(transport.prompts[1]?.sessionId, "s-loaded");
	assert.match(transport.prompts[1]?.prompt[0]?.type === "text" ? transport.prompts[1].prompt[0].text : "", /<chat-history-summary>[\s\S]*other model[\s\S]*<\/chat-history-summary>/);
	assert.equal(transport.prompts[1]?.prompt[1]?.type === "text" ? transport.prompts[1].prompt[1].text : "", "after");

	const forkEntries = [
		...entries,
		{ type: "custom", customType: RETIRED_SESSION_ENTRY_TYPE, data: { acpSessionIds: ["s-loaded"] } },
	];
	assert.deepEqual([...retiredAgySessions(forkEntries)], ["s-loaded"]);
});

test("loading a session applies the mode and keeps idle release scheduled without resetting on mode changes", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const transport = new FakeTransport();
	const sessions = new SessionManager(
		{ geminiDir: "/tmp/agy", agyMode: "plan", idleReleaseMs: 100 },
		async () => transport,
	);
	t.after(() => sessions.dispose());
	const loaded = await sessions.loadSession("s-idle", { cwd: "/work" });
	assert.deepEqual(loaded, { sessionId: "s-idle", mode: "plan" });
	assert.deepEqual(transport.setModeCalls, [{ sessionId: "s-idle", modeId: "plan" }]);

	t.mock.timers.tick(50);
	await sessions.changeMode("auto");
	assert.deepEqual(transport.setModeCalls, [
		{ sessionId: "s-idle", modeId: "plan" },
		{ sessionId: "s-idle", modeId: "auto" },
	]);
	t.mock.timers.tick(49);
	await setImmediate();
	assert.deepEqual(transport.disposed, []);
	t.mock.timers.tick(1);
	await setImmediate();
	assert.deepEqual(transport.closedSessions, ["s-idle"]);
	assert.deepEqual(transport.disposed, [transport]);
});

test("/agy usage prefers Pi ACP profile /usage when advertised and falls back to CLI when unavailable", async (t) => {
	const execCalls: string[][] = [];
	const { deps } = stubDeps(t, {
		handle: stubHandle({
			queryUsage: async () => ({ text: "### Quota\n- Gemini: 99%", sessionId: "acp-1" }),
		}),
		exec: async (_command, args) => {
			execCalls.push(args);
			return { stdout: "", stderr: "", code: 1, killed: false, truncated: false };
		},
	});
	const harness = makeCtx();
	await handleAgyCommand("usage", harness.ctx, deps);
	const output = harness.notifications.at(-1)?.message ?? "";
	assert.match(output, /Pi's ACP profile, session acp-1/);
	assert.match(output, /Gemini: 99%/);
	assert.equal(execCalls.length, 0);

	// Provider-level ACP /usage: sends /usage only when advertised in available_commands_update.
	const { transport, handle } = setupProvider(t);
	let advertised = false;
	const origCreate = transport.createSession.bind(transport);
	transport.createSession = async (options) => {
		const created = await origCreate(options);
		if (advertised) {
			transport.availableCommandsMap.set(created.sessionId, [{ name: "usage", description: "Show usage" }]);
		}
		return created;
	};
	transport.promptImpl = async (call) => {
		transport.emit(call.sessionId, { type: "agent_message_chunk", text: "### Quota\n- Live ACP 100%" });
		return { stopReason: "end_turn", usage: undefined };
	};

	// Without advertisement, never sends /usage prompt.
	assert.equal(await handle.queryUsage?.(), undefined);
	assert.equal(transport.prompts.length, 0);

	// With advertisement, sends /usage and returns the streamed ACP text.
	advertised = true;
	const liveUsage = await handle.queryUsage?.();
	assert.deepEqual(liveUsage, { text: "### Quota\n- Live ACP 100%" });
	assert.deepEqual(transport.prompts.map((p) => p.prompt), [[{ type: "text", text: "/usage" }]]);
});

test("parseUsageJson parses agy 1.6.1 command.data.groups envelope", () => {
	const parsed = parseUsageJson(JSON.stringify({
		status: "SUCCESS",
		command: {
			name: "usage",
			data: {
				groups: [
					{
						name: "Gemini Models",
						buckets: [
							{ id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.99 },
							{ id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 1 },
						],
					},
				],
			},
		},
	}));
	assert.equal(parsed.groups.length, 1);
	assert.equal(parsed.groups[0]?.name, "Gemini Models");
	assert.equal(parsed.groups[0]?.buckets.length, 2);
});

test("/agy restart, tab completion, config warnings, and binary-update notices work cleanly", async (t) => {
	let restarts = 0;
	const { deps } = stubDeps(t, {
		configWarnings: ["Ignoring invalid agyMode \"yolo\""],
		handle: stubHandle({
			getSessionStatus: () => ({ sessionId: "acp-1", mode: "default", binaryUpdated: true }),
			restart: async () => { restarts += 1; },
		}),
	});
	const harness = makeCtx();
	await handleAgyCommand("status", harness.ctx, deps);
	assert.match(harness.notifications.at(-1)?.message ?? "", /updated on disk.*\/agy restart/i);

	await handleAgyCommand("doctor", harness.ctx, deps);
	const doctorOut = harness.notifications.at(-1)?.message ?? "";
	assert.match(doctorOut, /warn\s+Config: Ignoring invalid agyMode/i);
	assert.match(doctorOut, /warn\s+Worker: .*updated on disk.*\/agy restart/i);

	await handleAgyCommand("restart", harness.ctx, deps);
	assert.equal(restarts, 1);
	assert.match(harness.notifications.at(-1)?.message ?? "", /restarted|disposed/i);

	let registered: Parameters<ExtensionAPI["registerCommand"]>[1] | undefined;
	registerAgyCommands({
		registerCommand: (_name, options) => { registered = options; },
	}, deps);
	assert.ok(registered?.getArgumentCompletions, "expected tab completions");
	const subCompletions = (await registered.getArgumentCompletions!("re"))?.map((item) => item.value) ?? [];
	assert.deepEqual(subCompletions, ["restart"]);
	const modeCompletions = (await registered.getArgumentCompletions!("mode p"))?.map((item) => item.value) ?? [];
	assert.deepEqual(modeCompletions, ["mode plan"]);
	const saveCompletions = (await registered.getArgumentCompletions!("mode plan --"))?.map((item) => item.value) ?? [];
	assert.deepEqual(saveCompletions, ["mode plan --save"]);
});

test("/agy sessions with replayed history notifies via withSession and places loaded mark after messages", async (t) => {
	const { transport, handle } = setupProvider(t);
	transport.listImpl = async () => [{ sessionId: "s-replayed", cwd: "/work", title: "Replayed Chat" }];
	transport.loadImpl = async ({ sessionId }) => {
		transport.emit(sessionId, { type: "user_message_chunk", text: "Old question" });
		transport.emit(sessionId, { type: "agent_message_chunk", text: "Old answer", messageId: "m-9" });
		transport.emit(sessionId, { type: "user_message_chunk", text: "Trailing user turn" });
		return { sessionId, config: { model: undefined, thoughtLevel: undefined, availableModelVariants: [] } };
	};
	const setupEntries: Array<{ type: string; data?: unknown; message?: unknown; name?: string }> = [];
	const oldCtxNotices: string[] = [];
	const nextCtxNotices: string[] = [];
	let sessionReplaced = false;

	const harness = makeCtx({ selectResult: "Replayed Chat [s-replayed]" });
	(harness.ctx.ui as { notify: (msg: string) => void }).notify = (msg: string) => {
		if (sessionReplaced) throw new Error("stale ctx.ui.notify called after newSession");
		oldCtxNotices.push(msg);
	};
	(harness.ctx as unknown as Record<string, unknown>).newSession = async (opts: {
		setup?: (sm: {
			appendSessionInfo: (name: string) => void;
			appendMessage: (msg: unknown) => void;
			appendCustomEntry: (customType: string, data: unknown) => void;
		}) => Promise<void>;
		withSession?: (nextCtx: unknown) => Promise<void>;
	}) => {
		await opts.setup?.({
			appendSessionInfo: (name) => setupEntries.push({ type: "session_info", name }),
			appendMessage: (message) => setupEntries.push({ type: "message", message }),
			appendCustomEntry: (customType, data) => setupEntries.push({ type: "custom", data: { customType, ...(data as object) } }),
		});
		sessionReplaced = true;
		await opts.withSession?.({
			hasUI: true,
			ui: { notify: (msg: string) => nextCtxNotices.push(msg) },
		});
		return { cancelled: false };
	};

	const { deps } = stubDeps(t, { handle });
	await handleAgyCommand("sessions", harness.ctx, deps);
	assert.deepEqual(oldCtxNotices, []);
	assert.equal(nextCtxNotices.length, 1);
	assert.match(nextCtxNotices[0]!, /Loaded Antigravity session s-replayed \(3 replayed messages\)/);

	// LOADED_SESSION_ENTRY_TYPE is placed AFTER all replayed messages with timestamp >= trailing user message.
	const lastEntry = setupEntries.at(-1);
	assert.equal(lastEntry?.type, "custom");
	const markData = lastEntry?.data as { customType: string; acpSessionId: string; timestamp: number; messageId?: string };
	assert.equal(markData.customType, LOADED_SESSION_ENTRY_TYPE);
	assert.equal(markData.acpSessionId, "s-replayed");
	const messageEntries = setupEntries.filter((e) => e.type === "message");
	assert.equal(messageEntries.length, 3);
	const trailingUserTs = (messageEntries.at(-1)?.message as { timestamp: number }).timestamp;
	assert.ok(markData.timestamp >= trailingUserTs, "mark timestamp must be >= trailing replayed user timestamp");
	assert.equal(markData.messageId, undefined, "trailing user turn has no assistant messageId");
});

test("/agy compact runs explicit ACP compaction and cancelled /agy sessions reconciles boundSession", async (t) => {
	let compacted = 0;
	let reconciled = 0;
	let sawCommandCtx = false;
	const appended: Array<{ customType: string; data: unknown }> = [];
	const compactedEvents: unknown[] = [];
	const { deps } = stubDeps(t, {
		appendEntry: (customType, data) => appended.push({ customType, data }),
		onCompacted: (event) => compactedEvents.push(event),
		getLastContextUsed: () => 134_000,
		onCommandContext: () => {
			sawCommandCtx = true;
		},
		handle: stubHandle({
			compactSession: async () => {
				compacted += 1;
				return {
					status: "compacted",
					sessionId: "s-compact",
					summary: "Checkpoint created.",
					contextUsage: { used: 14_200, size: 1_048_576 },
					durationMs: 2_300,
				};
			},
			reconcileBoundSession: () => {
				reconciled += 1;
			},
			listSessions: async () => [{ sessionId: "s-cancel", cwd: "/work", title: "Cancelled" }],
			loadSession: async (sessionId) => ({
				sessionId,
				replayUpdates: [{ type: "user_message_chunk", text: "Hi" }],
			}),
		}),
	});
	const harness = makeCtx({ selectResult: "Cancelled [s-cancel]" });
	await handleAgyCommand("compact", harness.ctx, deps);
	assert.equal(sawCommandCtx, true);
	assert.equal(compacted, 1);
	assert.match(
		harness.notifications.at(-1)?.message ?? "",
		/Antigravity session compacted \(context 134k → 14\.2k · took 2\.3s\):\nCheckpoint created\./,
	);
	assert.equal(appended.at(-1)?.customType, COMPACTED_SESSION_ENTRY_TYPE);
	assert.deepEqual(compactedEvents, [
		{ sessionId: "s-compact", contextUsage: { used: 14_200, size: 1_048_576 }, durationMs: 2_300 },
	]);

	(harness.ctx as unknown as Record<string, unknown>).newSession = async () => ({ cancelled: true });
	await handleAgyCommand("sessions", harness.ctx, deps);
	assert.equal(reconciled, 1);
	assert.match(harness.notifications.at(-1)?.message ?? "", /cancelled/i);
});

test("/agy compact mounts TUI loader with phase updates, Esc cancel, silent CHECKPOINT success, and RPC status fallback", async (t) => {
	// 1) TUI loader with phase updates, durable card rendering (no duplicate notify), and silent CHECKPOINT success.
	const renderedFrames: string[][] = [];
	const appended: Array<{ customType: string; data: unknown }> = [];
	const compactedEvents: unknown[] = [];
	let releaseCompact!: () => void;
	let sawBlockedOption: unknown;
	const { deps } = stubDeps(t, {
		appendEntry: (customType, data) => appended.push({ customType, data }),
		onCompacted: (event) => compactedEvents.push(event),
		rendersCompactionCard: true,
		handle: stubHandle({
			compactSession: async (options) => {
				options?.onPhase?.("resuming");
				await setImmediate();
				options?.onPhase?.("compacting");
				await new Promise<void>((resolve) => {
					releaseCompact = resolve;
				});
				return { status: "compacted", sessionId: "s-silent", durationMs: 4_500 };
			},
		}),
	});
	const harness = makeCtx();
	let activeComponent: { render(w: number): string[]; handleInput?(d: string): void; dispose?(): void } | undefined;
	(harness.ctx.ui as unknown as Record<string, unknown>).custom = async (
		factory: (tui: any, theme: any, kb: any, done: (v: unknown) => void) => any,
		options?: { blocked?: unknown },
	) => {
		sawBlockedOption = options?.blocked;
		return await new Promise((resolve) => {
			const tui = {
				requestRender: () => {
					if (activeComponent) renderedFrames.push(activeComponent.render(70));
				},
			};
			const theme = { fg: (_c: string, s: string) => s };
			const keybindings = {
				getKeys: () => ["esc"],
				matches: (data: string, id: string) => id === "tui.select.cancel" && data === "\x1b",
			};
			activeComponent = factory(tui, theme, keybindings, (value) => {
				activeComponent?.dispose?.();
				activeComponent = undefined;
				resolve(value);
			});
			renderedFrames.push(activeComponent!.render(70));
		});
	};

	const pending = handleAgyCommand("compact", harness.ctx, deps);
	while (!releaseCompact) await setImmediate();
	assert.equal(sawBlockedOption, undefined, "loader must not set blocked program status");
	assert.ok(renderedFrames.some((frame) => frame.join("\n").includes("Resuming Antigravity session")));
	assert.ok(renderedFrames.some((frame) => frame.join("\n").includes("Compacting Antigravity session")));
	assert.ok(renderedFrames.some((frame) => frame.join("\n").includes("esc to cancel")));
	releaseCompact();
	await pending;
	assert.equal(appended.length, 1);
	assert.equal(appended[0]?.customType, COMPACTED_SESSION_ENTRY_TYPE);
	assert.equal(compactedEvents.length, 1);
	assert.deepEqual(harness.notifications, [], "TUI with compaction card renderer should not emit duplicate status notice");

	// 2) Esc inside TUI loader aborts compactSession signal and skips entry/event.
	let abortedSignal: AbortSignal | undefined;
	const { deps: cancelDeps } = stubDeps(t, {
		appendEntry: (customType, data) => appended.push({ customType, data }),
		onCompacted: (event) => compactedEvents.push(event),
		handle: stubHandle({
			compactSession: async (options) => {
				abortedSignal = options?.signal;
				return await new Promise((resolve) => {
					options?.signal?.addEventListener("abort", () => resolve({ status: "cancelled" }), { once: true });
				});
			},
		}),
	});
	const cancelHarness = makeCtx();
	let cancelComp: { handleInput?(d: string): void; dispose?(): void } | undefined;
	(cancelHarness.ctx.ui as unknown as Record<string, unknown>).custom = async (
		factory: (tui: any, theme: any, kb: any, done: (v: unknown) => void) => any,
	) =>
		await new Promise((resolve) => {
			const keybindings = {
				getKeys: () => ["esc"],
				matches: (data: string, id: string) => id === "tui.select.cancel" && data === "\x1b",
			};
			cancelComp = factory({ requestRender() {} }, { fg: (_c: string, s: string) => s }, keybindings, (value) => {
				cancelComp?.dispose?.();
				resolve(value);
			});
		});
	const cancelPromise = handleAgyCommand("compact", cancelHarness.ctx, cancelDeps);
	while (!abortedSignal) await setImmediate();
	cancelComp!.handleInput!("\x1b");
	await cancelPromise;
	assert.equal(abortedSignal.aborted, true);
	assert.equal(appended.length, 1);
	assert.equal(compactedEvents.length, 1);
	assert.match(cancelHarness.notifications.at(-1)?.message ?? "", /Compaction cancelled\. Conversation was not compacted\./);

	// 3) Reject extra args on /agy compact instead of silently dropping them.
	let compactCalled = false;
	const { deps: argsDeps } = stubDeps(t, {
		handle: stubHandle({
			compactSession: async () => {
				compactCalled = true;
				return { status: "compacted", sessionId: "s", durationMs: 1 };
			},
		}),
	});
	const argsHarness = makeCtx();
	await handleAgyCommand("compact keep GPU notes", argsHarness.ctx, argsDeps);
	assert.equal(compactCalled, false);
	assert.equal(argsHarness.notifications.at(-1)?.type, "error");
	assert.match(argsHarness.notifications.at(-1)?.message ?? "", /takes no arguments/i);

	// 4) RPC mode sets and clears transient setStatus, emits progress + completion notices (`from 312k`),
	// and strips non-decreasing contextUsage (summarizer call total >= tokensBefore).
	const statuses: Array<{ key: string; text: string | undefined }> = [];
	const rpcEntries: Array<{ customType: string; data: unknown }> = [];
	const rpcCompacted: unknown[] = [];
	const { deps: rpcDeps } = stubDeps(t, {
		rendersCompactionCard: true,
		getLastContextUsed: () => 312_022,
		appendEntry: (customType, data) => rpcEntries.push({ customType, data }),
		onCompacted: (event) => rpcCompacted.push(event),
		handle: stubHandle({
			compactSession: async () => ({
				status: "compacted",
				sessionId: "s-rpc",
				contextUsage: { used: 316_394, size: 1_048_576 },
				durationMs: 26_800,
			}),
		}),
	});
	const rpcHarness = makeCtx();
	(rpcHarness.ctx as unknown as Record<string, unknown>).mode = "rpc";
	(rpcHarness.ctx.ui as unknown as Record<string, unknown>).setStatus = (key: string, text: string | undefined) =>
		statuses.push({ key, text });
	await handleAgyCommand("compact", rpcHarness.ctx, rpcDeps);
	assert.deepEqual(statuses, [
		{ key: "agy-compact", text: "Compacting Antigravity session…" },
		{ key: "agy-compact", text: undefined },
	]);
	assert.match(rpcHarness.notifications[0]?.message ?? "", /Compacting Antigravity session/);
	assert.match(rpcHarness.notifications.at(-1)?.message ?? "", /Antigravity session compacted \(from 312k · took 27s\)\./);
	assert.equal((rpcEntries[0]?.data as { contextAfter?: unknown }).contextAfter, undefined);
	assert.deepEqual(rpcCompacted, [{ sessionId: "s-rpc", durationMs: 26_800 }]);

	// 5) /agy run and /agy btw support Esc cancel via TUI loader, and registerAgyCommands advertises compact.
	let runSignal: AbortSignal | undefined;
	let btwSignal: AbortSignal | undefined;
	const { deps: loaderDeps } = stubDeps(t, {
		handle: stubHandle({
			runAgyCommand: async (_cmd, signal) => {
				runSignal = signal;
				return await new Promise((_resolve, reject) => {
					signal?.addEventListener("abort", () => reject(new Error("Request was aborted")), { once: true });
				});
			},
			askBtw: async (_q, signal) => {
				btwSignal = signal;
				return await new Promise((_resolve, reject) => {
					signal?.addEventListener("abort", () => reject(new Error("Request was aborted")), { once: true });
				});
			},
		}),
	});
	const loaderHarness = makeCtx();
	let loaderComp: { handleInput?(d: string): void; dispose?(): void } | undefined;
	(loaderHarness.ctx.ui as unknown as Record<string, unknown>).custom = async (
		factory: (tui: any, theme: any, kb: any, done: (v: unknown) => void) => any,
	) =>
		await new Promise((resolve) => {
			const keybindings = {
				getKeys: () => ["esc"],
				matches: (data: string, id: string) => id === "tui.select.cancel" && data === "\x1b",
			};
			loaderComp = factory({ requestRender() {} }, { fg: (_c: string, s: string) => s }, keybindings, (value) => {
				loaderComp?.dispose?.();
				resolve(value);
			});
		});
	const runPending = handleAgyCommand("run /usage", loaderHarness.ctx, loaderDeps);
	while (!runSignal) await setImmediate();
	loaderComp!.handleInput!("\x1b");
	await runPending;
	assert.equal(runSignal.aborted, true);
	assert.match(loaderHarness.notifications.at(-1)?.message ?? "", /Cancelled \/usage/);

	const btwPending = handleAgyCommand("btw quick check", loaderHarness.ctx, loaderDeps);
	while (!btwSignal) await setImmediate();
	loaderComp!.handleInput!("\x1b");
	await btwPending;
	assert.equal(btwSignal.aborted, true);
	assert.match(loaderHarness.notifications.at(-1)?.message ?? "", /\/agy btw was cancelled/);

	let registeredDescription = "";
	registerAgyCommands(
		{
			registerCommand: (_name, opts) => {
				registeredDescription = opts.description ?? "";
			},
		},
		loaderDeps,
	);
	assert.match(registeredDescription, /\bcompact\b/);
});

test("/agy bg and /agy tasks list running and recent ACP tasks and dispatch check/stop actions", async (t) => {
	// 1) Empty state
	const { deps: emptyDeps } = stubDeps(t, {
		getActivitySnapshot: () => ({ running: [], recent: [] }),
	});
	const emptyCtx = makeCtx();
	await handleAgyCommand("bg", emptyCtx.ctx, emptyDeps);
	assert.match(emptyCtx.notifications.at(-1)?.message ?? "", /No active or recent Antigravity background tasks/i);

	// 2) Headless (!hasUI) listing of running + recent tasks via /agy tasks alias
	const snapshot = {
		running: [
			{
				id: "tool:cmd-1",
				kind: "task" as const,
				title: "npm run test:e2e",
				command: "npm run test:e2e",
				status: "running",
				startedAt: Date.now() - 12_000,
				lastOutputLine: "14/20 specs passed",
			},
		],
		recent: [
			{
				id: "tool:cmd-0",
				kind: "task" as const,
				title: "pnpm build",
				command: "pnpm build",
				status: "completed",
				startedAt: Date.now() - 60_000,
				endedAt: Date.now() - 50_000,
				exitCode: 0,
				lastOutputLine: "Build succeeded",
			},
		],
	};
	const dispatched: string[] = [];
	const { deps } = stubDeps(t, {
		getActivitySnapshot: () => snapshot,
		dispatchTaskPrompt: (prompt: string) => {
			dispatched.push(prompt);
		},
	});
	const headless = makeCtx({ hasUI: false });
	const stderrWrites: string[] = [];
	t.mock.method(process.stderr, "write", (chunk: string | Uint8Array) => {
		stderrWrites.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
		return true;
	});
	await handleAgyCommand("tasks", headless.ctx, deps);
	const headlessMsg = stderrWrites.join("");
	assert.match(headlessMsg, /npm run test:e2e/);
	assert.match(headlessMsg, /14\/20 specs passed/);
	assert.match(headlessMsg, /pnpm build/);

	// 3) Interactive selection: pick running task -> Stop -> confirm -> dispatches prompt
	const interactive = makeCtx({ hasUI: true });
	const selectCalls: string[][] = [];
	let selectIdx = 0;
	(interactive.ctx.ui as unknown as Record<string, unknown>).select = async (_title: string, options: string[]) => {
		selectCalls.push(options);
		if (selectIdx++ === 0) return options[0]; // pick running task
		return options.find((opt) => /stop/i.test(opt));
	};
	(interactive.ctx.ui as unknown as Record<string, unknown>).confirm = async () => true;
	await handleAgyCommand("bg", interactive.ctx, deps);
	assert.equal(selectCalls.length, 2);
	assert.equal(dispatched.length, 1);
	assert.match(dispatched[0]!, /manage_task|stop|kill/i);
	// Command text belongs in the local picker, never in the prompt sent to Agy.
	assert.match(selectCalls[0]![0]!, /npm run test:e2e/);
	assert.match(dispatched[0]!, /tool:cmd-1/);
	assert.doesNotMatch(dispatched[0]!, /npm run test:e2e|14\/20/);

	Object.assign(snapshot.running[0]!, { taskId: "job-8" });
	selectIdx = 0;
	await handleAgyCommand("bg", interactive.ctx, deps);
	assert.match(dispatched[1]!, /job-8/);
	assert.doesNotMatch(dispatched[1]!, /npm run test:e2e|cmd-1|14\/20/);
});
