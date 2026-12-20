import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { blankAcpTurnError, terminalAcpError, WarningLineFilter } from "../src/errors.ts";
import type { AcpPromptResult } from "../src/acp-wire.ts";

const warning = "⚠ RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 1h11m59s.";
const quotaOnly = "⚠ Individual quota reached. Resets in 124h22m23s.";
const result: AcpPromptResult = { stopReason: "end_turn", usage: { inputTokens: 0, outputTokens: 0, thoughtTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0, totalTokens: 0 } };
const message = (text: string) => ({ content: [{ type: "text", text }] }) as AssistantMessage;

test("only recognized error-only zero-generation turns are classified as terminal failures", () => {
	assert.equal(terminalAcpError(message(warning), result), warning);
	assert.equal(terminalAcpError(message(quotaOnly), result), quotaOnly);
	assert.equal(terminalAcpError(message(`⚠ API error (attempt 1): RESOURCE_EXHAUSTED (code 429): Failed.\n${warning}`), result)?.split("\n").length, 2);
	for (const notice of [
		"⚠ 5-hour usage limit reached. Resets in 2h.",
		"⚠ weekly usage limit reached. Try again later.",
		"⚠ USAGE LIMIT REACHED",
	]) {
		assert.equal(terminalAcpError(message(notice), result), notice);
	}
	for (const text of ["", "⚠ Check the file before editing.", `The server reported:\n${warning}`, `\`\`\`\n${warning}\n\`\`\``]) {
		assert.equal(terminalAcpError(message(text), result), undefined);
	}
	assert.equal(terminalAcpError(message(warning), { ...result, usage: undefined }), undefined);
	assert.equal(terminalAcpError(message(warning), { ...result, usage: { ...result.usage!, outputTokens: 5 } }), undefined);
	assert.equal(terminalAcpError(message(warning), { ...result, stopReason: "cancelled" }), undefined);
});

test("WarningLineFilter withholds chunk-split retry notices and fails immediately on quota exhaustion", () => {
	const filter = new WarningLineFilter();
	const emitted: string[] = [];
	const emit = (_kind: "text" | "thinking", text: string) => emitted.push(text);

	assert.equal(filter.push("text", "Hello.\n⚠ API error ", emit), undefined);
	assert.equal(emitted.join(""), "Hello.\n");
	const err = filter.push("text", "(attempt 2): RESOURCE_EXHAUSTED (code 429): Quota reached\n", emit);
	assert.match(err ?? "", /Antigravity quota exceeded:.*RESOURCE_EXHAUSTED/);
	assert.equal(emitted.join(""), "Hello.\n");

	// Pure transient 429 without quota exhaustion wording stays retryable ("rate limited").
	const throttleFilter = new WarningLineFilter();
	const throttleErr = throttleFilter.push("text", "⚠ API error (attempt 1): UNAVAILABLE (code 429): Please slow down\n", () => {});
	assert.match(throttleErr ?? "", /Antigravity rate limited:/);
	assert.doesNotMatch(throttleErr ?? "", /quota exceeded/i);
});

test("WarningLineFilter suppresses final quota warning lines while letting normal warning prose pass", () => {
	const quotaFilter = new WarningLineFilter();
	const quotaEmitted: string[] = [];
	const emitQuota = (_kind: "text" | "thinking", text: string) => quotaEmitted.push(text);
	assert.equal(quotaFilter.push("text", "⚠ Individual quota ", emitQuota), undefined);
	assert.equal(quotaFilter.push("text", "reached. Resets in 2h.", emitQuota), undefined);
	assert.equal(quotaEmitted.join(""), "");
	assert.match(quotaFilter.finish(emitQuota) ?? "", /Individual quota reached/);
	assert.equal(quotaEmitted.join(""), "");

	const proseFilter = new WarningLineFilter();
	const proseEmitted: string[] = [];
	const emitProse = (_kind: "text" | "thinking", text: string) => proseEmitted.push(text);
	assert.equal(proseFilter.push("text", "⚠ Check the file before editing.", emitProse), undefined);
	assert.equal(proseFilter.finish(emitProse), undefined);
	assert.equal(proseEmitted.join(""), "⚠ Check the file before editing.");
});

