import assert from "node:assert/strict";
import { test } from "node:test";
import {
	elicitationOutcome,
	parseConfigOptionUpdate,
	parseElicitationRequest,
	parseForkSessionResult,
	parseInitializeResult,
	parseListSessionsResult,
	parseNewSessionResult,
	parsePromptResult,
	parseRpcMessage,
	parseSessionConfig,
	parseSessionUpdate,
	permissionOutcome,
} from "../src/acp-wire.ts";

test("permission answers pick a one-time option and never an always option", () => {
	const request = { toolCall: { toolCallId: "tc-1" }, options: [
		{ kind: "allow_always", optionId: "always" }, { kind: "allow_once", optionId: "once" },
		{ kind: "reject_always", optionId: "never" }, { kind: "reject_once", optionId: "no" },
	] };
	assert.deepEqual(permissionOutcome(request, true), { outcome: { outcome: "selected", optionId: "once" } });
	assert.deepEqual(permissionOutcome(request, false), { outcome: { outcome: "selected", optionId: "no" } });
	assert.deepEqual(permissionOutcome(request, "always"), { outcome: { outcome: "selected", optionId: "always" } });
	assert.deepEqual(permissionOutcome(request, "unknown"), { outcome: { outcome: "cancelled" } });
	assert.deepEqual(permissionOutcome({ options: [{ kind: "allow_always", optionId: "always" }] }, true), { outcome: { outcome: "cancelled" } });
	assert.deepEqual(permissionOutcome(null, true), { outcome: { outcome: "cancelled" } });
});

test("parseRpcMessage classifies request, notification, success response, and error response", () => {
	assert.deepEqual(parseRpcMessage({ jsonrpc: "2.0", id: 1, method: "ping", params: { ok: true } }), {
		kind: "request",
		id: 1,
		method: "ping",
		params: { ok: true },
	});
	assert.deepEqual(parseRpcMessage({ jsonrpc: "2.0", method: "session/update", params: { x: 1 } }), {
		kind: "notification",
		method: "session/update",
		params: { x: 1 },
	});
	assert.deepEqual(parseRpcMessage({ jsonrpc: "2.0", id: 2, result: { ok: 1 } }), {
		kind: "response",
		id: 2,
		outcome: { ok: true, result: { ok: 1 } },
	});
	assert.deepEqual(parseRpcMessage({ jsonrpc: "2.0", id: 3, error: { code: -32602, message: "bad" } }), {
		kind: "response",
		id: 3,
		outcome: { ok: false, error: { code: -32602, message: "bad" } },
	});
});

test("parseInitializeResult extracts capabilities and systemPrompt append support", () => {
	const info = parseInitializeResult({
		protocolVersion: 1,
		agentInfo: { name: "Antigravity ACP Server", version: "1.5.17" },
		agentCapabilities: {
			sessionCapabilities: { resume: {}, close: {} },
			_meta: { antigravity: { systemPrompt: { append: true } } },
		},
		authMethods: [{ id: "oauth-personal", name: "Google" }],
	});
	assert.equal(info.name, "Antigravity ACP Server");
	assert.equal(info.version, "1.5.17");
	assert.equal(info.supportsResume, true);
	assert.equal(info.supportsClose, true);
	assert.equal(info.supportsFork, false);
	assert.equal(info.supportsList, false);
	assert.equal(info.supportsLoad, false);
	assert.equal(info.supportsAdditionalDirectories, false);
	assert.equal(info.supportsSystemPromptAppend, true);
	assert.equal(info.authMethods.length, 1);
});

