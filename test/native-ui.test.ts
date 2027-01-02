import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { stripVTControlCharacters } from "node:util";
import type { ExtensionUIContext, ToolDefinition } from "@earendil-works/pi-coding-agent";

const home = mkdtempSync(join(tmpdir(), "pi-agy-ui-"));
const agentDir = join(home, "agent");
const binary = join(home, "agy.mjs");
const previousEnv = process.env;
after(() => {
	process.env = previousEnv;
	rmSync(home, { recursive: true, force: true });
});
// The extension uses getAgentDir(), independently of the SDK's agentDir option.
process.env = {
	PATH: previousEnv.PATH, HOME: home, PI_CODING_AGENT_DIR: agentDir,
	PI_OFFLINE: "1", PI_AGY_ACP_LIVE: "0", PI_AGY_ACP_BIN: binary,
};
writeFileSync(binary, `#!/usr/bin/env node
import { createInterface } from "node:readline";
const send = (message) => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
const sessionId = "fake";
const update = (sessionUpdate, fields) => send({ method: "session/update", params: { sessionId, update: { sessionUpdate, ...fields } } });
let promptId;
let checkId;
const replies = {};
const form = (id, message, sid) => send({ id, method: "elicitation/create", params: {
	sessionId: sid, message, requestedSchema: { type: "object", properties: {} },
} });
const finish = (id, text) => {
	update("agent_message_chunk", { content: { type: "text", text } });
	send({ id, result: { stopReason: "end_turn" } });
};
const report = () => {
	if (checkId !== undefined && replies[9004]) finish(checkId, JSON.stringify(replies[9004]));
};
for await (const line of createInterface({ input: process.stdin })) {
	const { id, method, params, result } = JSON.parse(line);
	if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
	else if (method === "session/new") send({ id, result: { sessionId, configOptions: [] } });
	else if (method === "session/prompt") {
		const text = params.prompt.at(-1)?.text;
		if (text === "continue") {
			finish(id, JSON.stringify(params.prompt));
			continue;
		}
		if (text === "background receipts") {
			const args = { CommandLine: "echo private-command", WaitMsBeforeAsync: 500 };
			const approve = async (id, name, args) => {
				update("tool_call", { toolCallId: id, name, status: "pending", rawInput: args });
				const gate = await fetch(process.env.PI_AGY_GATE_URL, { method: "POST", body: JSON.stringify({
					conversationId: sessionId, toolCall: { id, name, args },
				}) });
				if ((await gate.json()).decision !== "auto_approve") throw new Error("unexpected denial");
			};
			const status = async (id, TaskId, rawOutput) => {
				await approve(id, "manage_task", { Action: "status", TaskId });
				update("tool_call_update", { toolCallId: id, status: "completed", rawOutput });
			};
			await approve("cmd-7", "run_command", args);
			update("tool_call_update", { toolCallId: "cmd-7", status: "in_progress" });
			const taskId = "fake/task-123";
			update("state_update", { background: [{ type: "tool_call", toolCallId: "cmd-7", taskId }] });
			await status("running", taskId, { output: " " });
			await status("other", "another/task-123");
			for (let i = 0; i < 2; i++) update("tool_call_update", {
				toolCallId: "cmd-7", status: "completed", rawOutput: { exit_code: 7, output: "private-result" },
			});
			await status("terminal", taskId);
			await status("explicit", taskId, { output: "native response" });
			finish(id, "Background checks finished");
			continue;
		}
		if (text === "native actions" || text === "native result states") {
			const actions = text === "native actions" ? [
				["update_steps", { steps: [
					{ title: "private step", status: "done" }, { title: "two", status: "pending" }, { title: "three", status: "in_progress" },
				] }],
				["ask_question", { questions: [{ title: "private question" }] }],
				["search_web", { query: "adapter docs" }],
				["manage_task", { Action: "status", TaskId: "task-1" }],
				["invoke_subagent", { Prompt: "private instructions" }],
				["send_message", { Message: "private message" }],
			] : [
				["search_web", { query: "adapter docs" }, { status: "completed", rawOutput: { output: " " }, content: [
					{ type: "content", content: { type: "text", text: "Result: adapter reference" } },
				] }],
				["ask_question", {}, { status: "failed" }],
				["unknown_native", {}],
			];
			for (const [name, args, terminal = { status: "completed" }] of actions) {
				update("tool_call", { toolCallId: name, status: "pending" });
				const gate = await fetch(process.env.PI_AGY_GATE_URL, { method: "POST", body: JSON.stringify({
					conversationId: sessionId, toolCall: { id: name, name, args },
				}) });
				if ((await gate.json()).decision !== "auto_approve") throw new Error("unexpected denial");
				update("tool_call_update", { toolCallId: name, status: "in_progress" });
				update("tool_call_update", { toolCallId: name, ...terminal });
			}
			finish(id, "All actions returned");
			continue;
		}
		if (text === "scope forms") {
			promptId = id;
			form(9002, "Unrelated form", "other");
			form(9003, "ID-less form");
			continue;
		}
		if (text === "finish with pending form") {
			form(9004, "Pending form", sessionId);
			finish(id, "Turn finished");
			continue;
		}
		if (text === "report pending reply") {
			checkId = id;
			report();
			continue;
		}
		promptId = id;
		send({ id: 9001, method: "elicitation/create", params: {
			sessionId, message: "Choose settings", mode: "form", requestedSchema: {
				type: "object", required: ["mode", "note"],
				properties: { mode: { type: "string", enum: ["fast", "safe"] }, note: { type: "string" } },
			},
		} });
	} else if (id === 9001) {
		update("agent_thought_chunk", { content: { type: "text", text: "Only reasoning." } });
		const toolCallId = "edit-1";
		update("tool_call", { toolCallId, kind: "edit", status: "pending", rawInput: { Path: "a.ts" } });
		const response = await fetch(process.env.PI_AGY_GATE_URL, { method: "POST", body: JSON.stringify({
			conversationId: sessionId, toolCall: { id: toolCallId, name: "edit_file", args: { Path: "a.ts" } },
		}) });
		const { decision } = await response.json();
		update("tool_call_update", { toolCallId, status: "in_progress", content: [
			{ type: "diff", path: "a.ts", oldText: "const x = 1;", newText: "const x = 2;" },
		] });
		update("tool_call_update", { toolCallId, status: "completed" });
		const args = { CommandLine: "check", Cwd: "/work" };
		update("tool_call", { toolCallId: "check", rawInput: args });
		const gate = await fetch(process.env.PI_AGY_GATE_URL, { method: "POST", body: JSON.stringify({
			conversationId: sessionId, toolCall: { id: "check", name: "run_command", args },
		}) });
		const command = await gate.json();
		if (command.decision === "deny") {
			send({ id: promptId, result: { stopReason: "cancelled" } });
			continue;
		}
		update("tool_call_update", { toolCallId: "check", status: "completed", rawOutput: { exit_code: 7, output: "check failed" } });
		update("agent_message_chunk", { content: { type: "text", text: JSON.stringify({ result, decision, command }) } });
		send({ id: promptId, result: { stopReason: "end_turn" } });
	} else if (id === 9002 || id === 9003) {
		replies[id] = result;
		if (replies[9002] && replies[9003]) finish(promptId, JSON.stringify([replies[9002], replies[9003]]));
	} else if (id === 9004) {
		replies[id] = result;
		report();
	} else if (id !== undefined) send({ id, result: {} });
}
`, { mode: 0o755 });

