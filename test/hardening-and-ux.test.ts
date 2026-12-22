import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	createAssistantMessageEventStream,
	type AssistantMessage,
	type Message,
	type Model,
	type Tool,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { AgyAcpClient } from "../src/acp-client.ts";
import {
	parseInitializeResult,
	parseNewSessionResult,
	parsePermissionRequest,
	parseSessionUpdate,
	type AcpSessionConfig,
} from "../src/acp-wire.ts";
import { ActivityWidget } from "../src/activity-widget.ts";
import { approvalToolCall } from "../src/approval.ts";
import { handleAgyCommand, getAgyArgumentCompletions, type AgyCommandDeps, type AgyCommandHandle } from "../src/commands.ts";
import { defaultConfig } from "../src/config.ts";
import { elicit } from "../src/elicitation.ts";
import {
	blankAcpTurnError,
	formatAgyError,
	isSessionRetiringError,
	terminalAcpError,
	WarningLineFilter,
} from "../src/errors.ts";
import { GateServer, parsePostToolUseInput, touchesProtectedGatePath } from "../src/hook-gate.ts";
import {
	AgyLogMonitor,
	detectWorkspaceAgyConfig,
	inspectAgyCreditsSetting,
	redactLogText,
	supportsMidBranchForkVersion,
} from "../src/log-monitor.ts";
import { MCP_TOKEN_HEADER, McpBridgeServer } from "../src/mcp-server.ts";
import { BASELINE_MODELS, pickThoughtLevel, resolveAgyModelValue } from "../src/models.ts";
import {
	AutonomousCardBuffer,
	enrichPermissionTitle,
	formatAgyToolInput,
	formatPermissionOptionLabels,
	PlanWidget,
	replayUpdatesToPiMessages,
	visibleText,
} from "../src/permissions-ui.ts";
import { guardPromptBlockSize } from "../src/prompt.ts";
import { createAgyNativeProvider } from "../src/provider.ts";
import { agyTurnMark } from "../src/session-manager.ts";
import { createMessageWriter, finishFromStopReason, newAssistantMessage } from "../src/stream-writer.ts";
import { projectPiTools } from "../src/tools.ts";

test("approvalToolCall extracts search/dir paths, multi-hunk edits, read line ranges, and bypassSandbox", () => {
	const grep = approvalToolCall(
		{ toolName: "grep_search", args: { SearchPath: "/repo/secret/.env", Query: "KEY" }, toolCallId: "1", conversationId: "s" },
		false,
		"/repo",
	);
	assert.equal(grep.name, "agy_tool");
	assert.equal(grep.arguments.path, "/repo/secret/.env");

	const listDir = approvalToolCall(
		{ toolName: "list_dir", args: { DirectoryPath: "/repo/src" }, toolCallId: "2", conversationId: "s" },
		false,
		"/repo",
	);
	assert.equal(listDir.arguments.path, "/repo/src");

	const edit = approvalToolCall(
		{
			toolName: "edit_file",
			args: {
				Path: "/repo/a.ts",
				Edits: [
					{ Target: "old1", Replacement: "new1" },
					{ Target: "old2", Replacement: "new2" },
				],
			},
			toolCallId: "3",
			conversationId: "s",
		},
		false,
		"/repo",
	);
	assert.equal(edit.name, "agy_edit");
	assert.equal(edit.arguments.oldText, "old1\n---\nold2");
	assert.equal(edit.arguments.newText, "new1\n---\nnew2");

	const read = approvalToolCall(
		{ toolName: "read_file", args: { Path: "/repo/a.ts", StartLine: 10, EndLine: 25 }, toolCallId: "4", conversationId: "s" },
		false,
		"/repo",
	);
	assert.equal(read.name, "read");
	assert.deepEqual(read.arguments, { path: "/repo/a.ts", offset: 10, limit: 16 });

	const cmd = approvalToolCall(
		{ toolName: "run_command", args: { CommandLine: "echo hi", BypassSandbox: true }, toolCallId: "5", conversationId: "s" },
		false,
		"/repo",
	);
	assert.equal(cmd.name, "agy_command");
	assert.equal(cmd.arguments.bypassSandbox, true);
});

