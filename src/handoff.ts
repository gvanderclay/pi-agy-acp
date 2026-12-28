/**
 * Paseo-style bounded `<chat-history-summary>` builder for cross-provider switches
 * into `agy-native` (`other -> agy` and `agy -> other -> agy`).
 *
 * Strips thinking blocks and raw tool outputs, collapses each tool call to a
 * single <=200-char line, keeps at most the trailing 80 items, and fits the
 * entire block within 100,000 characters (safely below `agy acp`'s ~192 KB
 * single-step prompt limit).
 */

import type { AssistantMessage, Message, ToolCall, UserMessage } from "@earendil-works/pi-ai";
import { isRecord } from "./acp-wire.ts";

export const HANDOFF_TAIL_LIMIT = 80;
export const MAX_HANDOFF_CONTEXT_CHARS = 100_000;
export const MAX_TOOL_SUMMARY_CHARS = 200;
const MAX_HANDOFF_METADATA_CHARS = 1_000;
const HANDOFF_OMITTED_MARKER = "[Earlier chat history omitted]\n";

export type HandoffKind = "initial" | "intervening";

export interface CrossProviderHandoffOptions {
	kind: HandoffKind;
	messages: readonly Message[];
	cwd?: string;
	sessionName?: string;
	sessionFile?: string;
	tailLimit?: number;
	budgetChars?: number;
}

function trimMetadata(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	return trimmed ? trimmed.slice(0, MAX_HANDOFF_METADATA_CHARS) : undefined;
}

