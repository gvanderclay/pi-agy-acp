/**
 * Prompt rendering between Pi messages and ACP `session/prompt` content blocks.
 */

import type { Message, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import type { AcpPromptBlock } from "./acp-wire.ts";

/** Safe ceiling below `agy 1.6.x`'s empirically observed ~191,400-byte silent prompt truncation limit. */
export const MAX_ACP_PROMPT_TEXT_BYTES = 185_000;

export interface PromptRenderOptions {
	forwardSlashCommands?: boolean;
}

function sliceUtf8Head(text: string, maxBytes: number): string {
	let bytes = 0;
	let end = 0;
	for (const ch of text) {
		const len = Buffer.byteLength(ch, "utf8");
		if (bytes + len > maxBytes) break;
		bytes += len;
		end += ch.length;
	}
	return text.slice(0, end);
}

function sliceUtf8Tail(text: string, maxBytes: number): string {
	const chars = [...text];
	let bytes = 0;
	let startIndex = chars.length;
	for (let i = chars.length - 1; i >= 0; i--) {
		const len = Buffer.byteLength(chars[i]!, "utf8");
		if (bytes + len > maxBytes) break;
		bytes += len;
		startIndex = i;
	}
	return chars.slice(startIndex).join("");
}

/**
 * Ensures total UTF-8 text across `blocks` stays under `maxBytes` (default 185 KB)
 * while preserving the trailing user message intact (trimming earlier context blocks first).
 */
export function guardPromptBlockSize(
	blocks: readonly AcpPromptBlock[],
	maxBytes = MAX_ACP_PROMPT_TEXT_BYTES,
): AcpPromptBlock[] {
	let totalBytes = 0;
	for (const block of blocks) {
		if (block.type === "text") totalBytes += Buffer.byteLength(block.text, "utf8");
	}
	if (totalBytes <= maxBytes) return [...blocks];

	const cloned = blocks.map((block) => (block.type === "text" ? { ...block } : block));
	const lastTextIdx = cloned.findLastIndex((block) => block.type === "text");
	const omitMarker = "[... earlier prompt block omitted to fit Antigravity's 185 KB step limit ...]";
	const omitMarkerBytes = Buffer.byteLength(omitMarker, "utf8");
	let excess = totalBytes - maxBytes;
	for (let i = 0; i < cloned.length && excess > 0; i++) {
		const block = cloned[i]!;
		if (block.type !== "text") continue;
		const bytes = Buffer.byteLength(block.text, "utf8");
		const marker = "\n[... prompt truncated to fit Antigravity's 185 KB step limit ...]\n";
		const markerBytes = Buffer.byteLength(marker, "utf8");
		const targetBytes = Math.max(0, bytes - excess);
		if (targetBytes <= markerBytes + 64) {
			if (i < lastTextIdx) {
				if (omitMarkerBytes < bytes) {
					block.text = omitMarker;
					excess -= bytes - omitMarkerBytes;
				}
				continue;
			}
		}
		const keepBytes = Math.max(64, targetBytes - markerBytes);
		const headBytes = Math.floor(keepBytes * 0.4);
		const tailBytes = Math.max(0, keepBytes - headBytes);
		const nextText = `${sliceUtf8Head(block.text, headBytes)}${marker}${sliceUtf8Tail(block.text, tailBytes)}`;
		const nextBytes = Buffer.byteLength(nextText, "utf8");
		if (nextBytes < bytes) {
			excess -= bytes - nextBytes;
			block.text = nextText;
		}
	}
	return cloned;
}

export function userMessageToPromptBlocks(message: UserMessage, options?: PromptRenderOptions): AcpPromptBlock[] {
	return userMessagesToPromptBlocks([message], options);
}

export function userMessagesToPromptBlocks(
	messages: readonly UserMessage[],
	options?: PromptRenderOptions,
): AcpPromptBlock[] {
	const blocks: AcpPromptBlock[] = [];
	for (const { content } of messages) {
		if (typeof content === "string") {
			if (content.trim()) blocks.push({ type: "text", text: content });
			continue;
		}
		for (const part of content) {
			if (part.type === "text") {
				if (part.text.length > 0) blocks.push({ type: "text", text: part.text });
			} else if (part.type === "image") {
				blocks.push({ type: "image", data: part.data, mimeType: part.mimeType });
			}
		}
	}
	if (!options?.forwardSlashCommands) {
		const first = blocks.find((block) => block.type === "text" && block.text.trim());
		if (first?.type === "text" && first.text.trimStart().startsWith("/")) first.text = "\u200b" + first.text;
	}
	return blocks;
}

export interface PostAssistantTail {
	toolResults: ToolResultMessage[];
	steeringUsers: UserMessage[];
}

/**
 * Extracts all `toolResult` messages and any interleaved/trailing user steering
 * messages appearing after the last assistant message in the transcript.
 */
export function extractPostAssistantTail(messages: readonly Message[]): PostAssistantTail | null {
	const lastAssistantIdx = messages.findLastIndex((m) => m.role === "assistant");
	if (lastAssistantIdx < 0) return null;

	const toolResults: ToolResultMessage[] = [];
	const steeringUsers: UserMessage[] = [];
	for (const message of messages.slice(lastAssistantIdx + 1)) {
		if (message.role === "toolResult") toolResults.push(message);
		else if (message.role === "user") steeringUsers.push(message);
	}

	return { toolResults, steeringUsers };
}