const { createAgentSession, DefaultResourceLoader, getAgentDir, initTheme, ModelRuntime, SessionManager, SettingsManager } =
	await import("@earendil-works/pi-coding-agent");
assert.equal(getAgentDir(), agentDir);
const { default: extension } = await import("../src/index.ts");
const { default: fakeModel } = await import("./fixtures/fake-model.ts");
const { newAssistantMessage } = await import("../src/stream-writer.ts");
const { AGY_TOOL_NAMES, renderBackgroundDetachedResult, renderToolUpdate } = await import("../src/approval.ts");
const { BASELINE_MODELS } = await import("../src/models.ts");
initTheme("dark");

async function setup(t: TestContext, ui: Partial<ExtensionUIContext> = {}) {
	const settingsManager = SettingsManager.inMemory();
	const resourceLoader = new DefaultResourceLoader({
		cwd: home, agentDir, settingsManager, extensionFactories: [extension, fakeModel],
		noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
	});
	await resourceLoader.reload();
	const { session } = await createAgentSession({
		cwd: home, agentDir, settingsManager, resourceLoader, sessionManager: SessionManager.inMemory(home),
		modelRuntime: await ModelRuntime.create({ refreshOnCreate: false, allowModelNetwork: false }),
		model: BASELINE_MODELS[0],
	});
	t.after(async () => {
		await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		session.dispose();
	});
	const uiContext = { ...session.extensionRunner.getUIContext(), ...ui };
	await session.bindExtensions({ mode: "rpc", uiContext });
	const fake = session.modelRuntime.getModel("fake", "model");
	const neon = session.modelRuntime.getModel("agy-native", "gemini-4-neon");
	const carbon = session.modelRuntime.getModel("agy-native", "gemini-4-carbon");
	assert.ok(fake && neon && carbon);
	await session.setModel(neon);
	return { session, fake, neon, carbon, theme: uiContext.theme };
}

