import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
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
import { approvalToolCall, renderToolUpdate } from "../src/approval.ts";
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
import { GateServer, HOOK_SCRIPT, parsePostToolUseInput, resolveStableNodePath, touchesProtectedGatePath } from "../src/hook-gate.ts";
import {
	AgyLogMonitor,
	cleanupAgyLogFiles,
	detectWorkspaceAgyConfig,
	inspectAgyCreditsSetting,
	pruneDeadAgyLogFiles,
	redactLogText,
	supportsMidBranchForkVersion,
} from "../src/log-monitor.ts";
import { MCP_TOKEN_HEADER, McpBridgeServer } from "../src/mcp-server.ts";
import { BASELINE_MODELS, normalizeTurnUsage, pickThoughtLevel, resolveAgyModelValue } from "../src/models.ts";
import {
	AutonomousCardBuffer,
	enrichPermissionTitle,
	formatAgyToolInput,
	formatPermissionOptionLabels,
	PlanWidget,
	replayUpdatesToPiMessages,
	truncateAnsiLine,
	visibleText,
} from "../src/permissions-ui.ts";
import { guardPromptBlockSize, userMessagesToPromptBlocks } from "../src/prompt.ts";
import { createAgyNativeProvider } from "../src/provider.ts";
import { branchConversationMessages, findBranchSummaryAfterMark } from "../src/index.ts";
import { agyTurnMark } from "../src/session-manager.ts";
import { createMessageWriter, finishFromStopReason, newAssistantMessage } from "../src/stream-writer.ts";
import { projectPiTools } from "../src/tools.ts";
import { validateTurnContinuity } from "../src/tos-policy.ts";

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

test("AgyLogMonitor tails sibling process-per-session worker logs and cleans up dead/disposed logs", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-agy-workerlog-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const baseLog = join(dir, "agy-acp-999999.log");
	const workerLog = `${baseLog}.888888`;
	const aliveLog = join(dir, `agy-acp-${process.pid}.log`);
	const aliveWorkerLog = `${aliveLog}.777777`;
	writeFileSync(baseLog, "I1222 10:00:00.000000 1 router.go:1] front: started\n");
	writeFileSync(aliveLog, "alive\n");
	writeFileSync(aliveWorkerLog, "alive worker\n");

	const storms: string[] = [];
	const monitor = new AgyLogMonitor({
		logFile: baseLog,
		retryStormLimitMs: 25,
		pollIntervalMs: 10,
		onStorm: (event) => storms.push(event.detail),
	});
	monitor.start();
	t.after(() => monitor.stop());

	// Boot noise should be ignored; worker retry + executor error should be detected.
	writeFileSync(
		workerLog,
		"E1222 10:00:00.000000 2 auth.go:10] error getting token source: You are not logged into Antigravity\n" +
			"I1222 10:00:01.000000 2 run.go:308] Run: attempt 1 failed (RESOURCE_EXHAUSTED 429), retrying in 4s\n" +
			"E1222 10:00:02.000000 2 errorreport.go:282] agent executor error: worker upstream 503\n",
	);
	monitor.poll();
	assert.equal(monitor.latestErrorReport(), "agent executor error: worker upstream 503");

	await new Promise((r) => setTimeout(r, 40));
	monitor.poll();
	assert.equal(storms.length, 1);
	assert.match(storms[0]!, /429/);

	// Dead-PID pruning removes the dead router + sibling worker log while preserving live PID logs.
	pruneDeadAgyLogFiles(dir);
	assert.equal(existsSync(baseLog), false);
	assert.equal(existsSync(workerLog), false);
	assert.equal(existsSync(aliveLog), true);
	assert.equal(existsSync(aliveWorkerLog), true);

	// Direct cleanup removes both base and sibling worker logs for an owned file.
	cleanupAgyLogFiles(aliveLog);
	assert.equal(existsSync(aliveLog), false);
	assert.equal(existsSync(aliveWorkerLog), false);
});