function collapseWhitespace(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

function capLine(text: string, maxChars: number): string {
	const normalized = collapseWhitespace(text);
	if (normalized.length <= maxChars) return normalized;
	return `${normalized.slice(0, Math.max(0, maxChars - 3))}...`;
}

function firstStringArg(args: Record<string, unknown>, ...keys: string[]): string | undefined {
	for (const key of keys) {
		const value = args[key];
		if (typeof value === "string" && value.trim().length > 0) return value.trim();
	}
	return undefined;
}

function summarizeToolCall(call: ToolCall, failed: boolean, exitCode?: number): string {
	const args = isRecord(call.arguments) ? call.arguments : {};
	const name = call.name;
	let label = name;
	let detail: string | undefined;

	switch (name) {
		case "read":
		case "read_file":
		case "view_file":
			label = "Read";
			detail = firstStringArg(args, "path", "Path", "AbsolutePath", "TargetFile");
			break;
		case "edit":
		case "edit_file":
		case "agy_edit":
			label = "Edit";
			detail = firstStringArg(args, "path", "Path", "AbsolutePath", "TargetFile");
			break;
		case "write":
		case "write_file":
		case "agy_write":
			label = "Write";
			detail = firstStringArg(args, "path", "Path", "AbsolutePath", "TargetFile");
			break;
		case "bash":
		case "run_command":
		case "agy_command":
			label = "Shell";
			detail = firstStringArg(args, "command", "CommandLine");
			break;
		case "grep":
		case "find":
		case "ls":
			label = name === "ls" ? "List" : "Search";
			detail = firstStringArg(args, "pattern", "query", "path", "glob");
			break;
		case "search_web":
		case "agy_search_web":
			label = "WebSearch";
			detail = firstStringArg(args, "query", "Query");
			break;
		case "codemode":
			label = "Codemode";
			break;
		default: {
			detail = firstStringArg(args, "path", "Path", "command", "CommandLine", "query", "Query", "task", "prompt", "Prompt");
			if (!detail && Object.keys(args).length > 0) {
				try {
					detail = JSON.stringify(args);
				} catch {
					detail = undefined;
				}
			}
			break;
		}
	}

	const markers: string[] = [];
	if (failed) markers.push("failed");
	if (exitCode !== undefined && exitCode !== 0) markers.push(`exit ${exitCode}`);
	const suffix = markers.length > 0 ? ` (${markers.join(", ")})` : "";
	const prefix = `[${label}]`;
	if (!detail) return `${prefix}${suffix}`;
	const detailBudget = Math.max(16, MAX_TOOL_SUMMARY_CHARS - prefix.length - 1 - suffix.length);
	return `${prefix} ${capLine(detail, detailBudget)}${suffix}`;
}

function userMessageText(message: UserMessage): string {
	if (typeof message.content === "string") return message.content.trim();
	const parts: string[] = [];
	let images = 0;
	for (const part of message.content) {
		if (part.type === "text" && part.text.trim()) parts.push(part.text.trim());
		else if (part.type === "image") images += 1;
	}
	if (images > 0) parts.push(`[${images} image attachment${images === 1 ? "" : "s"}]`);
	return parts.join("\n").trim();
}

function collectSourceModels(messages: readonly Message[]): string[] {
	const models: string[] = [];
	const seen = new Set<string>();
	for (const message of messages) {
		if (message.role !== "assistant") continue;
		const label = message.provider && message.model
			? `${message.provider}/${message.model}`
			: message.provider || message.model || "another model";
		if (seen.has(label)) continue;
		seen.add(label);
		models.push(label);
	}
	return models;
}

function curateHandoffEntries(messages: readonly Message[]): string[] {
	const failedToolCalls = new Set<string>();
	const toolExitCodes = new Map<string, number>();
	for (const message of messages) {
		if (message.role !== "toolResult") continue;
		if (message.isError) failedToolCalls.add(message.toolCallId);
		if (!isRecord(message.details)) continue;
		const code = message.details.exitCode ?? message.details.exit_code;
		if (typeof code === "number" && Number.isInteger(code) && code !== 0) {
			toolExitCodes.set(message.toolCallId, code);
		}
	}

	const entries: string[] = [];
	for (const message of messages) {
		if (message.role === "user") {
			const text = userMessageText(message);
			if (text) entries.push(`[User] ${text}`);
			continue;
		}
		if (message.role !== "assistant") continue;
		const assistant = message as AssistantMessage;
		const textParts: string[] = [];
		const toolLines: string[] = [];
		for (const part of assistant.content) {
			if (part.type === "text" && part.text.trim()) textParts.push(part.text.trim());
			else if (part.type === "toolCall") {
				toolLines.push(summarizeToolCall(part, failedToolCalls.has(part.id), toolExitCodes.get(part.id)));
			}
		}
		if (textParts.length > 0) entries.push(`[Assistant] ${textParts.join("\n")}`);
		entries.push(...toolLines);
	}
	return entries;
}

function wrapHandoff(input: {
	kind: HandoffKind;
	sources: readonly string[];
	body: string;
	sessionName?: string;
	cwd?: string;
	sessionFile?: string;
}): string {
	const fromLabel = input.sources.length > 0 ? input.sources.join(", ") : "another model";
	const header = [
		input.kind === "initial"
			? `Chat history from this Pi conversation before switching from ${fromLabel} to Antigravity.`
			: `Intervening chat history from this Pi conversation (handled by ${fromLabel}) since your last Antigravity turn.`,
	];
	const title = trimMetadata(input.sessionName);
	const cwd = trimMetadata(input.cwd);
	const sessionFile = trimMetadata(input.sessionFile);
	if (title) header.push(`Conversation: ${title}`);
	if (cwd) header.push(`Directory: ${cwd}`);
	if (sessionFile) header.push(`Session file: ${sessionFile}`);
	return `<chat-history-summary>\n${header.join("\n")}\n\n${input.body}\n</chat-history-summary>`;
}

function fitHandoffEntries(
	entries: readonly string[],
	budget: number,
	alreadyHasOlder: boolean,
): string {
	const prefix = alreadyHasOlder ? HANDOFF_OMITTED_MARKER : "";
	const fullJoined = entries.join("\n");
	if (prefix.length + fullJoined.length <= budget) return prefix + fullJoined;

	const selected: string[] = [];
	let remaining = Math.max(0, budget - HANDOFF_OMITTED_MARKER.length);
	for (let index = entries.length - 1; index >= 0; index--) {
		const text = entries[index]!;
		const size = text.length + (selected.length > 0 ? 1 : 0);
		if (size > remaining) {
			if (selected.length === 0 && remaining > 0) {
				const marker = "\n[Message truncated]\n";
				if (remaining > marker.length + 2) {
					const available = remaining - marker.length;
					const head = Math.ceil(available / 2);
					selected.push(text.slice(0, head) + marker + text.slice(-(available - head)));
				} else {
					selected.push(text.slice(0, remaining));
				}
			}
			break;
		}
		selected.push(text);
		remaining -= size;
	}

	selected.reverse();
	return HANDOFF_OMITTED_MARKER + selected.join("\n");
}

/**
 * Builds a bounded `<chat-history-summary>` block for a cross-provider switch into Agy,
 * or `undefined` when there are no non-empty items to summarize.
 */
export function buildCrossProviderHandoff(options: CrossProviderHandoffOptions): string | undefined {
	const allEntries = curateHandoffEntries(options.messages);
	if (allEntries.length === 0) return undefined;

	const tailLimit = options.tailLimit ?? HANDOFF_TAIL_LIMIT;
	const budgetChars = options.budgetChars ?? MAX_HANDOFF_CONTEXT_CHARS;
	const tailExceeded = allEntries.length > tailLimit;
	const boundedEntries = tailExceeded ? allEntries.slice(-tailLimit) : allEntries;
	const sources = collectSourceModels(options.messages);

	const overhead = wrapHandoff({
		kind: options.kind,
		sources,
		body: "",
		sessionName: options.sessionName,
		cwd: options.cwd,
		sessionFile: options.sessionFile,
	}).length;
	const bodyBudget = Math.max(0, budgetChars - overhead);
	const body = fitHandoffEntries(boundedEntries, bodyBudget, tailExceeded);

	return wrapHandoff({
		kind: options.kind,
		sources,
		body,
		sessionName: options.sessionName,
		cwd: options.cwd,
		sessionFile: options.sessionFile,
	});
}