test("parseInitializeResult reads v1.6 session capabilities from camelCase and snake_case", () => {
	const info = parseInitializeResult({
		protocolVersion: 1,
		agentInfo: { name: "Antigravity ACP Server", version: "1.6.1" },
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
			session_capabilities: {
				resume: {},
				close: {},
				load: {},
				list: {},
				additionalDirectories: {},
				fork: {},
			},
		},
	});
	assert.equal(info.version, "1.6.1");
	assert.equal(info.supportsResume, true);
	assert.equal(info.supportsClose, true);
	assert.equal(info.supportsFork, true);
	assert.equal(info.supportsList, true);
	assert.equal(info.supportsLoad, true);
	assert.equal(info.supportsAdditionalDirectories, true);

	const snakeOnly = parseInitializeResult({
		agentCapabilities: {
			session_capabilities: { fork: {}, list: {}, additionalDirectories: {} },
			load_session: true,
		},
	});
	assert.equal(snakeOnly.name, "agy-acp");
	assert.equal(snakeOnly.version, "0.0.0");
	assert.equal(snakeOnly.supportsResume, false);
	assert.equal(snakeOnly.supportsFork, true);
	assert.equal(snakeOnly.supportsList, true);
	assert.equal(snakeOnly.supportsLoad, true);
	assert.equal(snakeOnly.supportsAdditionalDirectories, true);
	assert.equal(snakeOnly.supportsSystemPromptAppend, false);

	assert.equal(parseInitializeResult({ agentCapabilities: { session_capabilities: { load: {} } } }).supportsLoad, true);
	assert.equal(parseInitializeResult({ agentCapabilities: { loadSession: true } }).supportsLoad, true);
});

test("parseNewSessionResult parses configOptions and flattened model variants", () => {
	const parsed = parseNewSessionResult({
		sessionId: "sess-1",
		models: {
			currentModelId: "gemini-4-neon-high",
			availableModels: [
				{ modelId: "gemini-4-neon-low", name: "Neon Low" },
				{ modelId: "gemini-4-neon-xhigh", name: "Neon Extra" },
				{ modelId: "gpt-oss-120b-medium", name: "GPT-OSS 120B" },
			],
		},
		configOptions: [
			{
				id: "model",
				category: "model",
				type: "select",
				currentValue: "gemini-4-neon",
				options: [
					{ value: "gemini-4-neon", name: "Gemini 4 Neon" },
					{ value: "gpt-oss-120b-medium", name: "GPT-OSS 120B" },
				],
			},
			{
				id: "thought_level",
				category: "thought_level",
				type: "select",
				currentValue: "high",
				options: [
					{ value: "low", name: "Low" },
					{ value: "high", name: "High" },
				],
			},
		],
	});
	assert.equal(parsed.sessionId, "sess-1");
	assert.equal(parsed.config.model?.configId, "model");
	assert.equal(parsed.config.thoughtLevel?.configId, "thought_level");
	assert.equal(parsed.config.availableModelVariants.length, 3);
});

test("parseSessionConfig and parseConfigOptionUpdate parse execution modes", () => {
	const configured = parseSessionConfig({
		configOptions: [
			{
				id: "mode",
				category: "mode",
				type: "select",
				currentValue: "plan",
				options: [
					{ value: "default", name: "Default", description: "Ask before edits" },
					{ value: "plan", name: "Plan", description: "Plan before executing" },
				],
			},
		],
		modes: {
			currentModeId: "default",
			availableModes: [{ id: "default", name: "Default" }],
		},
	});
	assert.deepEqual(configured.mode, {
		configId: "mode",
		currentValue: "plan",
		choices: [
			{ value: "default", name: "Default", description: "Ask before edits" },
			{ value: "plan", name: "Plan", description: "Plan before executing" },
		],
	});

	const legacy = parseSessionConfig({
		modes: {
			currentModeId: "auto",
			availableModes: [
				{ id: "default", name: "Default" },
				{ id: "auto", name: "Auto", description: "Approve safe commands" },
			],
		},
	});
	assert.deepEqual(legacy.mode, {
		configId: null,
		currentValue: "auto",
		choices: [
			{ value: "default", name: "Default", description: undefined },
			{ value: "auto", name: "Auto", description: "Approve safe commands" },
		],
	});

	const optionUpdate = parseConfigOptionUpdate({
		sessionId: "s1",
		update: {
			sessionUpdate: "config_option_update",
			configOptions: [{
				id: "mode",
				category: "mode",
				type: "select",
				currentValue: "auto",
				options: [{ value: "auto", name: "Auto" }],
			}],
		},
	}, configured);
	assert.equal(optionUpdate?.mode?.configId, "mode");
	assert.equal(optionUpdate?.mode?.currentValue, "auto");
	assert.equal(optionUpdate?.mode?.choices.length, 1);

	const currentMode = parseConfigOptionUpdate({
		sessionId: "s1",
		update: { sessionUpdate: "current_mode_update", currentModeId: "plan" },
	}, legacy);
	assert.equal(currentMode?.mode?.currentValue, "plan");
	assert.equal(currentMode?.mode?.configId, null);
	assert.deepEqual(currentMode?.mode?.choices, legacy.mode?.choices);
	assert.equal(parseConfigOptionUpdate({
		sessionId: "s1",
		update: { sessionUpdate: "usage_update", used: 1, size: 2 },
	}, configured), null);
});

