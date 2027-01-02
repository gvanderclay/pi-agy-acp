import type { Message, ToolResultMessage } from "@earendil-works/pi-ai";
import { generateDiffString } from "@earendil-works/pi-coding-agent";
import { isRecord, type AcpSessionUpdate } from "./acp-wire.ts";
import type { HookToolCall } from "./hook-gate.ts";
import { AGY_PROVIDER_ID } from "./models.ts";
import { describeTask, stableId, taskIdFrom, taskStatus, type TaskObservation } from "./task-observation.ts";

export const AGY_COMMAND_TOOL = "agy_command";
export const AGY_EDIT_TOOL = "agy_edit";
export const AGY_WRITE_TOOL = "agy_write";
export const AGY_SEARCH_TOOL = "agy_search_web";
export const AGY_SUBAGENT_TOOL = "agy_invoke_subagent";
export const AGY_MESSAGE_TOOL = "agy_send_message";
export const AGY_TASK_TOOL = "agy_manage_task";
export const AGY_OTHER_TOOL = "agy_tool";
export const AGY_TOOL_NAMES = [
	AGY_COMMAND_TOOL,
	AGY_EDIT_TOOL,
	AGY_WRITE_TOOL,
	AGY_SEARCH_TOOL,
	AGY_SUBAGENT_TOOL,
	AGY_MESSAGE_TOOL,
	AGY_TASK_TOOL,
	AGY_OTHER_TOOL,
] as const;

const NON_TEXT_READ_EXTENSIONS = new Set([
	".pdf", ".docx", ".doc", ".pptx", ".ppt", ".odt", ".odp",
	".xlsx", ".xls", ".ods",
	".mp3", ".wav", ".m4a", ".aac", ".ogg", ".opus", ".flac",
	".mp4", ".webm",
]);

function isNonTextMediaRead(path: string, args: Record<string, unknown>): boolean {
	if (
		args.DocumentOptions !== undefined ||
		args.SpreadsheetOptions !== undefined ||
		args.VideoOptions !== undefined ||
		args.AudioOptions !== undefined
	) {
		return true;
	}
	const dot = path.lastIndexOf(".");
	return dot >= 0 && NON_TEXT_READ_EXTENSIONS.has(path.slice(dot).toLowerCase());
}
const MAX_PREVIEW_CHARS = 2000;
const MAX_MIRROR_OUTPUT_BYTES = 20_480;
const MAX_DIFF_INPUT_BYTES = 512 * 1024;
const OVERSIZED_DIFF_NOTE = "[... diff omitted: file too large ...]";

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
		const len = Buffer.byteLength(chars[i], "utf8");
		if (bytes + len > maxBytes) break;
		bytes += len;
		startIndex = i;
	}
	return chars.slice(startIndex).join("");
}

function capMirrorOutput(text: string, maxBytes = MAX_MIRROR_OUTPUT_BYTES): string {
	const totalBytes = Buffer.byteLength(text, "utf8");
	if (totalBytes <= maxBytes) return text;
	const half = Math.floor((maxBytes - 64) / 2);
	const head = sliceUtf8Head(text, half);
	const tail = sliceUtf8Tail(text, half);
	const omitted = Math.max(1, totalBytes - Buffer.byteLength(head, "utf8") - Buffer.byteLength(tail, "utf8"));
	return `${head}\n[... ${omitted} bytes omitted ...]\n${tail}`;
}

export interface ApprovedToolResult {
	text: string;
	isError: boolean;
	details?: ApprovedToolDetails;
}

export interface ApprovedToolDetails {
	task?: TaskObservation;
	command?: string;
	cwd?: string;
	output?: string;
	exitCode?: number;
	shellExit?: boolean;
	path?: string;
	query?: string;
	diffs?: Array<{ path: string; oldText?: string; newText?: string; diff?: string }>;
}

export type ToolUpdate = Extract<AcpSessionUpdate, { type: "tool_call" | "tool_call_update" }>;

const stringArg = (args: Record<string, unknown>, ...names: string[]): string | undefined => {
	for (const name of names) {
		const value = args[name];
		if (typeof value === "string" && value.length > 0) return value;
	}
	return undefined;
};

const previewArg = (args: Record<string, unknown>, ...names: string[]): string | undefined => {
	for (const name of names) {
		const value = args[name];
		if (typeof value !== "string") continue;
		return value.length > MAX_PREVIEW_CHARS ? `${value.slice(0, MAX_PREVIEW_CHARS - 1)}…` : value;
	}
	return undefined;
};