test("hook-gate self-protection catches symlinked paths and shell refs, and GateServer routes PostToolUse", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-agy-gate-sec-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const hooksPath = join(dir, "hooks.json");
	const scriptPath = join(dir, "pi-gate-hook.mjs");
	const linkPath = join(dir, "sneaky-link.json");
	writeFileSync(hooksPath, "{}");
	writeFileSync(scriptPath, "// hook");
	symlinkSync(hooksPath, linkPath);

	assert.ok(
		touchesProtectedGatePath(
			{ toolName: "edit_file", args: { Path: linkPath }, toolCallId: "1", conversationId: "s" },
			[hooksPath, scriptPath],
		),
	);
	assert.ok(
		touchesProtectedGatePath(
			{ toolName: "run_command", args: { CommandLine: `rm -f ${scriptPath}` }, toolCallId: "2", conversationId: "s" },
			[hooksPath, scriptPath],
		),
	);
	assert.equal(
		touchesProtectedGatePath(
			{ toolName: "edit_file", args: { Path: join(dir, "normal.ts") }, toolCallId: "3", conversationId: "s" },
			[hooksPath, scriptPath],
		),
		undefined,
	);

	const postEvents: unknown[] = [];
	const server = new GateServer(
		async () => ({ decision: "auto_approve" }),
		(event) => postEvents.push(event),
	);
	t.after(() => server.stop());
	const url = await server.start();
	const parsed = parsePostToolUseInput({
		hookEventName: "PostToolUse",
		conversationId: "child-1",
		rootConversationId: "root-1",
		toolCall: { id: "tc-1", name: "run_command", args: { CommandLine: "pwd" } },
		result: "/repo",
	});
	assert.equal(parsed?.rootConversationId, "root-1");
	assert.equal(parsed?.result, "/repo");

	const res = await fetch(url, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			hookEventName: "PostToolUse",
			conversationId: "child-1",
			rootConversationId: "root-1",
			toolCall: { id: "tc-1", name: "run_command", args: {} },
			result: "ok",
		}),
	});
	assert.equal(res.status, 200);
	assert.deepEqual(await res.json(), {});
	assert.equal(postEvents.length, 1);
});

test("pickThoughtLevel and resolveAgyModelValue clamp downward instead of falling to low", () => {
	const model = BASELINE_MODELS.find((m) => m.id === "claude-opus-5-5")!;
	const threeTier: AcpSessionConfig["thoughtLevel"] = {
		configId: "thought_level",
		currentValue: "medium",
		choices: [
			{ value: "low", name: "Low", description: undefined },
			{ value: "medium", name: "Medium", description: undefined },
			{ value: "high", name: "High", description: undefined },
		],
	};
	assert.equal(pickThoughtLevel(model, threeTier, "xhigh"), "high");
	assert.equal(pickThoughtLevel(model, threeTier, "max"), "high");
	assert.equal(pickThoughtLevel(model, threeTier, "off"), "low");
	assert.equal(pickThoughtLevel(model, threeTier, undefined), "low");

	const suffixedChoices = [
		{ value: "claude-opus-5-5-low", name: "Low", description: undefined },
		{ value: "claude-opus-5-5-medium", name: "Medium", description: undefined },
		{ value: "claude-opus-5-5-high", name: "High", description: undefined },
	];
	assert.deepEqual(resolveAgyModelValue(model, "xhigh", suffixedChoices), { value: "claude-opus-5-5-high", pinsEffort: true });
	assert.deepEqual(resolveAgyModelValue(model, "off", suffixedChoices), { value: "claude-opus-5-5-low", pinsEffort: true });
});

test("errors & stream-writer: code-fence-aware WarningLineFilter, max_turn_requests error, retryable blank turn, overflow/404 detection", () => {
	const filter = new WarningLineFilter();
	const out: string[] = [];
	const err1 = filter.push("text", "Example:\n```\n⚠ API error (attempt 1): RESOURCE_EXHAUSTED (code 429)\n```\nDone", (_, t) => out.push(t));
	assert.equal(err1, undefined);
	assert.equal(filter.finish((_, t) => out.push(t)), undefined);
	assert.match(out.join(""), /RESOURCE_EXHAUSTED/);

	const filter2 = new WarningLineFilter();
	const cleaned: string[] = [];
	filter2.push("text", "Hello <SYSTEM_MESSAGE>hidden</SYSTEM_MESSAGE>world", (_, t) => cleaned.push(t));
	filter2.finish((_, t) => cleaned.push(t));
	assert.equal(cleaned.join(""), "Hello world");

	assert.match(formatAgyError("Individual quota reached for today"), /quota exceeded/i);
	assert.match(formatAgyError("Individual quota reached for today", "gemini-4-neon"), /Gemini pool exhausted.*Claude\/GPT/);
	assert.match(formatAgyError("Individual quota reached for today", "claude-opus-5-5"), /Claude\/GPT pool exhausted.*Gemini/);
	assert.match(formatAgyError("Output retries exhausted"), /server error \(503\)/i);
	assert.match(formatAgyError("Prompt is too long for context"), /context_length_exceeded/i);
	assert.equal(isSessionRetiringError("404 NOT_FOUND: Requested entity was not found"), true);
	assert.equal(isSessionRetiringError("context_length_exceeded: prompt too long"), true);

	const stream = createAssistantMessageEventStream();
	const msg = newAssistantMessage(BASELINE_MODELS[0]);
	const writer = createMessageWriter(stream, msg);
	finishFromStopReason(writer, "max_turn_requests");
	assert.equal(msg.stopReason, "error");
	assert.match(msg.errorMessage ?? "", /max_turn_requests/);

	const blankErr = blankAcpTurnError(newAssistantMessage(BASELINE_MODELS[0]), { stopReason: "end_turn", usage: undefined }, 1);
	assert.match(blankErr ?? "", /returned an empty response/i);

	const plainQuotaMsg = newAssistantMessage(BASELINE_MODELS[0]);
	plainQuotaMsg.content.push({ type: "text", text: "Usage Limit Reached for your plan" });
	assert.match(
		terminalAcpError(plainQuotaMsg, {
			stopReason: "end_turn",
			usage: { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 0 },
		}) ?? "",
		/quota exceeded/i,
	);
});

