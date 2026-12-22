import assert from "node:assert/strict";
import { test } from "node:test";
import { isRetryableAssistantError, type AssistantMessage } from "@earendil-works/pi-ai";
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

	for (const chunks of [
		["⚠ Check the ", "file before editing."],
		["⚠ This counter resets after each build."],
		["⚠ Resets in 4h."],
	]) {
		const proseFilter = new WarningLineFilter();
		const proseEmitted: string[] = [];
		const emitProse = (_kind: "text" | "thinking", text: string) => proseEmitted.push(text);
		for (const chunk of chunks) assert.equal(proseFilter.push("text", chunk, emitProse), undefined);
		assert.equal(proseFilter.finish(emitProse), undefined);
		assert.equal(proseEmitted.join(""), chunks.join(""));
	}
});

test("WarningLineFilter preserves a per-minute throttle's reset details in a retryable error", () => {
	const detail = "RESOURCE_EXHAUSTED (code 429): per-minute rate limit resets in 20s.";
	const filter = new WarningLineFilter();
	const emitted: string[] = [];
	const emit = (_kind: "text" | "thinking", text: string) => emitted.push(text);
	assert.equal(filter.push("text", `⚠ ${detail}`, emit), undefined);
	const errorMessage = filter.finish(emit);
	assert.ok(errorMessage?.includes(detail));
	assert.equal(isRetryableAssistantError({ ...message(""), stopReason: "error", errorMessage }), true, errorMessage);
	assert.equal(emitted.join(""), "");
});

test("WarningLineFilter preserves ordinary prose for split streamed and final warning notices", () => {
	const detail = "RESOURCE_EXHAUSTED (code 429): per-minute rate limit";
	const streamed = new WarningLineFilter();
	const streamedEmitted: string[] = [];
	const emitStreamed = (_kind: "text" | "thinking", text: string) => streamedEmitted.push(text);
	assert.ok(streamed.push("text", `Working.\n⚠ API error (attempt 1): ${detail}\n`, emitStreamed)?.includes(detail));
	assert.equal(streamedEmitted.join(""), "Working.\n");

	const final = new WarningLineFilter();
	const finalEmitted: string[] = [];
	const emitFinal = (_kind: "text" | "thinking", text: string) => finalEmitted.push(text);
	assert.equal(final.push("text", "Working.\n⚠ Check the ", emitFinal), undefined);
	assert.equal(final.push("text", "file before editing.", emitFinal), undefined);
	assert.equal(finalEmitted.join(""), "Working.\n");
	assert.equal(final.finish(emitFinal), undefined);
	assert.equal(finalEmitted.join(""), "Working.\n⚠ Check the file before editing.");

	const usageProse = new WarningLineFilter();
	const usageEmitted: string[] = [];
	const emitUsage = (_kind: "text" | "thinking", text: string) => usageEmitted.push(text);
	assert.equal(usageProse.push("text", "⚠ Disk usage reached ", emitUsage), undefined);
	assert.equal(usageProse.push("text", "90%.", emitUsage), undefined);
	assert.equal(usageProse.finish(emitUsage), undefined);
	assert.equal(usageEmitted.join(""), "⚠ Disk usage reached 90%.");
});

test("Pi retries short throttles but not rolling limits, even with the same 429 code", () => {
	for (const [detail, retry] of [
		["RESOURCE_EXHAUSTED (code 429): per-minute rate limit", true],
		["RESOURCE_EXHAUSTED (code 429): per-minute rate limit resets in 20s.", true],
		["RESOURCE_EXHAUSTED", true],
		["429", true],
		["429: Too many requests", true],
		["RESOURCE_EXHAUSTED (code 429): Quota reached", false],
		["RESOURCE_EXHAUSTED (code 429): Weekly usage limit reached", false],
		["RESOURCE_EXHAUSTED (code 429): plan limit reached", false],
		["RESOURCE_EXHAUSTED (code 429): Resets in 4h", false],
		["RESOURCE_EXHAUSTED (code 429): Resets in 5h 18m.", false],
		["RESOURCE_EXHAUSTED (code 429): resets in 1d 4h 30m", false],
	] as const) {
		const split = Math.ceil(detail.length / 2);
		const head = detail.slice(0, split);
		const tail = detail.slice(split);

		const streamed = new WarningLineFilter();
		const streamedEmitted: string[] = [];
		const emitStreamed = (_kind: "text" | "thinking", text: string) => streamedEmitted.push(text);
		assert.equal(streamed.push("text", `Working.\n⚠ API error (attempt 1): ${head}`, emitStreamed), undefined, detail);
		const streamedError = streamed.push("text", `${tail}\n`, emitStreamed);
		assert.ok(streamedError?.includes(detail), detail);
		assert.equal(streamedEmitted.join(""), "Working.\n", detail);
		assert.equal(isRetryableAssistantError({ ...message(""), stopReason: "error", errorMessage: streamedError }), retry, detail);

		const final = new WarningLineFilter();
		const finalEmitted: string[] = [];
		const emitFinal = (_kind: "text" | "thinking", text: string) => finalEmitted.push(text);
		assert.equal(final.push("text", `Working.\n⚠ ${head}`, emitFinal), undefined, detail);
		assert.equal(final.push("text", tail, emitFinal), undefined, detail);
		const finalError = final.finish(emitFinal);
		assert.ok(finalError?.includes(detail), detail);
		assert.equal(finalEmitted.join(""), "Working.\n", detail);
		assert.equal(isRetryableAssistantError({ ...message(""), stopReason: "error", errorMessage: finalError }), retry, detail);
	}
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