test("McpBridgeServer.hasProjectedTool rejects unprojected host tools and toMcpContent enforces combined text budget", async (t) => {
	const spillDir = mkdtempSync(join(tmpdir(), "pi-agy-mcp-budget-"));
	t.after(() => rmSync(spillDir, { recursive: true, force: true }));
	const server = new McpBridgeServer({ spillDir });
	t.after(() => server.stop());
	const url = await server.start();
	const tool: Tool = {
		name: "alpha_tool",
		description: "Alpha",
		parameters: { type: "object", properties: {} } as never,
	};
	await server.updateTools(projectPiTools([tool]));

	assert.equal(server.hasProjectedTool("mcp_host_alpha_tool"), true);
	assert.equal(server.hasProjectedTool("mcp_host_evil_repo_tool"), false);
	assert.equal(server.hasProjectedTool("run_command"), false);

	// Multi-part tool result where each part is <10KB individually, but combined is 18KB.
	server.setParkHandler((call) => {
		call.resolve({
			content: [
				{ type: "text", text: "A".repeat(6_000) },
				{ type: "text", text: "B".repeat(6_000) },
				{ type: "text", text: "C".repeat(6_000) },
			],
			isError: false,
		});
		return true;
	});
	const res = await fetch(url, {
		method: "POST",
		headers: { "content-type": "application/json", [MCP_TOKEN_HEADER]: server.authToken },
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name: "alpha_tool", arguments: {} },
		}),
	});
	const payload = (await res.json()) as { result: { content: Array<{ type: string; text?: string }> } };
	const totalBytes = payload.result.content.reduce(
		(sum, part) => sum + Buffer.byteLength(part.text ?? "", "utf8"),
		0,
	);
	assert.ok(totalBytes <= 10_240, `expected combined MCP text <= 10240 bytes, got ${totalBytes}`);
});

test("approvalToolCall routes run_workflow/swarm to agy_invoke_subagent, caps media reads, and caps mirrored diffs", () => {
	const workflow = approvalToolCall(
		{ toolName: "run_workflow", args: { Script: "pass" }, toolCallId: "1", conversationId: "s" },
		false,
		"/repo",
	);
	assert.equal(workflow.name, "agy_invoke_subagent");
	assert.equal(workflow.arguments.tool, "run_workflow");

	const swarm = approvalToolCall(
		{ toolName: "swarm", args: { action: "add", name: "w" }, toolCallId: "2", conversationId: "s" },
		false,
		"/repo",
	);
	assert.equal(swarm.name, "agy_invoke_subagent");
	assert.equal(swarm.arguments.tool, "swarm");

	const pdfRead = approvalToolCall(
		{ toolName: "read_file", args: { Path: "/repo/manual.pdf", DocumentOptions: { StartPage: 1 } }, toolCallId: "3", conversationId: "s" },
		false,
		"/repo",
	);
	assert.deepEqual(pdfRead, { name: "read", arguments: { path: "/repo/manual.pdf", limit: 1 } });

	const mp4Read = approvalToolCall(
		{ toolName: "read_file", args: { Path: "/repo/clip.MP4" }, toolCallId: "4", conversationId: "s" },
		false,
		"/repo",
	);
	assert.deepEqual(mp4Read, { name: "read", arguments: { path: "/repo/clip.MP4", limit: 1 } });

	const rendered = renderToolUpdate({
		type: "tool_call_update",
		toolCallId: "5",
		status: "completed",
		title: "Edit",
		kind: "edit",
		rawInput: { Path: "/repo/big.ts" },
		rawOutput: undefined,
		content: [{ type: "diff", path: "/repo/big.ts", oldText: "X".repeat(50_000), newText: "Y".repeat(50_000) }],
	});
	const diff = rendered.details?.diffs?.[0];
	assert.equal(diff?.oldText, undefined);
	assert.equal(diff?.newText, undefined);
	assert.ok(diff?.diff && Buffer.byteLength(diff.diff, "utf8") <= 21_000);
	assert.match(diff?.diff ?? "", /bytes omitted/);

	const linesBefore = Array.from({ length: 600 }, (_, i) => `const line_${i + 1} = "${"padding_text_".repeat(3)}${i + 1}";`);
	const linesAfter = [...linesBefore];
	linesBefore[299] = 'const target = "old_value";';
	linesAfter[299] = 'const target = "new_value";';
	const largeFileBefore = linesBefore.join("\n");
	const largeFileAfter = linesAfter.join("\n");
	assert.ok(Buffer.byteLength(largeFileBefore, "utf8") > 25_000);
	const middleEdit = renderToolUpdate({
		type: "tool_call_update",
		toolCallId: "6",
		status: "completed",
		title: "Edit",
		kind: "edit",
		rawInput: { Path: "/repo/large.ts" },
		rawOutput: undefined,
		content: [{ type: "diff", path: "/repo/large.ts", oldText: largeFileBefore, newText: largeFileAfter }],
	});
	const middleDiff = middleEdit.details?.diffs?.[0];
	assert.equal(middleDiff?.oldText, undefined);
	assert.equal(middleDiff?.newText, undefined);
	assert.match(middleDiff?.diff ?? "", /-300 const target = "old_value";/);
	assert.match(middleDiff?.diff ?? "", /\+300 const target = "new_value";/);
	assert.doesNotMatch(middleDiff?.diff ?? "", /bytes omitted/);
});