test("agyTurnMark ignores error and aborted assistant replies", () => {
	const base: AssistantMessage = {
		...newAssistantMessage(BASELINE_MODELS[0]),
		responseId: "agy:sid-1@m1",
		timestamp: 100,
	};
	assert.equal(agyTurnMark({ ...base, stopReason: "error" }), undefined);
	assert.equal(agyTurnMark({ ...base, stopReason: "aborted" }), undefined);
	assert.deepEqual(agyTurnMark({ ...base, stopReason: "stop" }), { acpSessionId: "sid-1", timestamp: 100, messageId: "m1" });
});

test("ActivityWidget ignores 'schedule' in file paths and settles orphaned non-background tasks", () => {
	const widget = new ActivityWidget();
	widget.setSession("s1");
	widget.handleUpdate("s1", {
		sessionId: "s1",
		update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "Read schedule.ts", status: "in_progress" },
	});
	assert.equal(widget.isBusy(), false);

	widget.handleUpdate("s1", {
		sessionId: "s1",
		update: { sessionUpdate: "tool_call", toolCallId: "t2", name: "define_subagent", title: "Define reviewer", status: "in_progress" },
	});
	assert.equal(widget.isBusy(), true);
	widget.settleOpenTasks();
	assert.equal(widget.isBusy(), false);
});

test("elicit supports oneOf titled options, multi-select arrays, _other folding, and defaults", async () => {
	const req = {
		sessionId: "s1",
		toolCallId: undefined,
		requestId: 1,
		mode: "form",
		message: "Pick options",
		url: undefined,
		elicitationId: undefined,
		requestedSchema: {
			type: "object",
			required: ["env", "tags"],
			properties: {
				env: {
					type: "string",
					oneOf: [
						{ const: "dev", title: "Development" },
						{ const: "prod", title: "Production" },
					],
				},
				env_other: { type: "string" },
				tags: {
					type: "array",
					minItems: 1,
					items: { enum: ["fast", "safe"], enumNames: ["Fast Mode", "Safe Mode"] },
				},
				note: { type: "string", default: "default-note" },
			},
		},
	};
	const picks = ["Production", "[ ] Safe Mode", "Done (1 selected)"];
	let selectIdx = 0;
	const res = await elicit(req, {
		hasUI: true,
		signal: new AbortController().signal,
		ui: {
			select: async () => picks[selectIdx++],
			input: async () => "",
			confirm: async () => true,
		},
	});
	assert.deepEqual(res, {
		action: "accept",
		content: { env: "prod", tags: ["safe"], note: "default-note" },
	});
});

