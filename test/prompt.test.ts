import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssistantMessage, Message, ToolResultMessage } from "@earendil-works/pi-ai";
import { extractPostAssistantTail, userMessageToPromptBlocks, userMessagesToPromptBlocks } from "../src/prompt.ts";

const makeAssistant = (text: string, thinking?: string): AssistantMessage => ({
	role: "assistant",
	content: [
		...(thinking ? [{ type: "thinking" as const, thinking }] : []),
		{ type: "text" as const, text },
	],
	api: "agy-native",
	provider: "agy-native",
	model: "gemini-3.8-flash",
	usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	stopReason: "stop",
	timestamp: 1,
});

test("user messages preserve text and image order without wrapping earlier messages", () => {
	const image = { type: "image" as const, data: "AAAA", mimeType: "image/png" };
	assert.deepEqual(userMessagesToPromptBlocks([
		{ role: "user", content: "Session Mail", timestamp: 1 },
		{ role: "user", content: [image, { type: "text", text: "/path" }], timestamp: 2 },
	]), [{ type: "text", text: "Session Mail" }, image, { type: "text", text: "/path" }]);
});

test("only the first non-empty text block of the entire prompt gets slash protection", () => {
	const image = { type: "image" as const, data: "AAAA", mimeType: "image/png" };
	assert.deepEqual(userMessagesToPromptBlocks([
		{ role: "user", content: [image, { type: "text", text: "" }], timestamp: 1 },
		{ role: "user", content: "/var/log/app.log", timestamp: 2 },
		{ role: "user", content: "/plan", timestamp: 3 },
	]), [image, { type: "text", text: "\u200b/var/log/app.log" }, { type: "text", text: "/plan" }]);
});

test("slash commands are sent literally only when enabled, without mutating the Pi message", () => {
	const message = { role: "user" as const, content: [{ type: "text" as const, text: "/plan this" }], timestamp: 1 };
	assert.deepEqual(userMessageToPromptBlocks(message, { forwardSlashCommands: false }), [
		{ type: "text", text: "\u200b/plan this" },
	]);
	assert.deepEqual(userMessageToPromptBlocks(message, { forwardSlashCommands: true }), [
		{ type: "text", text: "/plan this" },
	]);
});

test("extractPostAssistantTail collects toolResults and trailing user steering", () => {
	const tr: ToolResultMessage = {
		role: "toolResult",
		toolCallId: "c1",
		toolName: "codemode",
		content: [{ type: "text", text: "42" }],
		isError: false,
		timestamp: 2,
	};
	const messages: Message[] = [
		{ role: "user", content: "start", timestamp: 1 },
		makeAssistant("calling"),
		tr,
		{ role: "user", content: "actually hurry up", timestamp: 3 },
	];
	const tail = extractPostAssistantTail(messages)!;
	assert.equal(tail.toolResults.length, 1);
	assert.equal(tail.toolResults[0].toolCallId, "c1");
	assert.deepEqual(tail.steeringTexts, ["actually hurry up"]);
});