test("parseForkSessionResult shares session parsing and rejects missing ids", () => {
	const parsed = parseForkSessionResult({
		sessionId: "fork-1",
		configOptions: [{
			id: "mode",
			category: "mode",
			type: "select",
			currentValue: "auto",
			options: [{ value: "auto", name: "Auto" }],
		}],
	});
	assert.equal(parsed.sessionId, "fork-1");
	assert.equal(parsed.config.mode?.configId, "mode");
	assert.equal(parsed.config.mode?.currentValue, "auto");
	assert.throws(() => parseForkSessionResult({}), /session\/fork did not return a sessionId/);
	assert.throws(() => parseForkSessionResult({ sessionId: "" }), /session\/fork did not return a sessionId/);
});

test("parseListSessionsResult returns valid session summaries defensively", () => {
	assert.deepEqual(parseListSessionsResult({
		sessions: [
			{ sessionId: "s1", cwd: "/work", title: "Fix bug", updatedAt: "2026-12-20T00:00:00Z" },
			{ sessionId: "s2" },
			{ title: "missing id" },
			"nope",
		],
	}), [
		{ sessionId: "s1", cwd: "/work", title: "Fix bug", updatedAt: "2026-12-20T00:00:00Z" },
		{ sessionId: "s2" },
	]);
	assert.deepEqual(parseListSessionsResult(null), []);
	assert.deepEqual(parseListSessionsResult({ sessions: "nope" }), []);
	assert.deepEqual(parseListSessionsResult([{ sessionId: "s3", title: "Raw" }]), [{ sessionId: "s3", title: "Raw" }]);
});

test("parseElicitationRequest and elicitationOutcome cover form and cancel fallback", () => {
	const requestedSchema = {
		type: "object",
		properties: { strategy: { type: "string", enum: ["conservative", "balanced"] } },
		required: ["strategy"],
	};
	const form = parseElicitationRequest({
		sessionId: "s1",
		toolCallId: "tc-1",
		mode: "form",
		message: "Pick a strategy",
		requestedSchema,
	});
	assert.deepEqual(form, {
		sessionId: "s1",
		toolCallId: "tc-1",
		requestId: undefined,
		mode: "form",
		message: "Pick a strategy",
		requestedSchema,
		url: undefined,
		elicitationId: undefined,
	});
	const url = parseElicitationRequest({
		requestId: 12,
		mode: "url",
		elicitationId: "oauth-1",
		url: "https://example.com/connect",
		message: "Authorize access",
	});
	assert.equal(url.sessionId, undefined);
	assert.equal(url.requestId, 12);
	assert.equal(url.mode, "url");
	assert.equal(url.elicitationId, "oauth-1");
	assert.equal(url.url, "https://example.com/connect");

	const malformed = parseElicitationRequest(null);
	assert.equal(malformed.sessionId, undefined);
	assert.equal(malformed.message, undefined);
	assert.equal(malformed.requestedSchema, undefined);

	assert.deepEqual(elicitationOutcome({ action: "accept", content: { strategy: "balanced" } }), {
		action: "accept",
		content: { strategy: "balanced" },
	});
	assert.deepEqual(elicitationOutcome({ action: "accept" }), { action: "accept" });
	assert.deepEqual(elicitationOutcome({ action: "decline", content: { strategy: "balanced" } }), { action: "decline" });
	assert.deepEqual(elicitationOutcome({ action: "cancel" }), { action: "cancel" });
	assert.deepEqual(elicitationOutcome(undefined), { action: "cancel" });
	assert.deepEqual(elicitationOutcome({ action: "bogus" as never }), { action: "cancel" });
});