function row(args: unknown, expanded = false, isError = false): Parameters<NonNullable<ToolDefinition["renderCall"]>>[2] {
	return {
		args, expanded, isError, cwd: home, toolCallId: "call", state: {}, lastComponent: undefined,
		argsComplete: true, executionStarted: true, isPartial: false, showImages: false, outputPad: 1,
		durationMs: undefined, invalidate() {}, keyHint: (_, action) => `ctrl+o ${action}`, keyText: () => "ctrl+o",
	};
}
const plain = (lines: readonly string[]) => lines.map((line) => stripVTControlCharacters(line).trimEnd()).join("\n");

test("Pi routes forms and approved edits through ACP, preserves highlighted diffs, and streams only thoughts as thinking", async (t) => {
	const signals: Array<AbortSignal | undefined> = [];
	const { session, theme } = await setup(t, {
		select: async (title, choices, opts) => {
			assert.match(title, /Choose settings/);
			assert.deepEqual(choices, ["fast", "safe"]);
			signals.push(opts?.signal);
			return "safe";
		},
		input: async (title, _, opts) => {
			assert.match(title, /note/);
			signals.push(opts?.signal);
			return "ship it";
		},
	});
	await session.prompt("ask");
	assert.ok(existsSync(join(agentDir, "agy-native/config/hooks.json")));
	assert.ok(existsSync(join(agentDir, "cache/agy-native/pi-gate-hook.mjs")));
	assert.deepEqual(JSON.parse(session.getLastAssistantText() ?? "null"), {
		result: { action: "accept", content: { mode: "safe", note: "ship it" } },
		decision: "auto_approve", command: { decision: "auto_approve" },
	});
	assert.ok(signals[0] instanceof AbortSignal && signals[0] === signals[1]);
	assert.deepEqual(session.messages.flatMap((m) => m.role === "assistant" ?
		m.content.flatMap((part) => part.type === "thinking" ? [part.thinking] : []) : []), ["Only reasoning."]);
	const [result, command] = session.messages.filter((m) => m.role === "toolResult");
	assert.ok(command?.isError);
	assert.partialDeepStrictEqual(command.details, { command: "check", cwd: "/work", exitCode: 7, output: "check failed" });
	assert.ok(result && result.toolName === "agy_edit" && !result.isError);
	const render = session.getToolDefinition(result.toolName)?.renderResult;
	assert.ok(render);
	const lines = render({ content: result.content, details: result.details }, { expanded: true, isPartial: false }, theme, row({ path: "a.ts" }, true)).render(80);
	assert.match(plain(lines), /a\.ts[\s\S]*-1 const x = 1;[\s\S]*\+1 const x = 2;/);
	assert.ok(lines.some((line) => line.includes(theme.getFgAnsi("toolDiffAdded"))));
	assert.ok(lines.some((line) => line.includes(theme.getFgAnsi("toolDiffRemoved"))));
});

test("background receipts distinguish a reported task ID from a tool call ID", () => {
	const tool = {
		type: "tool_call" as const, toolCallId: "tc-bg", name: "run_command", status: "in_progress",
		title: "npm run dev", rawInput: { CommandLine: "npm run dev" }, rawOutput: undefined, content: undefined,
	};
	const unknown = renderBackgroundDetachedResult(tool);
	assert.deepEqual(unknown.details, { task: { toolCallId: "tc-bg", status: "running" } });
	const known = renderBackgroundDetachedResult({ ...tool, rawOutput: { task_id: "daemon-3" } });
	assert.match(known.text, /background.*daemon-3/i);
	assert.deepEqual(known.details, { task: { toolCallId: "tc-bg", taskId: "daemon-3", status: "running" } });
});