const booleanArg = (args: Record<string, unknown>, ...names: string[]): boolean | undefined => {
	for (const name of names) {
		const value = args[name];
		if (typeof value === "boolean") return value;
	}
	return undefined;
};

const positiveIntArg = (args: Record<string, unknown>, ...names: string[]): number | undefined => {
	for (const name of names) {
		const value = args[name];
		if (typeof value === "number" && Number.isInteger(value) && value > 0) return value;
	}
	return undefined;
};

const capPreview = (value: string): string =>
	value.length > MAX_PREVIEW_CHARS ? `${value.slice(0, MAX_PREVIEW_CHARS - 1)}…` : value;

function extractEditPreview(args: Record<string, unknown>): { oldText?: string; newText?: string } {
	const directOld = previewArg(args, "Target", "oldText", "OldText");
	const directNew = previewArg(args, "Replacement", "newText", "NewText");
	if (directOld !== undefined || directNew !== undefined) {
		return {
			...(directOld !== undefined ? { oldText: directOld } : {}),
			...(directNew !== undefined ? { newText: directNew } : {}),
		};
	}
	const rawEdits = Array.isArray(args.Edits) ? args.Edits : Array.isArray(args.edits) ? args.edits : undefined;
	if (!rawEdits || rawEdits.length === 0) return {};
	const oldParts: string[] = [];
	const newParts: string[] = [];
	for (const item of rawEdits) {
		if (!isRecord(item)) continue;
		const oldChunk = typeof item.Target === "string" ? item.Target : typeof item.oldText === "string" ? item.oldText : undefined;
		const newChunk = typeof item.Replacement === "string" ? item.Replacement : typeof item.newText === "string" ? item.newText : undefined;
		if (oldChunk !== undefined) oldParts.push(oldChunk);
		if (newChunk !== undefined) newParts.push(newChunk);
	}
	const separator = rawEdits.length > 1 ? "\n---\n" : "";
	return {
		...(oldParts.length > 0 ? { oldText: capPreview(oldParts.join(separator)) } : {}),
		...(newParts.length > 0 ? { newText: capPreview(newParts.join(separator)) } : {}),
	};
}

/** The Pi approval tool call that stands in for one Agy tool call. */
export function approvalToolCall(
	call: HookToolCall,
	subagent: boolean,
	cwd: string,
): { name: string; arguments: Record<string, unknown> } {
	const marker = subagent ? { subagent: true } : {};
	const path = stringArg(
		call.args,
		"Path",
		"AbsolutePath",
		"TargetFile",
		"SearchPath",
		"DirectoryPath",
		"SearchDirectory",
		"TargetPath",
		"File",
		"path",
		"file_path",
		"directory",
		"search_path",
	);
	switch (call.toolName) {
		case "run_command": {
			const command = stringArg(call.args, "CommandLine", "command");
			const bypassSandbox = booleanArg(call.args, "BypassSandbox", "bypassSandbox");
			if (command) {
				return {
					name: AGY_COMMAND_TOOL,
					arguments: {
						command,
						cwd: stringArg(call.args, "Cwd", "cwd") ?? cwd,
						...(bypassSandbox === true ? { bypassSandbox: true } : {}),
						...marker,
					},
				};
			}
			break;
		}
		case "read_file":
		case "view_file":
			// Pi's own read gets the read-only path rules. If Pi cannot run it, the call fails and Agy is denied.
			// For native Agy media/document reads (PDF, Office, audio, video), stream only 1 line so Pi still
			// enforces read-only path rules without loading multi-megabyte binary files into RAM/JSONL.
			if (path) {
				if (isNonTextMediaRead(path, call.args)) {
					return { name: "read", arguments: { path, limit: 1 } };
				}
				const startLine = positiveIntArg(call.args, "StartLine", "startLine", "offset");
				const endLine = positiveIntArg(call.args, "EndLine", "endLine");
				const explicitLimit = positiveIntArg(call.args, "limit", "Limit");
				const limit = explicitLimit ?? (endLine !== undefined ? Math.max(1, endLine - (startLine ?? 1) + 1) : undefined);
				return {
					name: "read",
					arguments: {
						path,
						...(startLine !== undefined ? { offset: startLine } : {}),
						...(limit !== undefined ? { limit } : {}),
					},
				};
			}
			break;
		case "edit_file": {
			if (path) {
				const { oldText, newText } = extractEditPreview(call.args);
				return {
					name: AGY_EDIT_TOOL,
					arguments: {
						path,
						...(oldText !== undefined ? { oldText } : {}),
						...(newText !== undefined ? { newText } : {}),
						...marker,
					},
				};
			}
			break;
		}
		case "write_file": {
			if (path) {
				const content = previewArg(call.args, "Content", "content");
				const overwrite = booleanArg(call.args, "Overwrite", "overwrite");
				const append = booleanArg(call.args, "Append", "append");
				return {
					name: AGY_WRITE_TOOL,
					arguments: {
						path,
						...(content !== undefined ? { content } : {}),
						...(overwrite !== undefined ? { overwrite } : {}),
						...(append !== undefined ? { append } : {}),
						...marker,
					},
				};
			}
			break;
		}
		case "search_web": {
			const query = stringArg(call.args, "query", "Query");
			if (query) return { name: AGY_SEARCH_TOOL, arguments: { query, ...marker } };
			break;
		}
		case "invoke_subagent":
			return { name: AGY_SUBAGENT_TOOL, arguments: { arguments: call.args, ...marker } };
		case "define_subagent":
		case "manage_subagents":
		case "run_workflow":
		case "swarm":
			return { name: AGY_SUBAGENT_TOOL, arguments: { tool: call.toolName, arguments: call.args, ...marker } };
		case "send_message":
			return { name: AGY_MESSAGE_TOOL, arguments: { arguments: call.args, ...marker } };
		case "manage_task": {
			const action = stringArg(call.args, "Action", "action");
			const taskId = stringArg(call.args, "TaskId", "taskId", "task_id");
			return {
				name: AGY_TASK_TOOL,
				arguments: {
					...(action ? { action } : {}),
					...(taskId ? { taskId } : {}),
					arguments: call.args,
					...marker,
				},
			};
		}
	}
	// A top-level path lets Pi's path rules see the file the call touches.
	return { name: AGY_OTHER_TOOL, arguments: { tool: call.toolName, arguments: call.args, ...(path ? { path } : {}), ...marker } };
}

