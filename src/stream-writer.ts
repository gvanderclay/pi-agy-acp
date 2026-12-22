import type { Api, AssistantMessage, AssistantMessageEventStream, JsonObject, Model, Usage } from "@earendil-works/pi-ai";
import type { AcpPromptResult } from "./acp-wire.ts";

export const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function zeroUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

export const newAssistantMessage = (model: Model<Api>): AssistantMessage => ({
	role: "assistant",
	content: [],
	api: model.api,
	provider: model.provider,
	model: model.id,
	usage: zeroUsage(),
	stopReason: "pending",
	timestamp: Date.now(),
});

/** Builds a balanced Pi `AssistantMessageEventStream` writer. */
export function createMessageWriter(stream: AssistantMessageEventStream, message: AssistantMessage) {
	let open: { type: "text" | "thinking"; contentIndex: number; content: string } | null = null;
	let started = false;
	let settled = false;

	const ensureStarted = (): void => {
		if (started) return;
		started = true;
		stream.push({ type: "start", partial: message });
	};

	const closeOpenBlock = (): void => {
		if (!open) return;
		const { type, contentIndex, content } = open;
		stream.push({ type: `${type}_end`, contentIndex, content, partial: message });
		open = null;
	};

	const append = (type: "text" | "thinking", delta: string): void => {
		if (!delta || settled) return;
		ensureStarted();
		if (open?.type !== type) {
			closeOpenBlock();
			open = { type, contentIndex: message.content.length, content: "" };
			message.content.push(type === "text" ? { type, text: "" } : { type, thinking: "" });
			stream.push({ type: `${type}_start`, contentIndex: open.contentIndex, partial: message });
		}
		open.content += delta;
		const block = message.content[open.contentIndex];
		if (block?.type === "text") block.text = open.content;
		else if (block?.type === "thinking") block.thinking = open.content;
		stream.push({ type: `${type}_delta`, contentIndex: open.contentIndex, delta, partial: message });
	};

	const emitToolCall = (id: string, name: string, args: Record<string, unknown>): void => {
		if (settled) return;
		ensureStarted();
		closeOpenBlock();
		const contentIndex = message.content.length;
		const toolCall = { type: "toolCall" as const, id, name, arguments: args as JsonObject };
		message.content.push(toolCall);
		stream.push({ type: "toolcall_start", contentIndex, partial: message });
		stream.push({ type: "toolcall_delta", contentIndex, delta: JSON.stringify(args), partial: message });
		stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: message });
	};

	const settle = (push: () => void): void => {
		if (settled) return;
		settled = true;
		closeOpenBlock();
		push();
		stream.end(message);
	};

	const done = (reason: "stop" | "length" | "toolUse"): void =>
		settle(() => {
			ensureStarted();
			message.stopReason = reason;
			stream.push({ type: "done", reason, message });
		});

	const fail = (reason: "error" | "aborted", error: string): void =>
		settle(() => {
			message.stopReason = reason;
			message.errorMessage = error;
			stream.push({ type: "error", reason, error: message });
		});

	return { ensureStarted, append, emitToolCall, done, fail, get isSettled() { return settled; } };
}

export type MessageWriter = ReturnType<typeof createMessageWriter>;

export function finishFromStopReason(writer: MessageWriter, stopReason: AcpPromptResult["stopReason"]): void {
	switch (stopReason) {
		case "end_turn":
			writer.done("stop");
			return;
		case "max_tokens":
			writer.done("length");
			return;
		case "max_turn_requests":
			// Do not emit "length": Pi treats low-output "length" stops as recoverable context overflow.
			writer.fail("error", "Antigravity reached its maximum tool-call turn limit (max_turn_requests).");
			return;
		case "refusal":
			writer.fail("error", "Antigravity refused to continue this turn.");
			return;
		case "cancelled":
			writer.fail("aborted", "Request was aborted");
			return;
		default: {
			const _exhaustive: never = stopReason;
			void _exhaustive;
		}
	}
}