test("background receipts preserve exact ACP task IDs and never copy commands or output", async (t) => {
	const { session } = await setup(t);
	await session.prompt("background receipts");
	assert.equal(session.getLastAssistantText(), "Background checks finished");
	const [detached, running, other, terminal, explicit] = session.messages.filter(m => m.role === "toolResult");
	const active = { toolCallId: "cmd-7", taskId: "fake/task-123", status: "running" };
	assert.partialDeepStrictEqual(detached.details, { task: active });
	assert.match(JSON.stringify(detached.content), /background.*fake\/task-123/i);
	assert.partialDeepStrictEqual(running.details, { task: active });
	assert.match(JSON.stringify(running.content), /last observed.*running/i);
	assert.deepEqual(other.details, { task: { status: "unknown", taskId: "another/task-123" } });
	assert.doesNotMatch(JSON.stringify(other.content), /running|fake\/task-123/);
	const failed = { ...active, status: "failed", exitCode: 7 };
	assert.partialDeepStrictEqual(terminal.details, { task: failed });
	assert.match(JSON.stringify(terminal.content), /failed.*exit 7/i);
	assert.deepEqual(explicit.content, [{ type: "text", text: "native response" }]);
	const receipts = session.sessionManager.getBranch().flatMap(entry =>
		entry.type === "custom" && entry.customType === "agy-native-task" ? [entry.data] : []);
	assert.equal(receipts.length, 1);
	assert.partialDeepStrictEqual(receipts[0], { acpSessionId: "fake", ...failed });
	assert.doesNotMatch(JSON.stringify([detached, running, other, terminal, receipts]), /private-/);
});