export function toolResultText(result: ToolResultMessage): string {
	return result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n").trim();
}

function emptyCompletionText(name: string | undefined, args: Record<string, unknown>): string {
	switch (name) {
		case "update_steps": {
			const counts = { done: 0, pending: 0, in_progress: 0 };
			for (const step of Array.isArray(args.steps) ? args.steps : []) {
				if (!isRecord(step)) continue;
				const status = step.status;
				if (status === "done" || status === "pending" || status === "in_progress") counts[status]++;
			}
			return counts.done || counts.pending || counts.in_progress
				? `Plan update completed (submitted steps: ${counts.done} done, ${counts.pending} pending, ${counts.in_progress} in progress).`
				: "Plan update completed.";
		}
		case "ask_question":
			return "Question request completed; Agy did not report an answer to Pi.";
		case "search_web":
			return "Web search completed; Agy did not report results to Pi.";
		case "manage_task":
			return "Task management call completed without output.";
		case "invoke_subagent":
			return "Subagent invocation completed without output.";
		case "send_message":
			return "Send-message call completed without output.";
		default:
			return "Agy completed the tool call without output.";
	}
}

export function renderBackgroundDetachedResult(
	tool: ToolUpdate | undefined,
	call?: Pick<HookToolCall, "toolName" | "args"> & { toolCallId?: string },
	observed?: TaskObservation,
): ApprovedToolResult {
	const id = stableId(tool?.toolCallId ?? call?.toolCallId);
	const taskId = taskIdFrom(tool?.rawOutput) ?? taskIdFrom(tool?.rawInput) ?? taskIdFrom(call?.args);
	const task = {
		status: taskStatus(tool?.status),
		...(id ? { toolCallId: id } : {}),
		...(taskId ? { taskId } : {}),
		...observed,
	};
	return {
		text: `Background command detached. Last observed: ${describeTask(task)}.`,
		isError: task.status === "failed" || task.status === "cancelled",
		details: { task },
	};
}