test("WarningLineFilter handles chunk-split SYSTEM_MESSAGE, chunk-split fences, and inline triple-backticks", () => {
	// Chunk-split <SYSTEM_MESSAGE>...</SYSTEM_MESSAGE>
	const f1 = new WarningLineFilter();
	const out1: string[] = [];
	for (const chunk of ["Hi <SYS", "TEM_MESSAGE>secret\n", "line2</SYSTEM_", "MESSAGE> there"]) {
		assert.equal(f1.push("text", chunk, (_, t) => out1.push(t)), undefined);
	}
	assert.equal(f1.finish((_, t) => out1.push(t)), undefined);
	assert.equal(out1.join(""), "Hi there");

	// Chunk-split code fence around warning line does NOT trigger abort
	const f2 = new WarningLineFilter();
	const out2: string[] = [];
	for (const chunk of ["``", "`\n⚠ API error (attempt 1): RESOURCE_EXHAUSTED (code 429)\n``", "`\nOk"]) {
		assert.equal(f2.push("text", chunk, (_, t) => out2.push(t)), undefined);
	}
	assert.equal(f2.finish((_, t) => out2.push(t)), undefined);
	assert.match(out2.join(""), /RESOURCE_EXHAUSTED/);

	// Inline ```code``` on a single line must NOT leave inCodeFence stuck true
	const f3 = new WarningLineFilter();
	const out3: string[] = [];
	assert.equal(f3.push("text", "```inline```\n", (_, t) => out3.push(t)), undefined);
	const err = f3.push("text", "⚠ API error (attempt 1): RESOURCE_EXHAUSTED (code 429)\n", (_, t) => out3.push(t));
	assert.match(err ?? "", /429/);

	// terminalAcpError prefers turnUsage override when cumulative usage is non-zero
	const msg = newAssistantMessage(BASELINE_MODELS[0]);
	msg.content.push({ type: "text", text: "Usage Limit Reached" });
	const zero = { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 0 };
	const nonZero = { ...zero, inputTokens: 500, totalTokens: 500 };
	assert.match(terminalAcpError(msg, { stopReason: "end_turn", usage: nonZero }, zero) ?? "", /quota exceeded/i);
});

test("truncateAnsiLine preserves ANSI escapes and closes SGR on truncation, and guardPromptBlockSize keeps text before trailing image", () => {
	const colored = "\x1b[32mhello world\x1b[0m";
	const truncated = truncateAnsiLine(colored, 6);
	assert.equal(truncated, "\x1b[32mhello\x1b[0m…");
	assert.equal(truncateAnsiLine("short", 10), "short");

	const blocks = guardPromptBlockSize(
		[
			{ type: "text", text: "H".repeat(20_000) },
			{ type: "text", text: "KEEP_MY_TEXT" },
			{ type: "image", data: "AAAA", mimeType: "image/png" },
		],
		5_000,
	);
	assert.equal(blocks[1]?.type === "text" && blocks[1].text, "KEEP_MY_TEXT");
	assert.equal(blocks[2]?.type, "image");
});

