import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { AcpPromptResult } from "./acp-wire.ts";

// agy <1.5.14 streams its own retry attempts as a line of agent text; anchored so prose mentioning an API error stays text.
const RETRY_NOTICE = /(?<=^|\n)[^\S\n]*(?:⚠\uFE0F?[^\S\n]*)?API error \(attempt \d+\):[^\S\n]*([^\n]+)/;
// agy >=1.5.14 retries silently and ends a turn whose retries all failed with one "⚠ <error>" line.
const FINAL_NOTICE = /^\s*⚠\uFE0F?[^\S\n]*([^\n]+?)\s*$/;
// A trailing warning line, withheld until the turn either continues or ends on it.
const TRAILING_WARNING = /(?<=^|\n)[^\S\n]*⚠[^\n]*\s*$/;
// Transient executor errors must be checked before quota regexes so they remain retryable.
const TRANSIENT_EXECUTOR_ERROR = /\b(?:output retries exhausted|agent executor error|internal server error|the stream was interrupted)\b|\b(?:UNAVAILABLE|INTERNAL|DEADLINE_EXCEEDED)\b|(?<![a-z0-9])(?:500|502|503|504)(?![a-z0-9])/i;
// A bare RESOURCE_EXHAUSTED or 429 is transient unless it reports quota exhaustion or a reset-only countdown in hours or days.
const QUOTA_EXHAUSTED =
	/\b(?:quota|usage limit|allowance)\b[^.\n]*\b(?:reached|exceeded|exhausted)\b|\b(?:individual|plan|subscription)\b[^.\n]*\b(?:limit|quota|allowance|exhausted|reached)\b|\b(?:weekly|monthly|daily|hourly|\d+-hour)\s+(?:limit|quota|allowance)\b[^.\n]*\b(?:reached|exceeded|exhausted)\b|\bQUOTA_EXHAUSTED\b|\bMonthly Google AI Ultra allowance reached\b|^RESOURCE_EXHAUSTED \(code 429\):\s*resets in \d+[dh](?:\s*\d+[hms])*\.?$/i;