test("permissions-ui sanitizes Trojan-source chars, disambiguates duplicate options, renders PlanWidget & AutonomousCardBuffer, and replays session/load", async () => {
	assert.match(visibleText("hello\u202Eworld"), /\\u\{202E\}/);
	const perm = parsePermissionRequest({
		sessionId: "s1",
		_meta: { antigravity: { autoReview: true } },
		toolCall: {
			toolCallId: "tc-1",
			title: "Run command",
			rawInput: { CommandLine: "npm test" },
			locations: [{ path: "/repo/a.ts", line: 10 }],
		},
		options: [
			{ optionId: "allow-1", name: "Allow", kind: "allow_once" },
			{ optionId: "allow-2", name: "Allow", kind: "allow_always", _meta: { "agy.security.warning": "Broad permission" } },
		],
	});
	assert.equal(perm.autoReview, true);
	assert.equal(perm.locations?.[0]?.path, "/repo/a.ts");
	assert.match(enrichPermissionTitle(perm), /Run command: npm test \[auto-review\]/);
	const labels = formatPermissionOptionLabels(perm.options);
	assert.equal(labels[0], "Allow [allow-1]");
	assert.equal(labels[1], "Allow [allow-2] [⚠ Broad permission]");

	assert.match(formatAgyToolInput("agy_edit", { path: "src/a.ts", oldText: "a\nb", newText: "c" }) ?? "", /to edit src\/a\.ts \(-2\/\+1 lines\)/);
	assert.match(formatAgyToolInput("agy_write", { path: "src/b.ts", content: "hi", overwrite: true }) ?? "", /to overwrite src\/b\.ts/);

	const widgetCalls: Array<string[] | undefined> = [];
	const plan = new PlanWidget();
	plan.attach({ hasUI: true, ui: { setWidget: (_k: string, lines: string[] | undefined) => widgetCalls.push(lines) } as never });
	plan.update("s1", [
		{ content: "Step 1", status: "completed" },
		{ content: "Step 2", status: "in_progress", priority: "high" },
	]);
	assert.match((widgetCalls.at(-1) ?? []).join("\n"), /Antigravity plan \(1\/2\)[\s\S]*✓ Step 1[\s\S]*● Step 2 \[high\]/);

	const flushed: Array<{ piSessionId: string; text: string }> = [];
	let currentPi = "pi-1";
	const buffer = new AutonomousCardBuffer({
		debounceMs: 10,
		isActiveSession: (id) => id === currentPi,
		onFlush: (piSessionId, card) => flushed.push({ piSessionId, text: card.text }),
	});
	buffer.setActivePiSession("pi-1");
	buffer.push("acp-1", { type: "agent_message_chunk", text: "Cron completed" });
	currentPi = "pi-2";
	await new Promise((r) => setTimeout(r, 30));
	assert.equal(flushed.length, 0);
	currentPi = "pi-1";
	buffer.setActivePiSession("pi-1");
	assert.deepEqual(flushed, [{ piSessionId: "pi-1", text: "Cron completed" }]);
	buffer.dispose();

	const replayed = replayUpdatesToPiMessages("acp-9", [
		{ type: "user_message_chunk", text: "Hello" },
		{ type: "agent_thought_chunk", text: "Thinking" },
		{ type: "agent_message_chunk", text: "Answer", messageId: "m-2" },
	]);
	assert.equal(replayed.length, 2);
	assert.equal(replayed[0]?.role, "user");
	assert.equal(replayed[1]?.role, "assistant");
	assert.equal((replayed[1] as AssistantMessage).responseId, "agy:acp-9@m-2");
});

test("AgyLogMonitor detects retry storms, redactLogText scrubs secrets, and workspace/credits/semver helpers work", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-agy-logmon-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const logPath = join(dir, "agy.log");
	writeFileSync(logPath, "");
	const storms: Array<{ detail: string; attempts: number }> = [];
	const monitor = new AgyLogMonitor({
		logFile: logPath,
		retryStormLimitMs: 30,
		pollIntervalMs: 10,
		onStorm: (event) => storms.push({ detail: event.detail, attempts: event.attempts }),
	});
	monitor.start();
	t.after(() => monitor.stop());
	writeFileSync(
		logPath,
		"I1222 10:00:00.000000 123 run.go:308] Run: attempt 1 failed (RESOURCE_EXHAUSTED 429), retrying in 4s\n" +
			"E1222 10:00:01.000000 123 errorreport.go:282] agent executor error: upstream 503\n",
	);
	monitor.poll();
	assert.equal(monitor.latestErrorReport(), "agent executor error: upstream 503");
	return new Promise<void>((resolve) => {
		setTimeout(() => {
			monitor.poll();
			assert.equal(storms.length, 1);
			assert.match(storms[0]!.detail, /429/);

			const scrubbed = redactLogText("Authorization: Bearer supersecret12345 ya29.abcdefghijklmno AIzaSyA123456789012345678901 ?access_token=abc&x=1");
			assert.doesNotMatch(scrubbed, /supersecret12345|abcdefghijklmno|AIzaSyA123456789012345678901|access_token=abc/);

			const settingsDir = join(dir, "antigravity-cli");
			writeFileSync(join(dir, "settings.json"), JSON.stringify({ useG1Credits: true }));
			assert.equal(inspectAgyCreditsSetting(dir).enabled, true);
			void settingsDir;

			assert.equal(supportsMidBranchForkVersion("Antigravity ACP Server", "1.5.27"), false);
			assert.equal(supportsMidBranchForkVersion("Antigravity ACP Server", "1.5.28"), true);
			assert.equal(supportsMidBranchForkVersion("mock", "1.5.18"), true);

			const agentsDir = join(dir, ".agents");
			rmSync(agentsDir, { recursive: true, force: true });
			assert.deepEqual(detectWorkspaceAgyConfig(dir), []);
			resolve();
		}, 50);
	});
});