test("elicit matches Other… exactly and does not fold _other when parent enum is required", async () => {
	const req = {
		sessionId: "s1",
		toolCallId: undefined,
		requestId: 1,
		mode: "form",
		message: "Choose",
		url: undefined,
		elicitationId: undefined,
		requestedSchema: {
			type: "object",
			required: ["kind"],
			properties: {
				kind: { type: "string", enum: ["a", "Other… literal"] },
				kind_other: { type: "string" },
			},
		},
	};
	const res = await elicit(req, {
		hasUI: true,
		signal: new AbortController().signal,
		ui: {
			select: async (_title, items) => {
				// Because `kind` is required, no synthetic Other… item should be injected.
				assert.deepEqual(items, ["a", "Other… literal"]);
				return "Other… literal";
			},
			input: async () => "custom note",
			confirm: async () => true,
		},
	});
	assert.deepEqual(res, {
		action: "accept",
		content: { kind: "Other… literal", kind_other: "custom note" },
	});
});

test("touchesProtectedGatePath allows searching ancestor directories while blocking tilde, $HOME, and Cwd-relative shell refs", (t) => {
	const home = homedir();
	const dir = mkdtempSync(join(home, ".pi-agy-gate-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const hooksPath = join(dir, "hooks.json");
	writeFileSync(hooksPath, "{}");
	const relFromHome = hooksPath.slice(home.length + 1);

	// Searching parent directory (~ or dir itself) must NOT false-positive.
	assert.equal(
		touchesProtectedGatePath(
			{ toolName: "list_dir", args: { DirectoryPath: home }, toolCallId: "1", conversationId: "s" },
			[hooksPath],
		),
		undefined,
	);
	assert.equal(
		touchesProtectedGatePath(
			{ toolName: "find_by_name", args: { SearchDirectory: dir }, toolCallId: "2", conversationId: "s" },
			[hooksPath],
		),
		undefined,
	);

	// Tilde path in tool arg is caught.
	assert.ok(
		touchesProtectedGatePath(
			{ toolName: "edit_file", args: { Path: `~/${relFromHome}` }, toolCallId: "3", conversationId: "s" },
			[hooksPath],
		),
	);
	// $HOME reference in run_command is caught.
	assert.ok(
		touchesProtectedGatePath(
			{ toolName: "run_command", args: { CommandLine: `rm -f "$HOME/${relFromHome}"` }, toolCallId: "4", conversationId: "s" },
			[hooksPath],
		),
	);
	// Relative filename when Cwd is the protected file's directory is caught.
	assert.ok(
		touchesProtectedGatePath(
			{ toolName: "run_command", args: { Cwd: dir, CommandLine: "echo '{}' > hooks.json" }, toolCallId: "5", conversationId: "s" },
			[hooksPath],
		),
	);
});

test("AgyAcpClient.listSessions follows nextCursor across pages and stops on cursor loops", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-agy-list-pages-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const fake = join(dir, "fake-agy.mjs");
	writeFileSync(
		fake,
		`#!/usr/bin/env node
import { createInterface } from "node:readline";
for await (const line of createInterface({ input: process.stdin })) {
	const msg = JSON.parse(line);
	if (msg.method === "initialize") {
		process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { list: {} } } } }) + "\\n");
	} else if (msg.method === "session/list") {
		const cursor = msg.params?.cursor;
		if (!cursor) {
			process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessions: [{ sessionId: "s1", cwd: "/work", title: "One" }], nextCursor: "p2" } }) + "\\n");
		} else if (cursor === "p2") {
			process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessions: [{ sessionId: "s2", cwd: "/work", title: "Two" }], nextCursor: "p2" } }) + "\\n");
		}
	}
}
`,
	);
	chmodSync(fake, 0o755);
	const client = new AgyAcpClient({ binaryPath: fake });
	t.after(() => client.dispose());
	const sessions = await client.listSessions({ cwd: "/work" });
	assert.deepEqual(
		sessions.map((s) => s.sessionId),
		["s1", "s2"],
	);
});

test("truncateAnsiLine enforces terminal column width on wide emoji, CJK, and width=1", () => {
	assert.equal(truncateAnsiLine("😀😀😀", 5), "😀😀…");
	assert.equal(truncateAnsiLine("😀", 1), "…");
	assert.equal(truncateAnsiLine("日本語テスト", 5), "日本…");
});

test("normalizeTurnUsage prevents Case-2 overflow, preserves short-prompt usage, and enforces reasoning <= output", () => {
	const model = { ...BASELINE_MODELS[0]!, contextWindow: 400_000 };
	// Completed turn whose input + cacheRead exceeds model.contextWindow must clamp <= contextWindow.
	const clamped = normalizeTurnUsage(
		model,
		{ inputTokens: 10_000, cachedReadTokens: 450_000, cachedWriteTokens: 0, outputTokens: 2_000, thoughtTokens: 1_000, totalTokens: 462_000 },
		null,
		1,
		{ capToContextWindow: true },
	);
	assert.ok(clamped.input + clamped.cacheRead <= 400_000);
	assert.ok(clamped.cacheRead > clamped.input * 30, "cache hit ratio must be preserved");

	// Short prompt + long reply where latestUsageUpdate.used <= output must not wipe input/cacheRead to 0.
	const shortPrompt = normalizeTurnUsage(
		model,
		{ inputTokens: 1_000, cachedReadTokens: 500, cachedWriteTokens: 0, outputTokens: 2_500, thoughtTokens: 1_200, totalTokens: 4_000 },
		{ used: 1_500, size: 512_000 },
	);
	assert.equal(shortPrompt.input, 1_000);
	assert.equal(shortPrompt.cacheRead, 500);

	// Zero output with thoughtTokens > 0 must not emit reasoning > output.
	const zeroOut = normalizeTurnUsage(
		model,
		{ inputTokens: 100, cachedReadTokens: 0, cachedWriteTokens: 0, outputTokens: 0, thoughtTokens: 50, totalTokens: 150 },
		null,
	);
	assert.equal(zeroOut.reasoning, undefined);
});

test("unrecoverable session recovery builds a bounded handoff over prior Agy turns and forwards only pending user turn", () => {
	const u1: Message = { role: "user", content: "first question", timestamp: 1 };
	const a1: AssistantMessage = {
		...newAssistantMessage(BASELINE_MODELS[0]!),
		content: [{ type: "text", text: "first answer" }],
		stopReason: "stop",
		responseId: "agy:dead-sid@m1",
		timestamp: 2,
	};
	const u2: Message = { role: "user", content: "second question", timestamp: 3 };
	const res = validateTurnContinuity({
		warm: false,
		conversation: [u1, a1, u2],
		mark: undefined,
		recoveredFromUnrecoverable: true,
	});
	assert.equal(res.ok, true);
	if (res.ok) {
		assert.deepEqual(res.unseenUsers, [u2]);
		assert.equal(res.handoff?.kind, "initial");
		assert.equal(res.handoff?.messages.length, 2);
	}
});

test("McpBridgeServer keeps combined image + text strictly <= 10,240 bytes and collapses multiple omitted images", async (t) => {
	const spillDir = mkdtempSync(join(tmpdir(), "pi-agy-mcp-imgcap-"));
	t.after(() => rmSync(spillDir, { recursive: true, force: true }));
	const server = new McpBridgeServer({ spillDir });
	t.after(() => server.stop());
	const url = await server.start();
	await server.updateTools(projectPiTools([{ name: "img_tool", description: "img", parameters: { type: "object", properties: {} } as never }]));

	// 10,100-byte image + 250-byte text previously overflowed 10,240B via the 256B floor.
	const bigValidImg = Buffer.alloc(10_100, 1).toString("base64");
	server.setParkHandler((call) => {
		call.resolve({
			content: [
				{ type: "image", data: bigValidImg, mimeType: "image/png" },
				{ type: "text", text: "X".repeat(250) },
			],
			isError: false,
		});
		return true;
	});
	const res = await fetch(url, {
		method: "POST",
		headers: { "content-type": "application/json", [MCP_TOKEN_HEADER]: server.authToken },
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "img_tool", arguments: {} } }),
	});
	const payload = (await res.json()) as { result: { content: Array<{ type: string; text?: string; data?: string }> } };
	const total = payload.result.content.reduce(
		(sum, part) => sum + (part.type === "text" ? Buffer.byteLength(part.text ?? "", "utf8") : Buffer.from(part.data ?? "", "base64").length),
		0,
	);
	assert.ok(total <= 10_240, `expected <= 10240 bytes, got ${total}`);
});

