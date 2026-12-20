import type { Message, ToolResultMessage } from "@earendil-works/pi-ai";
import { isRecord, type AcpSessionUpdate } from "./acp-wire.ts";
import type { HookToolCall } from "./hook-gate.ts";
import { AGY_PROVIDER_ID } from "./models.ts";

export const AGY_COMMAND_TOOL = "agy_command";
export const AGY_EDIT_TOOL = "agy_edit";
export const AGY_SEARCH_TOOL = "agy_search_web";
export const AGY_SUBAGENT_TOOL = "agy_invoke_subagent";
export const AGY_MESSAGE_TOOL = "agy_send_message";
export const AGY_OTHER_TOOL = "agy_tool";
export const AGY_TOOL_NAMES = [
	AGY_COMMAND_TOOL,
	AGY_EDIT_TOOL,
	AGY_SEARCH_TOOL,
	AGY_SUBAGENT_TOOL,
	AGY_MESSAGE_TOOL,
	AGY_OTHER_TOOL,
] as const;

export interface ApprovedToolResult {
	text: string;
	isError: boolean;
}

export type ToolUpdate = Extract<AcpSessionUpdate, { type: "tool_call" | "tool_call_update" }>;

const stringArg = (args: Record<string, unknown>, ...names: string[]): string | undefined => {
	for (const name of names) {
		const value = args[name];
		if (typeof value === "string" && value.length > 0) return value;
	}
	return undefined;
};

/** The Pi approval tool call that stands in for one Agy tool call. */
export function approvalToolCall(
	call: HookToolCall,
	subagent: boolean,
	cwd: string,
): { name: string; arguments: Record<string, unknown> } {
	const marker = subagent ? { subagent: true } : {};
	const path = stringArg(call.args, "Path", "AbsolutePath", "TargetFile");
	switch (call.toolName) {
		case "run_command": {
			const command = stringArg(call.args, "CommandLine");
			if (command) return { name: AGY_COMMAND_TOOL, arguments: { command, cwd: stringArg(call.args, "Cwd") ?? cwd, ...marker } };
			break;
		}
		case "read_file":
		case "view_file":
			// Pi's own read gets the read-only path rules. If Pi cannot run it, the call fails and Agy is denied.
			if (path) return { name: "read", arguments: { path } };
			break;
		case "edit_file":
		case "write_file":
			if (path) return { name: AGY_EDIT_TOOL, arguments: { path, ...marker } };
			break;
		case "search_web": {
			const query = stringArg(call.args, "query", "Query");
			if (query) return { name: AGY_SEARCH_TOOL, arguments: { query, ...marker } };
			break;
		}
		case "invoke_subagent":
			return { name: AGY_SUBAGENT_TOOL, arguments: { arguments: call.args, ...marker } };
		case "send_message":
			return { name: AGY_MESSAGE_TOOL, arguments: { arguments: call.args, ...marker } };
	}
	// A top-level path lets Pi's path rules see the file the call touches.
	return { name: AGY_OTHER_TOOL, arguments: { tool: call.toolName, arguments: call.args, ...(path ? { path } : {}), ...marker } };
}

export function toolResultText(result: ToolResultMessage): string {
	return result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n").trim();
}

export function renderToolUpdate(update: ToolUpdate | undefined): ApprovedToolResult {
	if (!update) return { text: "Agy reported no output for this tool call.", isError: false };
	const isError = update.status === "failed";
	const raw = update.rawOutput;
	if (isRecord(raw)) {
		const lines: string[] = [];
		if (typeof raw.output === "string") lines.push(raw.output);
		if (typeof raw.exit_code === "number" && raw.exit_code !== 0) lines.push(`(exit code ${raw.exit_code})`);
		if (lines.length > 0) return { text: lines.join("\n"), isError };
	}
	if (Array.isArray(update.content)) {
		const texts = update.content.flatMap((item: unknown) => {
			if (!isRecord(item)) return [];
			if (item.type === "content" && isRecord(item.content) && typeof item.content.text === "string") return [item.content.text];
			if (item.type === "diff" && typeof item.path === "string") return [`Edited ${item.path}`];
			return [];
		});
		if (texts.length > 0) return { text: texts.join("\n"), isError };
	}
	if (typeof raw === "string" && raw) return { text: raw, isError };
	if (raw !== undefined) return { text: JSON.stringify(raw), isError };
	return { text: isError ? "Agy reported that the tool call failed." : "Done.", isError };
}

const userText = (message: Message): string =>
	message.role === "user"
		? typeof message.content === "string"
			? message.content
			: message.content.map((part) => (part.type === "text" ? part.text : "")).join("")
		: "";

/** Drops what Agy must not be sent: the results of Agy's own approval tool calls. */
export function forwardable(messages: readonly Message[], all: readonly Message[]): Message[] {
	const agyCallIds = new Set(
		all.flatMap((message) =>
			message.role === "assistant" && message.provider === AGY_PROVIDER_ID
				? message.content.flatMap((part) => (part.type === "toolCall" ? [part.id] : []))
				: [],
		),
	);
	return messages.filter((message) => {
		if (message.role === "system") return false;
		if (message.role === "assistant") return true;
		if (message.role === "toolResult") return !agyCallIds.has(message.toolCallId);
		return userText(message).trim().length > 0 || (typeof message.content !== "string" && message.content.length > 0);
	});
}