const TRANSIENT_RATE_LIMIT = /\bRESOURCE_EXHAUSTED\b|\brate.?limit|\btoo many requests\b|(?<![a-z0-9])429(?![a-z0-9])/i;
const CONTEXT_OVERFLOW_TEXT =
	/\b(?:prompt (?:is )?too long|context[_ ]length[_ ]exceeded|context window exceeded|token limit exceeded|exceeds (?:the )?(?:model'?s )?maximum (?:context length|number of tokens)|input token count.*exceeds the maximum)\b/i;
const SESSION_NOT_FOUND_TEXT = /\b(?:404\s+NOT_FOUND|Requested entity was not found|session(?: id)? not found)\b/i;
const PLAIN_USAGE_LIMIT_LINE = /^(?:⚠\uFE0F?\s*)?(?:usage limit reached|individual quota reached|monthly google ai ultra allowance reached)\b.*$/i;
const SYSTEM_MESSAGE_BLOCK = /<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>\s*/g;
const NOTICE_MARK = /^[^\S\n]*(?:⚠\uFE0F?[^\S\n]*)?/;
const NOTICE_HEAD = "API error (attempt ";
const NOTICE_ATTEMPT = /^\d*$|^\d+\)(?::.*)?$/;

export function formatAgyError(detail: string, modelId?: string): string {
	if (CONTEXT_OVERFLOW_TEXT.test(detail)) {
		return `context_length_exceeded: Antigravity ${detail}`;
	}
	// Pi's retry classifier treats "quota exceeded" as non-retryable and "rate limit" as retryable.
	if (QUOTA_EXHAUSTED.test(detail)) {
		const id = modelId?.toLowerCase() ?? "";
		const poolHint = id.startsWith("gemini-")
			? " (Gemini pool exhausted; Claude/GPT models on agy-native use a separate pool)"
			: id.startsWith("claude-") || id.startsWith("gpt-")
				? " (Claude/GPT pool exhausted; Gemini models on agy-native use a separate pool)"
				: "";
		return `Antigravity quota exceeded: ${detail}${poolHint}`;
	}
	if (TRANSIENT_RATE_LIMIT.test(detail)) {
		return `Antigravity rate limited: ${detail}`;
	}
	if (TRANSIENT_EXECUTOR_ERROR.test(detail)) {
		return `Antigravity server error (503): ${detail}`;
	}
	return `Antigravity rate limited: ${detail}`;
}

export function isSessionRetiringError(text: string): boolean {
	return CONTEXT_OVERFLOW_TEXT.test(text) || SESSION_NOT_FOUND_TEXT.test(text);
}

export function stripLeakedSystemMessages(text: string): string {
	return text.includes("<SYSTEM_MESSAGE>") ? text.replace(SYSTEM_MESSAGE_BLOCK, "") : text;
}

function limitNotice(pattern: RegExp, text: string): { detail: string; index: number } | undefined {
	const match = pattern.exec(text);
	const detail = match?.[1]?.trim();
	if (!match || !detail) return undefined;
	return QUOTA_EXHAUSTED.test(detail) ||
		TRANSIENT_RATE_LIMIT.test(detail) ||
		TRANSIENT_EXECUTOR_ERROR.test(detail) ||
		CONTEXT_OVERFLOW_TEXT.test(detail)
		? { detail, index: match.index }
		: undefined;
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
 * Tracks markdown code fences so literal examples inside fenced blocks are
 * never misclassified as Agy notices.
 */
export class WarningLineFilter {
	private held: { kind: StreamKind; text: string } | undefined;
	private inCodeFence = false;
	private atLineStart = true;
	private readonly modelId: string | undefined;

	constructor(modelId?: string) {
		this.modelId = modelId;
	}

	private isFenceToggle(line: string): boolean {
		const trimmed = line.replace(/^[ \t]+/, "");
		if (trimmed.startsWith("```")) {
			// Single-line inline fenced snippet like ```code``` opens and closes on the same line.
			return !trimmed.slice(3).includes("```");
		}
		if (trimmed.startsWith("~~~")) {
			return !trimmed.slice(3).includes("~~~");
		}
		return false;
	}

	private updateFenceState(emitted: string): void {
		if (!emitted) return;
		let lineStart = this.atLineStart;
		let cursor = 0;
		while (cursor < emitted.length) {
			const nl = emitted.indexOf("\n", cursor);
			const end = nl === -1 ? emitted.length : nl;
			if (lineStart && this.isFenceToggle(emitted.slice(cursor, end))) {
				this.inCodeFence = !this.inCodeFence;
			}
			lineStart = nl !== -1;
			cursor = nl === -1 ? emitted.length : nl + 1;
		}
		this.atLineStart = lineStart;
	}

	private splitPendingSystemMessage(text: string): { ready: string; held: string } {
		const openTag = "<SYSTEM_MESSAGE>";
		const closeTag = "</SYSTEM_MESSAGE>";
		let out = "";
		let cursor = 0;
		while (cursor < text.length) {
			const openIdx = text.indexOf(openTag, cursor);
			if (openIdx === -1) {
				const tail = text.slice(cursor);
				// Hold a trailing partial opening tag (`<`, `<S`, ..., `<SYSTEM_MESSAGE`) across chunks.
				const maxPrefix = Math.min(tail.length, openTag.length - 1);
				for (let len = maxPrefix; len >= 1; len--) {
					if (openTag.startsWith(tail.slice(tail.length - len))) {
						out += tail.slice(0, tail.length - len);
						return { ready: out, held: tail.slice(tail.length - len) };
					}
				}
				out += tail;
				return { ready: out, held: "" };
			}
			out += text.slice(cursor, openIdx);
			const closeIdx = text.indexOf(closeTag, openIdx + openTag.length);
			if (closeIdx === -1) {
				// Unclosed `<SYSTEM_MESSAGE>...` — hold until the closing tag arrives in a later chunk.
				return { ready: out, held: text.slice(openIdx) };
			}
			let after = closeIdx + closeTag.length;
			while (after < text.length && /\s/.test(text[after]!)) after++;
			cursor = after;
		}
		return { ready: out, held: "" };
	}

	push(kind: StreamKind, chunk: string, emit: (kind: StreamKind, text: string) => void): string | undefined {
		if (!chunk) return undefined;
		if (this.held && this.held.kind !== kind) this.flush(emit);
		let rawText = (this.held?.text ?? "") + chunk;
		this.held = undefined;
		let pendingSystemTag = "";
		if (kind === "text") {
			const split = this.splitPendingSystemMessage(rawText);
			rawText = split.ready;
			pendingSystemTag = split.held;
		}
		const text = rawText;
		if (!text) {
			if (pendingSystemTag) this.held = { kind, text: pendingSystemTag };
			return undefined;
		}

		const emitTracked = (streamKind: StreamKind, value: string): void => {
			if (!value) return;
			if (streamKind === "text") this.updateFenceState(value);
			emit(streamKind, value);
		};

		if (kind === "thinking") {
			const retry = limitNotice(RETRY_NOTICE, text);
			if (retry && text.indexOf("\n", retry.index) !== -1) {
				const visible = text.slice(0, retry.index);
				if (visible) emitTracked(kind, visible);
				return formatAgyError(retry.detail, this.modelId);
			}
			const lineStart = text.lastIndexOf("\n") + 1;
			const retryStart = mayBecomeRetryNotice(text.slice(lineStart)) ? lineStart : text.length;
			const warningStart = TRAILING_WARNING.exec(text)?.index ?? text.length;
			const visible = text.slice(0, Math.min(retryStart, warningStart));
			if (visible.length < text.length) this.held = { kind, text: text.slice(visible.length) };
			if (visible) emitTracked(kind, visible);
			return undefined;
		}

		// Process complete lines in order so opening/closing code fences within the
		// same chunk accurately guard lines inside fenced blocks.
		let cursor = 0;
		let visibleOut = "";
		let trailingHeld = "";
		while (cursor < text.length) {
			const nl = text.indexOf("\n", cursor);
			if (nl === -1) break;
			const line = text.slice(cursor, nl);
			const lineWithNl = text.slice(cursor, nl + 1);
			const startsLine = cursor === 0 ? this.atLineStart : true;
			// Flush any held trailing warning line if real non-whitespace content follows it.
			if (trailingHeld) {
				if (line.trim() === "") {
					trailingHeld += lineWithNl;
					this.atLineStart = true;
					cursor = nl + 1;
					continue;
				}
				visibleOut += trailingHeld;
				trailingHeld = "";
			}
			if (startsLine && this.isFenceToggle(line)) {
				this.inCodeFence = !this.inCodeFence;
				visibleOut += lineWithNl;
				this.atLineStart = true;
				cursor = nl + 1;
				continue;
			}
			if (!this.inCodeFence && startsLine) {
				const retry = limitNotice(RETRY_NOTICE, line);
				if (retry) {
					if (visibleOut) emit(kind, visibleOut);
					return formatAgyError(retry.detail, this.modelId);
				}
				if (/^[ \t]*⚠/.test(line)) {
					// Hold complete warning lines until subsequent prose confirms they are not the final notice.
					trailingHeld = lineWithNl;
					this.atLineStart = true;
					cursor = nl + 1;
					continue;
				}
			}
			visibleOut += lineWithNl;
			this.atLineStart = true;
			cursor = nl + 1;
		}

		const tail = text.slice(cursor);
		if (tail.length > 0) {
			if (trailingHeld) {
				if (tail.trim() === "") {
					this.held = { kind, text: trailingHeld + tail + pendingSystemTag };
					if (visibleOut) emit(kind, visibleOut);
					return undefined;
				}
				visibleOut += trailingHeld;
				trailingHeld = "";
			}
			const tailAtLineStart = cursor === 0 ? this.atLineStart : true;
			const trimmedTail = tail.replace(/^[ \t]+/, "");
			// Hold pure leading indentation and any line starting with ` or ~ until `\n` so
			// split inline ```code``` or indented closing fences are only classified on complete lines.
			const deferFenceCheck =
				tailAtLineStart &&
				(trimmedTail === "" || trimmedTail.startsWith("`") || trimmedTail.startsWith("~"));
			if (
				deferFenceCheck ||
				(!this.inCodeFence && tailAtLineStart && (mayBecomeRetryNotice(tail) || TRAILING_WARNING.test(tail)))
			) {
				this.held = { kind, text: tail + pendingSystemTag };
			} else {
				visibleOut += tail;
				this.atLineStart = false;
				if (pendingSystemTag) this.held = { kind, text: pendingSystemTag };
			}
		} else if (trailingHeld || pendingSystemTag) {
			this.held = { kind, text: trailingHeld + pendingSystemTag };
		}

		if (visibleOut) emit(kind, visibleOut);
		return undefined;
	}

	flush(emit: (kind: StreamKind, text: string) => void): void {
		const held = this.held;
		this.held = undefined;
		if (held) {
			if (held.kind === "text") this.updateFenceState(held.text);
			emit(held.kind, held.text);
		}
	}

	finish(emit: (kind: StreamKind, text: string) => void): string | undefined {
		const held = this.held;
		this.held = undefined;
		if (!held) return undefined;
		if (!(held.kind === "text" && this.inCodeFence)) {
			const retry = limitNotice(RETRY_NOTICE, held.text);
			if (retry) return formatAgyError(retry.detail, this.modelId);
			const limit = limitNotice(FINAL_NOTICE, held.text);
			if (limit) return formatAgyError(limit.detail, this.modelId);
		}
		if (held.kind === "text") this.updateFenceState(held.text);
		emit(held.kind, held.text);
		return undefined;
	}

	reset(): void {
		this.held = undefined;
		this.inCodeFence = false;
		this.atLineStart = true;
	}
}

/** agy can resolve an error-only turn as end_turn with a warning and zero usage. */
export function terminalAcpError(
	message: AssistantMessage,
	result: AcpPromptResult,
	usageOverride?: AcpPromptResult["usage"],
): string | undefined {
	const usage = usageOverride ?? result.turnUsage ?? result.usage;
	if (result.stopReason !== "end_turn" || !usage ||
		usage.outputTokens !== 0 || usage.thoughtTokens !== 0 ||
		message.content.some((part) => part.type !== "text")) return undefined;
	const text = message.content.map((part) => part.type === "text" ? part.text : "").join("").trim();
	const lines = text.split(/\r?\n/).filter((line) => line.trim());
	if (lines.length === 0) return undefined;
	const warning = /^⚠\uFE0F?\s*(?:(?:API error \(attempt \d+\):\s*)?(?:RESOURCE_EXHAUSTED|UNAVAILABLE|INTERNAL|DEADLINE_EXCEEDED|UNAUTHENTICATED|PERMISSION_DENIED|INVALID_ARGUMENT|NOT_FOUND) \(code \d+\): .+|.*(?:quota reached|usage limit reached|quota exceeded|output retries exhausted|agent executor error|prompt (?:is )?too long|context[_ ]length[_ ]exceeded).*)$/i;
	if (lines.every((line) => warning.test(line.trim()) || PLAIN_USAGE_LIMIT_LINE.test(line.trim()))) {
		if (CONTEXT_OVERFLOW_TEXT.test(text)) return `context_length_exceeded: ${text}`;
		if (PLAIN_USAGE_LIMIT_LINE.test(text) && !text.startsWith("⚠")) return `Antigravity quota exceeded: ${text}`;
		return text;
	}
	if (lines.length <= 3 && CONTEXT_OVERFLOW_TEXT.test(text)) {
		return `context_length_exceeded: ${text}`;
	}
	if (lines.length <= 3 && SESSION_NOT_FOUND_TEXT.test(text)) {
		return text;
	}
	return undefined;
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
		? "Antigravity returned an empty response (reasoning-only output with no visible text or tool calls)."
		: "Antigravity returned an empty response (ended the turn without visible output).";
}