test("WarningLineFilter also catches rolling usage limit notices", () => {
	const filter = new WarningLineFilter();
	const emitted: string[] = [];
	const emit = (_kind: "text" | "thinking", text: string) => emitted.push(text);
	assert.equal(filter.push("text", "Working.\n⚠ Weekly usage ", emit), undefined);
	assert.equal(emitted.join(""), "Working.\n");
	assert.equal(filter.push("text", "limit reached. Resets in 3d.", emit), undefined);
	const err = filter.finish(emit);
	assert.match(err ?? "", /Antigravity quota exceeded:.*Weekly usage limit reached/);
	assert.doesNotMatch(err ?? "", /rate.?limit/i);
	assert.equal(emitted.join(""), "Working.\n");

	const retryFilter = new WarningLineFilter();
	const retryErr = retryFilter.push("text", "⚠ API error (attempt 1): 5-hour usage limit reached\n", () => {});
	assert.match(retryErr ?? "", /Antigravity quota exceeded:.*5-hour usage limit reached/);
	assert.doesNotMatch(retryErr ?? "", /rate.?limit/i);
});

test("blankAcpTurnError rejects blank end_turn on initial and follow-up steps while allowing visible output", () => {
	const empty = { content: [] } as unknown as AssistantMessage;
	const whitespace = message("  \n\t ");
	const thinkingOnly = { content: [{ type: "thinking", thinking: "internal reasoning" }] } as unknown as AssistantMessage;
	const toolCallOnly = {
		content: [{ type: "toolCall", id: "tc-1", name: "run_command", arguments: { command: "ls" } }],
	} as unknown as AssistantMessage;
	const zeroUsageResult: AcpPromptResult = { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 0, thoughtTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0, totalTokens: 100 } };
	const reasoningResult = (outputTokens: number, thoughtTokens: number): AcpPromptResult => ({
		stopReason: "end_turn",
		usage: { inputTokens: 100, outputTokens, thoughtTokens, cachedReadTokens: 0, cachedWriteTokens: 0, totalTokens: 100 + outputTokens },
	});

	assert.match(blankAcpTurnError(empty, zeroUsageResult, 1) ?? "", /without visible output/);
	assert.match(blankAcpTurnError(whitespace, zeroUsageResult, 1) ?? "", /without visible output/);
	assert.match(blankAcpTurnError(empty, { stopReason: "end_turn", usage: undefined }, 1) ?? "", /without visible output/);
	assert.equal(blankAcpTurnError(message("Done."), zeroUsageResult, 1), undefined);
	assert.equal(blankAcpTurnError(toolCallOnly, zeroUsageResult, 1), undefined);
	assert.equal(blankAcpTurnError(message("Done."), reasoningResult(20, 50), 2), undefined);
	assert.equal(blankAcpTurnError(toolCallOnly, reasoningResult(20, 50), 2), undefined);

	assert.match(blankAcpTurnError(empty, zeroUsageResult, 2) ?? "", /without visible output/);
	assert.match(blankAcpTurnError(thinkingOnly, zeroUsageResult, 1) ?? "", /without visible output/);
	for (const usage of [reasoningResult(20, 0), reasoningResult(0, 5), reasoningResult(20, 50)]) {
		const first = blankAcpTurnError(empty, usage, 1) ?? "";
		const followUp = blankAcpTurnError(empty, usage, 3) ?? "";
		assert.match(first, /reasoning-only/);
		assert.match(followUp, /reasoning-only/);
	}
	assert.match(blankAcpTurnError(thinkingOnly, reasoningResult(20, 10), 1) ?? "", /reasoning-only/);
	assert.notEqual(
		blankAcpTurnError(empty, zeroUsageResult, 1),
		blankAcpTurnError(empty, reasoningResult(20, 0), 1),
	);
	assert.equal(blankAcpTurnError(empty, { stopReason: "cancelled", usage: undefined }, 1), undefined);
});