test("McpBridgeServer strips AGY meta keys, bounds AST depth, guards >10KB images, and spills >10KB text", async (t) => {
	const spillDir = mkdtempSync(join(tmpdir(), "pi-agy-spill-"));
	t.after(() => rmSync(spillDir, { recursive: true, force: true }));
	const server = new McpBridgeServer({ spillDir });
	t.after(() => server.stop());
	const url = await server.start();
	const tool: Tool & { promptGuidelines?: string[] } = {
		name: "strict_tool",
		description: "Strict schema tool",
		promptGuidelines: ["Use sparingly"],
		parameters: { type: "object", properties: { query: { type: "string" } }, additionalProperties: false } as never,
	};
	const projected = projectPiTools([tool]);
	assert.match(projected[0]!.description, /Use sparingly/);
	await server.updateTools(projected);

	const receivedArgs: Array<Record<string, unknown>> = [];
	server.setParkHandler((call) => {
		receivedArgs.push(call.args);
		const bigText = `HEAD_${"A".repeat(15_000)}_TAIL`;
		const bigImageBase64 = Buffer.alloc(12_000, 1).toString("base64");
		call.resolve({
			content: [
				{ type: "text", text: bigText },
				{ type: "image", data: bigImageBase64, mimeType: "image/png" },
			],
			isError: false,
		});
		return true;
	});

	const headers = { "content-type": "application/json", [MCP_TOKEN_HEADER]: server.authToken };
	const res = await fetch(url, {
		method: "POST",
		headers,
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: {
				name: "strict_tool",
				arguments: { query: "ok", toolSummary: "strip me", explanation: "strip me too" },
			},
		}),
	});
	const payload = (await res.json()) as { result: { content: Array<{ type: string; text?: string }> } };
	assert.deepEqual(receivedArgs[0], { query: "ok" });
	const textOut = payload.result.content[0]!.text!;
	assert.ok(Buffer.byteLength(textOut, "utf8") <= 10_240);
	assert.match(textOut, /HEAD_/);
	assert.match(textOut, /_TAIL/);
	const pathMatch = /saved to (\S+)/.exec(textOut);
	assert.ok(pathMatch?.[1]);
	assert.equal(readFileSync(pathMatch[1], "utf8").length, 15_010);
	assert.match(payload.result.content[1]!.text ?? "", /Image \(image\/png, 12000 bytes\) omitted/);

	// Deep AST rejected with HTTP 400
	let deep: Record<string, unknown> = { leaf: true };
	for (let i = 0; i < 70; i++) deep = { nested: deep };
	const deepRes = await fetch(url, {
		method: "POST",
		headers,
		body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: deep }),
	});
	assert.equal(deepRes.status, 400);
});

test("guardPromptBlockSize trims oversized earlier blocks while preserving the trailing user prompt", () => {
	const blocks = guardPromptBlockSize(
		[
			{ type: "text", text: "H".repeat(200_000) },
			{ type: "text", text: "KEEP_MY_QUESTION" },
		],
		10_000,
	);
	assert.equal(blocks[1]?.type === "text" && blocks[1].text, "KEEP_MY_QUESTION");
	const total = blocks.reduce((acc, b) => acc + (b.type === "text" ? Buffer.byteLength(b.text, "utf8") : 0), 0);
	assert.ok(total <= 10_000);
});

