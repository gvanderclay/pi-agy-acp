import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssistantMessage, Message, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import {
	buildCrossProviderHandoff,
	HANDOFF_TAIL_LIMIT,
	MAX_TOOL_SUMMARY_CHARS,
} from "../src/handoff.ts";

const zeroUsage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const user = (content: UserMessage["content"], timestamp = 1): UserMessage => ({ role: "user", content, timestamp });

const assistant = (
	content: AssistantMessage["content"],
	provider = "openai",
	model = "gpt-5",
	timestamp = 2,
): AssistantMessage => ({
	role: "assistant",
	content,
	api: "openai-responses",
	provider,
	model,
	usage: zeroUsage,
	stopReason: "stop",
	timestamp,
});

const toolResult = (toolCallId: string, toolName: string, text: string, isError = false): ToolResultMessage => ({
	role: "toolResult",
	toolCallId,
	toolName,
	content: [{ type: "text", text }],
	isError,
	timestamp: 3,
});

test("buildCrossProviderHandoff strips thinking and raw tool outputs, keeping compact <=200-char tool lines", () => {
	const longCmd = "pnpm test --filter " + "a".repeat(300);
	const messages: Message[] = [
		user("Fix the cache bug"),
		assistant([
			{ type: "thinking", thinking: "SECRET INTERNAL CHAIN OF THOUGHT" },
			{ type: "text", text: "Let me inspect the files." },
			{ type: "toolCall", id: "c1", name: "read", arguments: { path: "src/cache.ts" } },
			{ type: "toolCall", id: "c2", name: "bash", arguments: { command: longCmd } },
			{ type: "toolCall", id: "c3", name: "edit", arguments: { path: "src/cache.ts" } },
		]),
		toolResult("c1", "read", "RAW FILE CONTENT THAT MUST NOT APPEAR ".repeat(50), false),
		toolResult("c2", "bash", "RAW SHELL STDOUT THAT MUST NOT APPEAR", true),
		toolResult("c3", "edit", "Edited src/cache.ts", false),
		assistant([{ type: "text", text: "Updated src/cache.ts." }]),
	];

	const summary = buildCrossProviderHandoff({
		kind: "initial",
		messages,
		cwd: "/repo",
		sessionName: "Fix cache",
		sessionFile: "/home/me/.pi/sessions/s1.jsonl",
	});

	assert.ok(summary);
	assert.match(summary, /^<chat-history-summary>\n/);
	assert.match(summary, /\n<\/chat-history-summary>$/);
	assert.match(summary, /switching from openai\/gpt-5 to Antigravity/);
	assert.match(summary, /Conversation: Fix cache/);
	assert.match(summary, /Directory: \/repo/);
	assert.match(summary, /Session file: \/home\/me\/\.pi\/sessions\/s1\.jsonl/);
	assert.match(summary, /\[User\] Fix the cache bug/);
	assert.match(summary, /\[Assistant\] Let me inspect the files\./);
	assert.match(summary, /\[Read\] src\/cache\.ts/);
	assert.match(summary, /\[Edit\] src\/cache\.ts/);
	assert.match(summary, /\[Assistant\] Updated src\/cache\.ts\./);
	assert.doesNotMatch(summary, /SECRET INTERNAL CHAIN OF THOUGHT/);
	assert.doesNotMatch(summary, /RAW FILE CONTENT THAT MUST NOT APPEAR/);
	assert.doesNotMatch(summary, /RAW SHELL STDOUT THAT MUST NOT APPEAR/);

	const shellLine = summary.split("\n").find((line) => line.startsWith("[Shell] "));
	assert.ok(shellLine);
	assert.ok(shellLine.length <= MAX_TOOL_SUMMARY_CHARS, `shell line too long: ${shellLine.length}`);
	assert.ok(shellLine.endsWith("... (failed)"), shellLine);
});

test("handoff preserves shell exit codes including older non-error results without forwarding output", () => {
	const summary = buildCrossProviderHandoff({ kind: "initial", messages: [
		user("Check the build"),
		assistant([
			{ type: "toolCall", id: "rg", name: "agy_command", arguments: { command: "rg missing" } },
			{ type: "toolCall", id: "build", name: "agy_command", arguments: { command: "pnpm build" } },
		]),
		{ ...toolResult("rg", "agy_command", "raw output"), details: { exitCode: 1 } },
		{ ...toolResult("build", "agy_command", "raw output", true), details: { exitCode: 7 } },
	] });
	assert.ok(summary);
	assert.match(summary, /rg missing .*exit 1/);
	assert.match(summary, /pnpm build .*exit 7/);
	assert.doesNotMatch(summary, /raw output|denied/);
});

test("buildCrossProviderHandoff enforces tail item limit (80) and char budget with omission markers", () => {
	const many: Message[] = [];
	for (let i = 1; i <= HANDOFF_TAIL_LIMIT + 10; i++) {
		many.push(user(`Step ${i}`, i));
	}
	many.push(assistant([{ type: "text", text: "Final assistant note" }], "anthropic", "claude-sonnet", 200));

	const tailCapped = buildCrossProviderHandoff({ kind: "intervening", messages: many });
	assert.ok(tailCapped);
	assert.match(tailCapped, /Intervening chat history.*anthropic\/claude-sonnet/);
	assert.match(tailCapped, /\[Earlier chat history omitted\]/);
	assert.doesNotMatch(tailCapped, /\[User\] Step 1\n/);
	assert.match(tailCapped, /\[Assistant\] Final assistant note/);

	const budgetCapped = buildCrossProviderHandoff({
		kind: "initial",
		messages: [
			user("Older turn " + "x".repeat(200), 1),
			assistant([{ type: "text", text: "Older answer " + "y".repeat(200) }], "openai", "gpt-5", 2),
			user("Latest turn", 3),
			assistant([{ type: "text", text: "Latest answer" }], "openai", "gpt-5", 4),
		],
		budgetChars: 350,
	});
	assert.ok(budgetCapped);
	assert.ok(budgetCapped.length <= 350, `expected <=350, got ${budgetCapped.length}`);
	assert.match(budgetCapped, /\[Earlier chat history omitted\]/);
	assert.match(budgetCapped, /\[Assistant\] Latest answer/);
	assert.doesNotMatch(budgetCapped, /Older turn/);

	// Single oversized message is middle-truncated cleanly within budget.
	const singleOversized = buildCrossProviderHandoff({
		kind: "initial",
		messages: [assistant([{ type: "text", text: "HEAD_" + "z".repeat(1000) + "_TAIL" }])],
		budgetChars: 300,
	});
	assert.ok(singleOversized);
	assert.ok(singleOversized.length <= 300, `expected <=300, got ${singleOversized.length}`);
	assert.match(singleOversized, /HEAD_/);
	assert.match(singleOversized, /\[Message truncated\]/);
	assert.match(singleOversized, /_TAIL/);
});

test("buildCrossProviderHandoff returns undefined when messages contain no visible content", () => {
	const summary = buildCrossProviderHandoff({
		kind: "initial",
		messages: [assistant([{ type: "thinking", thinking: "hidden only" }])],
	});
	assert.equal(summary, undefined);
});