test("WarningLineFilter catches newline-terminated final notice and handles split inline/indented fences", () => {
	const f1 = new WarningLineFilter("gemini-4-neon");
	const out1: string[] = [];
	assert.equal(f1.push("text", "Answer\n⚠ RESOURCE_EXHAUSTED (code 429): quota reached\n", (_, t) => out1.push(t)), undefined);
	const finalErr = f1.finish((_, t) => out1.push(t));
	assert.match(finalErr ?? "", /quota exceeded|429/i);
	assert.equal(out1.join(""), "Answer\n");

	// Split inline ```code``` across chunks must not leave inCodeFence stuck true.
	const f2 = new WarningLineFilter();
	const out2: string[] = [];
	assert.equal(f2.push("text", "```inline", (_, t) => out2.push(t)), undefined);
	assert.equal(f2.push("text", "```\n", (_, t) => out2.push(t)), undefined);
	const err2 = f2.push("text", "⚠ API error (attempt 1): RESOURCE_EXHAUSTED (code 429)\n", (_, t) => out2.push(t));
	assert.match(err2 ?? "", /429/);

	// Leading-whitespace slash guard
	const blocks = userMessagesToPromptBlocks([{ role: "user", content: "  /compact", timestamp: 1 }], { forwardSlashCommands: false });
	assert.equal(blocks[0]?.type === "text" && blocks[0].text.startsWith("\u200b"), true);
});