test("AgyAcpClient strips GEMINI_API_KEY, handles glued Chromium noise, and sanitizes unpaired surrogates", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-agy-client-hardening-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const fake = join(dir, "fake-agy.mjs");
	writeFileSync(
		fake,
		`#!/usr/bin/env node
import { createInterface } from "node:readline";
for await (const line of createInterface({ input: process.stdin })) {
	const msg = JSON.parse(line);
	if (msg.method === "initialize") {
		process.stdout.write("Opening in existing browser session." + JSON.stringify({
			jsonrpc: "2.0", id: msg.id, result: {
				protocolVersion: 1,
				agentInfo: { name: "Antigravity ACP Server", version: "1.6.2" },
				agentCapabilities: { auth: { logout: {} }, promptCapabilities: { image: true, audio: true, embeddedContext: true } },
			},
		}) + "\\n");
	} else if (msg.method === "session/new") {
		process.stdout.write(JSON.stringify({
			jsonrpc: "2.0", id: msg.id, result: {
				sessionId: "s1",
				_meta: { antigravity: { tier: { name: "Google AI Ultra", id: "g1-ultra-lite-tier" } } },
				configOptions: [],
			},
		}) + "\\n");
	} else if (msg.method === "session/prompt") {
		const envLeaked = Boolean(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY);
		process.stdout.write(JSON.stringify({
			jsonrpc: "2.0", method: "session/update",
			params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify({ envLeaked, text: msg.params.prompt[0].text }) } } },
		}) + "\\n");
		process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
	}
}
`,
	);
	chmodSync(fake, 0o755);
	const prevKey = process.env.GEMINI_API_KEY;
	process.env.GEMINI_API_KEY = "should-not-leak";
	t.after(() => {
		if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
		else process.env.GEMINI_API_KEY = prevKey;
	});

	const client = new AgyAcpClient({ binaryPath: fake });
	t.after(() => client.dispose());
	const info = await client.ensureReady();
	assert.equal(info.supportsLogout, true);
	assert.equal(info.supportsPromptAudio, true);
	assert.equal(info.supportsEmbeddedContext, true);
	const created = await client.createSession({ cwd: dir });
	assert.deepEqual(created.config.tier, { name: "Google AI Ultra", id: "g1-ultra-lite-tier" });
	let reply = "";
	client.setUpdateListener("s1", (u) => {
		if (u.type === "agent_message_chunk") reply += u.text;
	});
	await client.prompt({ sessionId: "s1", prompt: [{ type: "text", text: `hi\uD800bye` }] });
	const parsed = JSON.parse(reply) as { envLeaked: boolean; text: string };
	assert.equal(parsed.envLeaked, false);
	assert.equal(parsed.text, "hi\uFFFDbye");
});

test("interaction_* permission requests route to interactive handler even in permissions: 'pi' mode", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-agy-interact-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const fake = join(dir, "fake-agy.mjs");
	writeFileSync(
		fake,
		`#!/usr/bin/env node
import { createInterface } from "node:readline";
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
let promptId;
for await (const line of createInterface({ input: process.stdin })) {
	const msg = JSON.parse(line);
	if (msg.method === "initialize") send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: "mock", version: "1.6.2" } } });
	else if (msg.method === "session/new") send({ id: msg.id, result: { sessionId: "s1", configOptions: [] } });
	else if (msg.method === "session/prompt") {
		promptId = msg.id;
		send({
			id: 77,
			method: "session/request_permission",
			params: {
				sessionId: "s1",
				toolCall: { toolCallId: "interaction_q1", title: "Pick color" },
				options: [{ optionId: "opt_blue", name: "Blue", kind: "allow_once" }],
			},
		});
	} else if (msg.id === 77) {
		send({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify(msg.result) } } } });
		send({ id: promptId, result: { stopReason: "end_turn" } });
	}
}
`,
	);
	chmodSync(fake, 0o755);

	const permissionSeen: string[] = [];
	const handle = createAgyNativeProvider({
		cacheDir: join(dir, "cache"),
		geminiDir: join(dir, "gemini"),
		binaryPath: fake,
		permissions: "pi",
		installGate: () => {},
		retryStormLimitMs: 0,
		onPermissionRequest: async (req) => {
			permissionSeen.push(req.toolCallId ?? "");
			return "opt_blue";
		},
	});
	t.after(() => handle.dispose());
	handle.syncSession({ piSessionId: "p1", cwd: dir });
	const controller = new AbortController();
	handle.expectLiveRequest(controller.signal);
	const model = BASELINE_MODELS[0] as Model<"agy-native">;
	const ctx = { messages: [{ role: "user", content: "ask me", timestamp: 1 }] } as unknown as TranscriptContext;
	const result = await handle.provider
		.streamSimple(model, ctx, { signal: controller.signal, sessionId: "p1", onProviderStreamEvent: () => {} })
		.result();
	assert.equal(result.stopReason, "stop");
	assert.deepEqual(permissionSeen, ["interaction_q1"]);
	assert.match(result.content[0]?.type === "text" ? result.content[0].text : "", /opt_blue/);
});

