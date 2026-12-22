import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { AcpPromptResult } from "./acp-wire.ts";

// agy <1.5.14 streams its own retry attempts as a line of agent text; anchored so prose mentioning an API error stays text.
const RETRY_NOTICE = /(?<=^|\n)[^\S\n]*(?:⚠\uFE0F?[^\S\n]*)?API error \(attempt \d+\):[^\S\n]*([^\n]+)/;
// agy >=1.5.14 retries silently and ends a turn whose retries all failed with one "⚠ <error>" line.
const FINAL_NOTICE = /^\s*⚠\uFE0F?[^\S\n]*([^\n]+?)\s*$/;
// A trailing warning line, withheld until the turn either continues or ends on it.
const TRAILING_WARNING = /(?<=^|\n)[^\S\n]*⚠[^\n]*\s*$/;
// A bare RESOURCE_EXHAUSTED or 429 is transient unless it reports quota exhaustion or a reset-only countdown in hours or days.
const QUOTA_EXHAUSTED =
	/\b(?:quota|usage limit|allowance)\b[^.\n]*\b(?:reached|exceeded|exhausted)\b|\b(?:plan|subscription)\b[^.\n]*\b(?:limit|quota|allowance|exhausted)\b|\b(?:weekly|monthly|daily|hourly|\d+-hour)\s+(?:limit|quota|allowance)\b[^.\n]*\b(?:reached|exceeded|exhausted)\b|^RESOURCE_EXHAUSTED \(code 429\):\s*resets in \d+[dh](?:\s*\d+[hms])*\.?$/i;
const TRANSIENT_RATE_LIMIT = /\bRESOURCE_EXHAUSTED\b|\brate.?limit|\btoo many requests\b|(?<![a-z0-9])429(?![a-z0-9])/i;
const NOTICE_MARK = /^[^\S\n]*(?:⚠\uFE0F?[^\S\n]*)?/;
const NOTICE_HEAD = "API error (attempt ";
const NOTICE_ATTEMPT = /^\d*$|^\d+\)(?::.*)?$/;

function formatLimitError(detail: string): string {
	// Pi's retry classifier treats "quota exceeded" as non-retryable and "rate limit" as retryable.
	return QUOTA_EXHAUSTED.test(detail)
		? `Antigravity quota exceeded: ${detail}`
		: `Antigravity rate limited: ${detail}`;
}

function limitNotice(pattern: RegExp, text: string): { detail: string; index: number } | undefined {
	const match = pattern.exec(text);
	const detail = match?.[1]?.trim();
	if (!match || !detail) return undefined;
	return QUOTA_EXHAUSTED.test(detail) || TRANSIENT_RATE_LIMIT.test(detail) ? { detail, index: match.index } : undefined;
}

function mayBecomeRetryNotice(line: string): boolean {
	const rest = line.replace(NOTICE_MARK, "");
	if (rest.length < NOTICE_HEAD.length) return NOTICE_HEAD.startsWith(rest);
	return rest.startsWith(NOTICE_HEAD) && NOTICE_ATTEMPT.test(rest.slice(NOTICE_HEAD.length));
}

export type StreamKind = "text" | "thinking";

/**
 * Buffers unfinished trailing lines that may become an Agy retry or quota
 * notice, suppressing quota noise and surfacing a rate-limit error immediately.
 */
export class WarningLineFilter {
	private held: { kind: StreamKind; text: string } | undefined;

	push(kind: StreamKind, chunk: string, emit: (kind: StreamKind, text: string) => void): string | undefined {
		if (!chunk) return undefined;
		if (this.held && this.held.kind !== kind) this.flush(emit);
		const text = (this.held?.text ?? "") + chunk;
		this.held = undefined;

		const retry = limitNotice(RETRY_NOTICE, text);
		if (retry && text.indexOf("\n", retry.index) !== -1) {
			const visible = text.slice(0, retry.index);
			if (visible) emit(kind, visible);
			return formatLimitError(retry.detail);
		}

		const lineStart = text.lastIndexOf("\n") + 1;
		const retryStart = mayBecomeRetryNotice(text.slice(lineStart)) ? lineStart : text.length;
		const warningStart = TRAILING_WARNING.exec(text)?.index ?? text.length;
		const visible = text.slice(0, Math.min(retryStart, warningStart));
		if (visible.length < text.length) this.held = { kind, text: text.slice(visible.length) };
		if (visible) emit(kind, visible);
		return undefined;
	}

	flush(emit: (kind: StreamKind, text: string) => void): void {
		const held = this.held;
		this.held = undefined;
		if (held) emit(held.kind, held.text);
	}

	finish(emit: (kind: StreamKind, text: string) => void): string | undefined {
		const held = this.held;
		this.held = undefined;
		if (!held) return undefined;
		const retry = limitNotice(RETRY_NOTICE, held.text);
		if (retry) return formatLimitError(retry.detail);
		const limit = limitNotice(FINAL_NOTICE, held.text);
		if (limit) return formatLimitError(limit.detail);
		emit(held.kind, held.text);
		return undefined;
	}

	reset(): void {
		this.held = undefined;
	}
}

/** agy can resolve an error-only turn as end_turn with a warning and zero usage. */
export function terminalAcpError(message: AssistantMessage, result: AcpPromptResult): string | undefined {
	if (result.stopReason !== "end_turn" || !result.usage ||
		result.usage.outputTokens !== 0 || result.usage.thoughtTokens !== 0 ||
		message.content.some((part) => part.type !== "text")) return undefined;
	const text = message.content.map((part) => part.type === "text" ? part.text : "").join("").trim();
	const lines = text.split(/\r?\n/).filter((line) => line.trim());
	const warning = /^⚠\uFE0F?\s*(?:(?:API error \(attempt \d+\):\s*)?(?:RESOURCE_EXHAUSTED|UNAVAILABLE|INTERNAL|DEADLINE_EXCEEDED|UNAUTHENTICATED|PERMISSION_DENIED|INVALID_ARGUMENT) \(code \d+\): .+|.*(?:quota reached|usage limit reached).*)$/i;
	return lines.length > 0 && lines.every((line) => warning.test(line.trim())) ? text : undefined;
}

/**
 * Detects a blank `end_turn` (no visible text or tool calls) so Pi/Squire
 * treats a discarded reasoning-only or empty reply as a failure instead of a
 * completed turn, on both initial and tool-follow-up steps.
 */
export function blankAcpTurnError(
	message: AssistantMessage,
	result: AcpPromptResult,
	_stepCount: number,
): string | undefined {
	if (result.stopReason !== "end_turn") return undefined;
	const hasVisible = message.content.some(
		(part) => (part.type === "text" && part.text.trim().length > 0) || part.type === "toolCall",
	);
	if (hasVisible) return undefined;
	const reasoningOnly = (result.usage?.thoughtTokens ?? 0) > 0 || (result.usage?.outputTokens ?? 0) > 0;
	return reasoningOnly
		? "Antigravity ended the turn with reasoning-only output and no visible text or tool calls."
		: "Antigravity ended the turn without visible output.";
}