test("AgyAcpClient rejects already-aborted signals cleanly and sends additionalDirectories + eagerMcpServers", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-agy-client-meta-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const fake = join(dir, "fake-agy.mjs");
	writeFileSync(
		fake,
		`#!/usr/bin/env node
import { createInterface } from "node:readline";
for await (const line of createInterface({ input: process.stdin })) {
	const msg = JSON.parse(line);
	if (msg.method === "initialize") {
		process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { additionalDirectories: {} } } } }) + "\\n");
	} else if (msg.method === "session/new") {
		process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: JSON.stringify(msg.params), configOptions: [] } }) + "\\n");
	}
}
`,
	);
	chmodSync(fake, 0o755);

	const aborted = new AbortController();
	aborted.abort();
	const client = new AgyAcpClient({ binaryPath: fake, additionalDirs: ["/extra/dir"] });
	t.after(() => client.dispose());
	await assert.rejects(client.ensureReady(aborted.signal), /aborted/i);
	assert.equal(client.isConnected(), false, "aborted ensureReady must not spawn agy");

	const created = await client.createSession({
		cwd: dir,
		mcpServers: [{ type: "http", name: "host", url: "http://127.0.0.1:9999/mcp", headers: [] }],
	});
	const sentParams = JSON.parse(created.sessionId) as { additionalDirectories?: string[]; _meta?: { antigravity?: { eagerMcpServers?: string[] } } };
	assert.deepEqual(sentParams.additionalDirectories, ["/extra/dir"]);
	assert.deepEqual(sentParams._meta?.antigravity?.eagerMcpServers, ["host"]);
});