test("ACP wire parses plan and user_message_chunk updates, and /agy commands exposes new subcommands", async (t) => {
	assert.deepEqual(
		parseSessionUpdate({
			sessionId: "s1",
			update: { sessionUpdate: "plan", entries: [{ content: "Test", status: "in_progress", priority: "high" }] },
		}),
		{ type: "plan", entries: [{ content: "Test", status: "in_progress", priority: "high" }] },
	);
	assert.deepEqual(
		parseSessionUpdate({
			sessionId: "s1",
			update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Hi" } },
		}),
		{ type: "user_message_chunk", text: "Hi" },
	);
	const parsedInit = parseInitializeResult({
		protocolVersion: 1,
		agentInfo: { name: "Antigravity ACP Server", version: "1.6.2" },
		agentCapabilities: { auth: { logout: {} }, promptCapabilities: { image: true, audio: true, embeddedContext: true } },
	});
	assert.equal(parsedInit.supportsLogout, true);
	const parsedNew = parseNewSessionResult({
		sessionId: "s1",
		_meta: { antigravity: { tier: { name: "Google AI Ultra", id: "g1-ultra-lite-tier" } } },
	});
	assert.equal(parsedNew.config.tier?.name, "Google AI Ultra");

	const completions = getAgyArgumentCompletions("") ?? [];
	const names = completions.map((c) => c.value);
	for (const cmd of ["commands", "run", "btw", "credits", "logout"]) {
		assert.ok(names.includes(cmd), `missing completion for ${cmd}`);
	}
	const runCompletions =
		getAgyArgumentCompletions("run /p", () => [
			{ name: "plan", description: "Plan mode" },
			{ name: "usage", description: "Show usage" },
		]) ?? [];
	assert.deepEqual(runCompletions, [{ value: "run /plan", label: "/plan", description: "Plan mode" }]);
	const allRunCompletions =
		getAgyArgumentCompletions("run ", () => [
			{ name: "plan", description: "Plan mode" },
			{ name: "to-spec", description: "Spec skill" },
		]) ?? [];
	assert.equal(allRunCompletions.length, 2);
	assert.equal(allRunCompletions[1]?.value, "run /to-spec");

	const dir = mkdtempSync(join(tmpdir(), "pi-agy-cmd-new-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const notes: string[] = [];
	const handle: AgyCommandHandle = {
		getSessionStatus: () => ({ sessionId: "s1", mode: "default", tier: { name: "Google AI Ultra" } }),
		setMode: async (mode) => ({ mode }),
		listSessions: async () => [],
		loadSession: async (id) => ({ sessionId: id }),
		probeAgentInfo: async () => parsedInit,
		probeAuth: async () => {},
		probeMcpServers: async () => ({ configured: false, tools: [], ok: true }),
		isTurnActive: () => false,
		availableCommands: async () => [{ name: "plan", description: "Plan mode" }],
		runAgyCommand: async (text) => ({ text: `ran ${text}`, sessionId: "s1" }),
		askBtw: async (q) => ({ text: `answer to ${q}`, sourceSessionId: "s1" }),
		logout: async () => {},
	};
	const deps: AgyCommandDeps = {
		configPath: join(dir, "agy-native.json"),
		config: defaultConfig(),
		geminiDir: dir,
		cacheDir: dir,
		debugLogPath: join(dir, "debug.log"),
		resolveBinary: () => "/usr/local/bin/agy",
		exec: async () => ({ code: 0, stdout: "1.6.2\n", stderr: "", killed: false, truncated: false } as never),
		handle,
		getProjectedMcpTools: () => [],
		appendEntry: () => {},
	};
	const ctx = {
		hasUI: true,
		cwd: dir,
		isIdle: () => true,
		hasPendingMessages: () => false,
		signal: undefined,
		sessionManager: { getBranch: () => [] },
		ui: { notify: (msg: string) => notes.push(msg) },
	} as never;

	await handleAgyCommand("status", ctx, deps);
	assert.match(notes.at(-1) ?? "", /Account tier: Google AI Ultra/);
	await handleAgyCommand("commands", ctx, deps);
	assert.match(notes.at(-1) ?? "", /\/plan — Plan mode/);
	await handleAgyCommand("run /plan", ctx, deps);
	assert.match(notes.at(-1) ?? "", /ran \/plan/);
	await handleAgyCommand("btw what changed?", ctx, deps);
	assert.match(notes.at(-1) ?? "", /answer to what changed\?/);
	await handleAgyCommand("credits", ctx, deps);
	assert.match(notes.at(-1) ?? "", /useG1Credits/);
	await handleAgyCommand("logout", ctx, deps);
	assert.match(notes.at(-1) ?? "", /Signed out/);
});

test("detached MCP tool delivers late Pi result as follow-up prompt instead of abandoning the turn", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-agy-detach-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const prompts: Array<{ prompt: unknown; steer?: boolean }> = [];
	let listener: ((u: any, raw: any) => void) | undefined;
	let mcpUrl = "";
	let mcpToken = "";
	let secondPromptResolve: ((v: any) => void) | undefined;

	const handle = createAgyNativeProvider({
		cacheDir: join(dir, "cache"),
		geminiDir: join(dir, "gemini"),
		mcpToolPatterns: ["slow_tool"],
		mcpPreDetachMs: 40,
		getAvailableTools: () => [{ name: "slow_tool", description: "slow", parameters: { type: "object", properties: {} } as never }],
		installGate: () => {},
		canRequestPiApproval: () => true,
		createTransport: () => ({
			ensureReady: async () => ({
				protocolVersion: 1, name: "mock", version: "1.6.2", authMethods: [],
				supportsResume: true, supportsClose: true, supportsSystemPromptAppend: true,
			}),
			createSession: async (opts) => {
				mcpUrl = opts.mcpServers![0]!.url;
				mcpToken = opts.mcpServers![0]!.headers[0]!.value;
				return { sessionId: "s1", config: { model: undefined, thoughtLevel: undefined, availableModelVariants: [] } };
			},
			resumeSession: async () => ({ sessionId: "s1", config: { model: undefined, thoughtLevel: undefined, availableModelVariants: [] } }),
			closeSession: async () => {},
			sessionConfig: () => undefined,
			setConfigOption: async () => ({ model: undefined, thoughtLevel: undefined, availableModelVariants: [] }),
			setUpdateListener: (_sid, l) => { listener = l; },
			prompt: async (req) => {
				prompts.push({ prompt: req.prompt, steer: req.steer });
				if (prompts.length === 1) {
					// Trigger MCP tool call that will pre-detach at 40ms
					const res = await fetch(mcpUrl, {
						method: "POST",
						headers: { "content-type": "application/json", [MCP_TOKEN_HEADER]: mcpToken },
						body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "slow_tool", arguments: {} } }),
					});
					const json = (await res.json()) as any;
					assert.match(json.result.content[0].text, /follow-up message/);
					listener?.({ type: "agent_message_chunk", text: "Waiting on slow_tool..." }, {});
					return { stopReason: "end_turn", usage: undefined };
				}
				return await new Promise((resolve) => {
					secondPromptResolve = resolve;
					listener?.({ type: "agent_message_chunk", text: "Got late result!" }, {});
					resolve({ stopReason: "end_turn", usage: undefined });
				});
			},
			cancel: () => {},
			dispose: () => {},
		}),
	});
	t.after(() => handle.dispose());
	handle.syncSession({ piSessionId: "p1", cwd: dir });
	const model = BASELINE_MODELS[0] as Model<"agy-native">;

	const c1 = new AbortController();
	handle.expectLiveRequest(c1.signal);
	const m1: Message = { role: "user", content: "run slow tool", timestamp: 1 };
	const r1 = await handle.provider
		.streamSimple(model, { messages: [m1] } as TranscriptContext, { signal: c1.signal, sessionId: "p1", onProviderStreamEvent: () => {} })
		.result();
	assert.equal(r1.stopReason, "toolUse");
	const toolCall = r1.content.find((p) => p.type === "toolCall");
	assert.ok(toolCall && toolCall.type === "toolCall");

	// Wait past preDetachMs (40ms) so MCP call detaches and Agy finishes interim turn
	await new Promise((r) => setTimeout(r, 80));

	// Now Pi's slow_tool finishes and resumes the parked turn
	const c2 = new AbortController();
	handle.expectLiveRequest(c2.signal);
	const toolRes: Message = {
		role: "toolResult",
		toolCallId: toolCall.id,
		toolName: "slow_tool",
		content: [{ type: "text", text: "FINAL_SLOW_OUTPUT" }],
		isError: false,
		timestamp: 2,
	};
	const r2 = await handle.provider
		.streamSimple(model, { messages: [m1, r1, toolRes] } as TranscriptContext, { signal: c2.signal, sessionId: "p1", onProviderStreamEvent: () => {} })
		.result();
	assert.equal(r2.stopReason, "stop");
	assert.equal(prompts.length, 2);
	assert.match(JSON.stringify(prompts[1]!.prompt), /FINAL_SLOW_OUTPUT/);
	void secondPromptResolve;
});