test("empty native completions describe the approved action without echoing private arguments", async (t) => {
	const { session } = await setup(t);
	await session.prompt("native actions");
	assert.equal(session.getLastAssistantText(), "All actions returned");
	const results = session.messages.filter(m => m.role === "toolResult").map(m =>
		m.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n"));
	assert.equal(results.length, 6);
	assert.match(results[0], /plan|steps/i);
	assert.match(results[0], /1 (?:completed|done)/i);
	assert.match(results[0], /1 pending/i);
	assert.match(results[0], /1 in progress/i);
	assert.match(results[1], /question/i);
	assert.match(results[2], /web search/i);
	assert.match(results[3], /task.*status/i);
	assert.doesNotMatch(results[3], /started|killed/i);
	assert.match(results[4], /subagent/i);
	assert.match(results[5], /message/i);
	assert.doesNotMatch(results.join("\n"), /private|adapter docs|task-1|\bDone\./i);
});

test("native output takes precedence and partial or failed calls do not report completion", async (t) => {
	const { session } = await setup(t);
	const progress: string[] = [];
	const unsubscribe = session.subscribe((event) => {
		if (event.type === "tool_execution_update") progress.push(JSON.stringify(event.partialResult));
	});
	await session.prompt("native result states");
	unsubscribe();
	assert.ok(progress.length > 0);
	assert.doesNotMatch(progress.join("\n"), /\b(?:done|completed)\b/i);
	const [search, failed, unknown] = session.messages.filter(m => m.role === "toolResult");
	assert.deepEqual(search?.content, [{ type: "text", text: "Result: adapter reference" }]);
	assert.equal(failed?.isError, true);
	assert.match(JSON.stringify(failed?.content), /failed/i);
	assert.doesNotMatch(JSON.stringify(failed?.content), /\b(?:done|completed)\b/i);
	assert.equal(unknown?.isError, false);
	assert.match(JSON.stringify(unknown?.content), /without output/i);
});

test("native completion uses ACP names and supported step counts when rendering ACP-only metadata", () => {
	const update = {
		type: "tool_call_update" as const, toolCallId: "plan", name: "update_steps", status: "completed",
		title: undefined, rawOutput: "", content: undefined,
	};
	const result = renderToolUpdate({ ...update, rawInput: {
		steps: [{ title: "private step", status: "in_progress" }, { status: "unsupported" }, null],
	} });
	assert.match(result.text, /plan|steps/i);
	assert.match(result.text, /1 in progress/i);
	assert.doesNotMatch(result.text, /private|unsupported/i);
	const absent = renderToolUpdate({ ...update, rawInput: { steps: "not a list" }, rawOutput: { output: " " } });
	assert.match(absent.text, /plan|steps/i);
	assert.doesNotMatch(absent.text, /\d/);
	const supplied = renderToolUpdate({ ...update, name: "ask_question", rawOutput: { answer: "blue" } });
	assert.deepEqual(JSON.parse(supplied.text), { answer: "blue" });
});

for (const duringCommand of [false, true]) {
	const when = duringCommand ? "during an Agy command" : "before the first Agy request";
	test(`Esc ${when} lets the next prompt continue without replaying the cancelled turn`, async (t) => {
		const { session } = await setup(t);
		const unsubscribe = session.subscribe((event) => {
			const commandStarted = event.type === "tool_execution_start" && event.toolName === "agy_command";
			if (duringCommand ? commandStarted : event.type === "turn_start") void session.abort();
		});
		await session.prompt("ask");
		unsubscribe();
		const cancelled = session.messages.at(-1);
		assert.ok(cancelled?.role === "assistant" && cancelled.stopReason === "aborted");

		await session.prompt("continue");
		const reply = session.messages.at(-1);
		assert.ok(reply?.role === "assistant");
		assert.equal(reply.stopReason, "stop", reply.errorMessage);
		assert.deepEqual(JSON.parse(session.getLastAssistantText() ?? "null"), [{ type: "text", text: "continue" }]);
	});
}

test("Pi displays ID-less forms but cancels forms for another ACP session during an Agy turn", async (t) => {
	const dialogs: string[] = [];
	const { session } = await setup(t, {
		confirm: async (_, message) => { dialogs.push(message); return true; },
	});
	await session.prompt("scope forms");
	assert.deepEqual(dialogs, ["ID-less form"]);
	assert.deepEqual(JSON.parse(session.getLastAssistantText() ?? "null"), [
		{ action: "cancel" }, { action: "accept", content: {} },
	]);
});

test("Pi cancels the wire reply when a pending form is answered after its Agy turn ends", async (t) => {
	const answer = Promise.withResolvers<boolean>();
	let dialogSignal: AbortSignal | undefined;
	const { session } = await setup(t, {
		confirm: async (_, message, opts) => {
			assert.equal(message, "Pending form");
			dialogSignal = opts?.signal;
			return answer.promise;
		},
	});
	await session.prompt("finish with pending form");
	assert.equal(session.getLastAssistantText(), "Turn finished");
	answer.resolve(true);
	await session.prompt("report pending reply");
	assert.deepEqual(JSON.parse(session.getLastAssistantText() ?? "null"), { action: "cancel" });
	assert.ok(dialogSignal?.aborted);
});

test("Pi notifies on model switch only when foreign turns need handoff, including turns hidden by compaction", async (t) => {
	const notices: string[] = [];
	const { session, fake, neon, carbon } = await setup(t, {
		notify: (message, type) => { if (type === "info") notices.push(message); },
	});
	const manager = session.sessionManager;
	await session.setModel(fake);
	await session.setModel(neon);
	assert.equal(notices.length, 0);
	await session.setModel(fake);
	const beforeForeign = manager.getLeafId()!;
	manager.appendMessage({ ...newAssistantMessage(fake), timestamp: 1 });
	await session.setModel(neon);
	assert.match(notices[0], /Switching to Antigravity: a bounded summary of prior turns/);
	notices.length = 0;
	manager.branch(beforeForeign);
	const anchor = manager.appendMessage({ ...newAssistantMessage(neon), timestamp: 1, responseId: "agy:original" });
	await session.setModel(carbon);
	await session.setModel(fake);
	manager.appendMessage({ ...newAssistantMessage(fake), timestamp: 2 });
	manager.appendCompaction("summary", null, 100);
	assert.ok(!manager.buildSessionContext().messages.some((m) => m.role === "assistant"));
	assert.equal(notices.length, 0);
	await session.setModel(neon);
	assert.match(notices[0], /Returning to Antigravity: a bounded summary of intervening turns/);
	await session.setModel(fake);
	manager.branch(anchor);
	await session.setModel(neon);
	assert.equal(notices.length, 1);
});

test("switching fake -> agy -> agy -> fake -> compaction -> agy hands off bounded context only after foreign replies", async (t) => {
	const { session, fake, neon, carbon } = await setup(t);
	const manager = session.sessionManager;

	// 1) Foreign model answers first, then switch to Agy (neon) -> initial <chat-history-summary> prepended.
	await session.setModel(fake);
	await session.prompt("start on fake");
	await session.setModel(neon);
	await session.prompt("continue");
	const firstAgyPrompt = JSON.parse(session.getLastAssistantText() ?? "null") as Array<{ type: string; text?: string }>;
	assert.equal(firstAgyPrompt.length, 2);
	assert.match(firstAgyPrompt[0]?.text ?? "", /<chat-history-summary>[\s\S]*fake\/model[\s\S]*start on fake[\s\S]*<\/chat-history-summary>/);
	assert.equal(firstAgyPrompt[1]?.text, "continue");

	// 2) Same-provider switch (agy neon -> agy carbon) sends ONLY the new user message (no handoff summary).
	await session.setModel(carbon);
	await session.prompt("continue");
	const secondAgyPrompt = JSON.parse(session.getLastAssistantText() ?? "null") as Array<{ type: string; text?: string }>;
	assert.deepEqual(secondAgyPrompt, [{ type: "text", text: "continue" }]);

	// 3) Foreign model answers again, Pi compacts it away, then return to Agy -> intervening summary still delivered via full branch.
	await session.setModel(fake);
	await session.prompt("mid-session fake question");
	manager.appendCompaction("compacted away", null, 100);
	assert.ok(!manager.buildSessionContext().messages.some((m) => m.role === "assistant"));
	await session.setModel(neon);
	await session.prompt("continue");
	const returnedAgyPrompt = JSON.parse(session.getLastAssistantText() ?? "null") as Array<{ type: string; text?: string }>;
	assert.equal(returnedAgyPrompt.length, 2);
	assert.match(returnedAgyPrompt[0]?.text ?? "", /<chat-history-summary>[\s\S]*Intervening chat history[\s\S]*mid-session fake question[\s\S]*<\/chat-history-summary>/);
	assert.doesNotMatch(returnedAgyPrompt[0]?.text ?? "", /start on fake/);
	assert.equal(returnedAgyPrompt[1]?.text, "continue");
});

test("all registered approval cards render partial, failed and expandable output within the available width", async (t) => {
	const { session, theme } = await setup(t);
	const calls = {
		agy_command: { command: "echo hi", cwd: home },
		agy_edit: { path: "a.ts", oldText: "before", newText: "after" },
		agy_write: { path: "b.ts", content: "written text" },
		agy_search_web: { query: "天気" },
		agy_invoke_subagent: { arguments: { Prompt: "research" } },
		agy_send_message: { arguments: { Message: "hello" } },
		agy_manage_task: { action: "status", taskId: "task-9", arguments: { Action: "status", TaskId: "task-9" } },
		agy_tool: { tool: "list_dir", arguments: { Path: "src" } },
	};
	for (const name of AGY_TOOL_NAMES) {
		const def = session.getToolDefinition(name);
		assert.ok(def?.renderCall && def.renderResult, name);
		const args = calls[name];
		const call = def.renderCall(args, theme, row(args));
		assert.match(plain(call.render(80)), /echo hi|a\.ts|b\.ts|天気|research|hello|status|list_dir/);
		const expanded = def.renderCall({ ...args, subagent: true }, theme, row(args, true));
		assert.match(plain(expanded.render(80)), /\[subagent\]/);
		const result = { content: [], details: undefined };
		const compact = { expanded: false, isPartial: false };
		assert.match(plain(def.renderResult(result, { ...compact, isPartial: true }, theme, row(args)).render(80)), /Running/);
		assert.match(plain(def.renderResult(result, compact, theme, row(args)).render(80)), /No output/);
		const error = { content: [{ type: "text" as const, text: "denied\n" + "x".repeat(200) + "\nlast line" }], details: { exitCode: 7 } };
		const preview = def.renderResult(error, compact, theme, row(args, false, true));
		assert.match(plain(preview.render(32)), /Failed[\s\S]*exit 7[\s\S]*denied[\s\S]*ctrl\+o/);
		assert.doesNotMatch(plain(preview.render(32)), /last line/);
		assert.ok(preview.render(12).every((line) => stripVTControlCharacters(line).length <= 12));
		assert.match(plain(def.renderResult(error, { ...compact, expanded: true }, theme, row(args, true, true)).render(32)), /last line/);
	}
});

test("shell exits are not ACP failures or permission denials", async (t) => {
	const { session, theme } = await setup(t);
	const render = session.getToolDefinition("agy_command")?.renderResult;
	assert.ok(render);
	const args = { command: "rg missing" };
	const outcome = (status: string, exitCode?: number) => renderToolUpdate({
		type: "tool_call_update", toolCallId: "rg", title: args.command, kind: "execute", status,
		rawOutput: { exitCode, output: "" }, content: undefined,
	});
	const card = (result: ReturnType<typeof outcome>) => plain(render({
		content: [{ type: "text", text: result.text }], details: result.details,
	}, { expanded: false, isPartial: false }, theme, row(args, false, result.isError)).render(80));
	const noMatch = outcome("completed", 1);
	assert.equal(noMatch.isError, true);
	assert.match(card(noMatch), /exit 1/);
	assert.doesNotMatch(card(noMatch), /failed|denied/i);
	assert.equal(outcome("completed", 0).isError, false);
	assert.equal(outcome("in_progress", 1).isError, false);
	const failed = outcome("failed", 1);
	assert.equal(failed.isError, true);
	assert.match(card(failed), /failed/i);
	for (const status of ["cancelled", "canceled"]) {
		const cancelled = outcome(status);
		assert.equal(cancelled.isError, true);
		assert.match(card(cancelled), /cancel+ed/i);
	}
});

test("ACP search, path, command and patch data survive alongside output and failure status", () => {
	const result = renderToolUpdate({
		type: "tool_call_update", toolCallId: "1", title: "Apply", status: "failed",
		rawInput: { command: "apply", cwd: home, query: "term", path: "a.ts" },
		rawOutput: { output: "conflict", exit_code: 1 }, content: [{ type: "diff", path: "a.ts", diff: "-one\n+two" }],
	});
	assert.equal(result.isError, true);
	assert.partialDeepStrictEqual(result.details, {
		command: "apply", cwd: home, path: "a.ts", query: "term", output: "conflict", exitCode: 1,
		diffs: [{ path: "a.ts", diff: "-one\n+two" }],
	});

	const huge = "HEADER\n" + "x".repeat(40_000) + "\nFOOTER";
	const capped = renderToolUpdate({
		type: "tool_call_update", toolCallId: "tc-huge", title: "build", kind: "execute", status: "completed",
		rawInput: { CommandLine: "pnpm build" }, content: undefined, rawOutput: { output: huge, exitCode: 0 },
	});
	assert.ok(Buffer.byteLength(capped.text, "utf8") <= 21_500, `expected capped text, got ${Buffer.byteLength(capped.text, "utf8")}`);
	assert.ok(Buffer.byteLength(capped.details?.output ?? "", "utf8") <= 21_500);
	assert.match(capped.text, /HEADER/);
	assert.match(capped.text, /FOOTER/);
	assert.match(capped.text, /bytes omitted/);
});

test("truncated command cards keep the full output reference out of the collapsed preview", async (t) => {
	const { session, theme } = await setup(t);
	const render = session.getToolDefinition("agy_command")?.renderResult;
	assert.ok(render);
	const ref = "file:///tmp/build%20logs/.system_generated/steps/42/output.txt";
	const args = { command: "pnpm test" };
	function command(exitCode: number, reference: string) {
		const output = `The tool's output was truncated due to being too long. You can find the full output in a file at ${reference}.\n\n` +
			"Here is a preview with the middle of the output truncated:\n" + (exitCode ? "Duration: 1m10s\n" : "") +
			`Command exited with code ${exitCode}.\n\nCommand output:\n` +
			"first diagnostic 天気\n" + "more lines\n".repeat(50) + "last result";
		return renderToolUpdate({ type: "tool_call_update", toolCallId: "cmd", title: args.command, kind: "execute",
			status: "completed", rawOutput: { exit_code: exitCode, output }, content: undefined });
	}
	const card = (result: ReturnType<typeof command>, expanded: boolean, width = 100) => plain(render({
		content: [{ type: "text", text: result.text }], details: result.details,
	}, { expanded, isPartial: false }, theme, row(args, expanded, result.isError)).render(width));
	for (const code of [0, 7]) {
		const result = command(code, ref);
		const compact = card(result, false);
		assert.match(compact, /truncated/i);
		assert.match(compact, /ctrl\+o/);
		assert.match(compact, code ? /first diagnostic 天気/ : /last result/);
		assert.doesNotMatch(compact, /file:\/\/|\.system_generated|Here is a preview/);
		assert.ok(card(result, true).includes(ref));
		assert.ok(result.text.includes(ref));
		assert.ok(card(result, false, 20).split("\n").every(line => line.length <= 20));
	}
	assert.doesNotMatch(card(command(0, "https://example.org/output.txt"), false), /full output available|expand for path/i);
});

test("agy-native-compacted entry renderer displays checkpoint stats, summary preview, and width-safe lines", async () => {
	const { registerAgyEntryRenderers } = await import("../src/permissions-ui.ts");
	const { COMPACTED_SESSION_ENTRY_TYPE } = await import("../src/session-manager.ts");
	const renderers = new Map<string, (entry: any, options: any, theme: any) => any>();
	registerAgyEntryRenderers({
		registerEntryRenderer: (type: string, fn: any) => renderers.set(type, fn),
	} as never);
	const renderer = renderers.get(COMPACTED_SESSION_ENTRY_TYPE);
	assert.ok(renderer, "must register compacted checkpoint entry renderer");
	const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };
	const entry = {
		type: "custom",
		customType: COMPACTED_SESSION_ENTRY_TYPE,
		data: {
			acpSessionId: "acp-ckpt-1",
			durationMs: 12_400,
			tokensBefore: 134_000,
			contextAfter: { used: 14_200, size: 1_048_576 },
			summary: "Line 1\nLine 2\nLine 3\nLine 4\nLine 5",
			timestamp: 1_000,
		},
	};

	const collapsed = renderer!(entry, { expanded: false }, theme).render(100);
	assert.match(collapsed[0]!, /Compacted Antigravity checkpoint \(context 134k → 14\.2k · took 12s\) · ctrl\+o for details/);
	assert.match(collapsed.join("\n"), /\+1 more lines/);
	assert.doesNotMatch(collapsed.join("\n"), /Line 5/);
	assert.doesNotMatch(collapsed.join("\n"), /acp-ckpt-1/);

	const expanded = renderer!(entry, { expanded: true }, theme).render(100);
	assert.match(expanded.join("\n"), /session: acp-ckpt-1/);
	assert.match(expanded.join("\n"), /context: 14\.2k \/ 1\.0M \(1%\)/);
	assert.match(expanded.join("\n"), /Line 5/);

	const narrow = renderer!(entry, { expanded: false }, theme).render(24);
	assert.ok(narrow.every((line: string) => stripVTControlCharacters(line).length <= 24));

	// Bare /compact (no post-compaction usage yet) and legacy entries with summarizer usage (>= tokensBefore)
	// render `from 312k` instead of misleading `312k → 316k`.
	const bareEntry = {
		type: "custom",
		customType: COMPACTED_SESSION_ENTRY_TYPE,
		data: {
			acpSessionId: "acp-bare-1",
			durationMs: 26_811,
			tokensBefore: 312_022,
			contextAfter: { used: 316_394, size: 1_048_576 },
			timestamp: 2_000,
		},
	};
	const bareCollapsed = renderer!(bareEntry, { expanded: false }, theme).render(100);
	assert.match(bareCollapsed[0]!, /Compacted Antigravity checkpoint \(from 312k · took 27s\) · ctrl\+o for details/);
	assert.doesNotMatch(bareCollapsed.join("\n"), /316k/);
	const bareExpanded = renderer!(bareEntry, { expanded: true }, theme).render(100);
	assert.match(bareExpanded.join("\n"), /before: 312k \(new context size reports on next turn\)/);
	assert.doesNotMatch(bareExpanded.join("\n"), /316k/);

	// Cold-resume checkpoint with no prior usage measurement.
	const coldEntry = {
		type: "custom",
		customType: COMPACTED_SESSION_ENTRY_TYPE,
		data: { acpSessionId: "acp-cold-1", durationMs: 4_000, timestamp: 3_000 },
	};
	assert.match(
		renderer!(coldEntry, { expanded: false }, theme).render(100)[0]!,
		/Compacted Antigravity checkpoint \(took 4\.0s\) · ctrl\+o for details/,
	);
	assert.match(renderer!(coldEntry, { expanded: true }, theme).render(100).join("\n"), /context: updates on next turn/);
});