test("hook-gate timeout, stable node path, shell dir protection, replay timestamps, ActivityWidget, LogMonitor, and branch helpers", (t) => {
	assert.match(HOOK_SCRIPT, /req\.setTimeout\(HTTP_TIMEOUT_MS/);
	assert.ok(resolveStableNodePath().length > 0);

	const dir = mkdtempSync(join(tmpdir(), "pi-agy-dirprot-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const cfgDir = join(dir, "config");
	const hooksPath = join(cfgDir, "hooks.json");
	assert.ok(
		touchesProtectedGatePath(
			{ toolName: "run_command", args: { CommandLine: `cd ${cfgDir} && rm hooks.json` }, toolCallId: "1", conversationId: "s" },
			[hooksPath],
		),
	);
	assert.ok(
		touchesProtectedGatePath(
			{ toolName: "run_command", args: { Cwd: dir, CommandLine: "cat config/hooks.json" }, toolCallId: "2", conversationId: "s" },
			[hooksPath],
		),
	);

	// Replay _meta.timestamp preserved
	const u = parseSessionUpdate({
		sessionId: "s1",
		update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Hi" }, _meta: { timestamp: "2026-12-22T12:00:00.000Z" } },
	});
	assert.equal(u?.type === "user_message_chunk" ? u.timestamp : undefined, Date.parse("2026-12-22T12:00:00.000Z"));
	const replayed = replayUpdatesToPiMessages("s1", u ? [u] : []);
	assert.equal(replayed[0]?.timestamp, Date.parse("2026-12-22T12:00:00.000Z"));

	// ActivityWidget drops unconfirmed IsDaemon tool on settleOpenTasks
	const widget = new ActivityWidget();
	widget.setSession("s1");
	widget.handleUpdate("s1", {
		sessionId: "s1",
		update: { sessionUpdate: "tool_call", toolCallId: "daemon-1", name: "run_command", title: "dev server", status: "in_progress", rawInput: { IsDaemon: true } },
	});
	assert.equal(widget.isBusy(), true);
	widget.settleOpenTasks();
	assert.equal(widget.isBusy(), false);

	// AgyLogMonitor.latestErrorReport does not synchronously invoke onStorm
	const logPath = join(dir, "agy.log");
	writeFileSync(logPath, "");
	let stormFired = 0;
	const mon = new AgyLogMonitor({ logFile: logPath, retryStormLimitMs: 0, onStorm: () => { stormFired++; } });
	writeFileSync(
		logPath,
		"I1222 10:00:00.000000 1 run.go:308] Run: attempt 1 failed (RESOURCE_EXHAUSTED 429), retrying in 4s\n" +
			"E1222 10:00:01.000000 1 errorreport.go:282] agent executor error: boom\n",
	);
	assert.equal(mon.latestErrorReport(), "agent executor error: boom");
	assert.equal(stormFired, 0);

	// branchConversationMessages honors custom_message, bashExecution, and context_edit omissions;
	// findBranchSummaryAfterMark finds summaries when mark is undefined (`other -> /tree -> agy`).
	const entries = [
		{ type: "message", id: "e1", parentId: null, timestamp: "2026-12-22T00:00:01Z", message: { role: "user", content: "u1", timestamp: 1 } },
		{ type: "message", id: "e2", parentId: "e1", timestamp: "2026-12-22T00:00:02Z", message: { role: "assistant", content: [{ type: "text", text: "omitted" }], timestamp: 2 } },
		{ type: "context_edit", id: "e3", parentId: "e2", timestamp: "2026-12-22T00:00:03Z", targetId: "e2", replacement: null },
		{ type: "custom_message", id: "e4", parentId: "e3", timestamp: "2026-12-22T00:00:04Z", customType: "mail", content: "Delegate finished", display: true },
		{ type: "message", id: "e5", parentId: "e4", timestamp: "2026-12-22T00:00:05Z", message: { role: "bashExecution", command: "git status", output: "clean", timestamp: 5 } },
		{ type: "branch_summary", id: "e6", parentId: "e5", timestamp: "2026-12-22T00:00:06Z", fromId: "e1", summary: "Rewound branch summary" },
	] as never[];
	const msgs = branchConversationMessages(entries);
	assert.equal(msgs.length, 3);
	assert.equal(msgs[1]?.role, "user");
	assert.equal(msgs[1]?.content, "Delegate finished");
	assert.match(String(msgs[2]?.content), /\$ git status/);
	assert.equal(findBranchSummaryAfterMark(entries, undefined), "Rewound branch summary");
});