test("parseSessionUpdate and parsePromptResult extract chunks, usage_update, and turn usage", () => {
	assert.deepEqual(
		parseSessionUpdate({
			sessionId: "s1",
			update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } },
		}),
		{ type: "agent_message_chunk", text: "hi" },
	);
	assert.deepEqual(
		parseSessionUpdate({
			sessionId: "s1",
			update: { sessionUpdate: "usage_update", used: 1234, size: 1048576 },
		}),
		{ type: "usage_update", used: 1234, size: 1048576 },
	);

	const result = parsePromptResult({
		stopReason: "end_turn",
		usage: {
			inputTokens: 100,
			outputTokens: 50,
			cachedReadTokens: 800,
			cachedWriteTokens: 0,
			thoughtTokens: 20,
			totalTokens: 950,
		},
	});
	assert.equal(result.stopReason, "end_turn");
	assert.deepEqual(result.usage, {
		inputTokens: 100,
		outputTokens: 50,
		cachedReadTokens: 800,
		cachedWriteTokens: 0,
		thoughtTokens: 20,
		totalTokens: 950,
	});
});

test("parseSessionUpdate parses tool_call kind/rawInput and session_info_update", () => {
	assert.deepEqual(parseSessionUpdate({
		sessionId: "s1",
		update: {
			sessionUpdate: "tool_call",
			toolCallId: "tc-1",
			title: "Run ls",
			kind: "execute",
			status: "pending",
			rawInput: { command: "ls" },
		},
	}), {
		type: "tool_call",
		toolCallId: "tc-1",
		title: "Run ls",
		kind: "execute",
		status: "pending",
		rawInput: { command: "ls" },
		rawOutput: undefined,
		content: undefined,
	});
	assert.deepEqual(parseSessionUpdate({
		sessionId: "s1",
		update: { sessionUpdate: "session_info_update", title: "New title", updatedAt: "2026-12-20T01:02:03Z" },
	}), {
		type: "session_info_update",
		title: "New title",
		updatedAt: "2026-12-20T01:02:03Z",
	});
	assert.deepEqual(parseSessionUpdate({
		sessionId: "s1",
		update: { sessionUpdate: "session_info_update", title: "Only title" },
	}), {
		type: "session_info_update",
		title: "Only title",
		updatedAt: undefined,
	});
	assert.deepEqual(parseSessionUpdate({
		sessionId: "s1",
		update: {
			sessionUpdate: "available_commands_update",
			availableCommands: [
				{ name: "usage", description: "Show session token usage and account quota" },
				{ name: "plan" },
				{ name: "" },
				null,
			],
		},
	}), {
		type: "available_commands_update",
		commands: [
			{ name: "usage", description: "Show session token usage and account quota" },
			{ name: "plan", description: undefined },
		],
	});
});

test("parseSessionUpdate and parsePromptResult extract messageId and _meta.antigravity.turnUsage", () => {
	assert.deepEqual(parseSessionUpdate({
		sessionId: "s1",
		update: {
			sessionUpdate: "agent_message_chunk",
			content: { type: "text", text: "hi" },
			messageId: "step-42",
		},
	}), {
		type: "agent_message_chunk",
		text: "hi",
		messageId: "step-42",
	});
	const promptRes = parsePromptResult({
		stopReason: "end_turn",
		usage: { inputTokens: 1000, outputTokens: 200, totalTokens: 1200 },
		_meta: {
			antigravity: {
				messageId: "step-99",
				turnUsage: { inputTokens: 400, outputTokens: 100, cachedReadTokens: 300, totalTokens: 800 },
			},
		},
	});
	assert.equal(promptRes.messageId, "step-99");
	assert.deepEqual(promptRes.turnUsage, {
		inputTokens: 400,
		outputTokens: 100,
		cachedReadTokens: 300,
		cachedWriteTokens: 0,
		thoughtTokens: 0,
		totalTokens: 800,
	});
});