export function renderToolUpdate(
	update: ToolUpdate | undefined,
	call?: Pick<HookToolCall, "toolName" | "args">,
	lookupTask?: (taskId: string) => TaskObservation | undefined,
): ApprovedToolResult {
	if (!update) return { text: "Agy reported no output for this tool call.", isError: false };
	const status = update.status?.trim().toLowerCase();
	const cancelled = status === "cancelled" || status === "canceled";
	const raw = update.rawOutput;
	const input = isRecord(update.rawInput) ? update.rawInput : {};
	const output = isRecord(raw) ? raw : {};
	const details: ApprovedToolDetails = {};
	const code = output.exit_code ?? output.exitCode;
	if (typeof code === "number" && Number.isInteger(code)) details.exitCode = code;
	const shellExit = status === "completed" && details.exitCode !== undefined && details.exitCode !== 0;
	if (shellExit) details.shellExit = true;
	const isError = status === "failed" || shellExit;
	const command = stringArg(input, "CommandLine", "command") ?? stringArg(output, "command") ??
		(update.kind === "execute" || details.exitCode !== undefined ? update.title : undefined);
	const cwd = stringArg(input, "Cwd", "cwd");
	const path =
		stringArg(
			input,
			"Path",
			"AbsolutePath",
			"TargetFile",
			"SearchPath",
			"DirectoryPath",
			"SearchDirectory",
			"TargetPath",
			"File",
			"path",
			"file_path",
		) ??
		update.locations?.[0]?.path ??
		stringArg(output, "path");
	const query = stringArg(input, "query", "Query") ?? stringArg(output, "query");
	if (command) details.command = command;
	if (cwd) details.cwd = cwd;
	if (path) details.path = path;
	if (query) details.query = query;

	const texts: string[] = [];
	for (const item of Array.isArray(update.content) ? update.content : []) {
		if (!isRecord(item)) continue;
		if (item.type === "content" && isRecord(item.content) && typeof item.content.text === "string") {
			texts.push(item.content.text);
		} else if (item.type === "diff" && typeof item.path === "string") {
			details.path ??= item.path;
			const patch = stringArg(item, "diff", "unifiedDiff", "patch");
			if (typeof item.newText === "string") {
				const oldText = typeof item.oldText === "string" ? item.oldText : "";
				const inputBytes = Buffer.byteLength(oldText, "utf8") + Buffer.byteLength(item.newText, "utf8");
				const computedDiff = inputBytes > MAX_DIFF_INPUT_BYTES
					? OVERSIZED_DIFF_NOTE
					: generateDiffString(oldText, item.newText).diff;
				const diff = computedDiff || patch;
				(details.diffs ??= []).push({
					path: item.path,
					...(diff ? { diff: capMirrorOutput(diff) } : {}),
				});
			} else {
				(details.diffs ??= []).push({
					path: item.path,
					...(patch ? { diff: capMirrorOutput(patch) } : {}),
				});
			}
		}
	}
	if (cancelled) {
		return {
			text: "Antigravity cancelled this tool call.",
			isError: true,
			...(details.diffs?.length ? { details } : {}),
		};
	}
	const patch = stringArg(output, "diff", "patch");
	if (patch && !details.diffs) details.diffs = [{ path: path ?? "", diff: capMirrorOutput(patch) }];
	const reportedText = [output.output, texts.join("\n"), raw].find(
		(value): value is string => typeof value === "string" && value.trim().length > 0,
	);
	if (reportedText !== undefined) details.output = capMirrorOutput(reportedText);

	const lines: string[] = [];
	if (details.output) lines.push(details.output);
	if (details.exitCode) lines.push(`(exit code ${details.exitCode})`);
	if (!lines.length && details.diffs) {
		for (const diff of details.diffs) lines.push(`${isError ? "Edit failed:" : "Edited"} ${diff.path}`);
	}
	if (!lines.length && raw != null && typeof raw !== "string" && details.exitCode === undefined) {
		const hasStructuredOutput = !isRecord(raw) || Object.keys(raw).some((key) => key !== "output") ||
			(raw.output != null && typeof raw.output !== "string");
		if (hasStructuredOutput) lines.push(JSON.stringify(raw));
	}
	const args = call?.args ?? input;
	if (!lines.length && status === "completed" && (call?.toolName || update.name) === "manage_task" &&
		stringArg(args, "Action", "action")?.trim().toLowerCase() === "status") {
		const id = taskIdFrom(args);
		const task = id ? lookupTask?.(id) : undefined;
		return {
			text: task ? `Task status (last observed by Pi): ${describeTask(task)}.` : "Task status unknown; Agy did not report the status to Pi.",
			isError: false,
			details: { task: task ?? { status: "unknown", ...(id ? { taskId: id } : {}) } },
		};
	}
	const text = capMirrorOutput(lines.join("\n")) || (isError
		? "Agy reported that the tool call failed."
		: status === "completed"
			? emptyCompletionText(call?.toolName || update.name, call?.args ?? input)
			: "Waiting for tool output.");
	return { text, isError, details };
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
