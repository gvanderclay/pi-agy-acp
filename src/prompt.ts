/**
 * Prompt rendering between Pi messages and ACP `session/prompt` content blocks.
 */

import type { Message, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import type { AcpPromptBlock } from "./acp-wire.ts";

export interface PromptRenderOptions {
	forwardSlashCommands?: boolean;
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
		if (first?.type === "text" && first.text.startsWith("/")) first.text = "\u200b" + first.text;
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
