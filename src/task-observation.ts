import { isRecord } from "./acp-wire.ts";

/** The three ACP identifiers are separate namespaces. Never derive one from another. */
export type TaskReference = { taskId: string } | { toolCallId: string };
export interface TaskObservation {
	taskId?: string;
	toolCallId?: string;
	terminalId?: string;
	status: "running" | "completed" | "failed" | "cancelled" | "unknown";
	exitCode?: number;
	startedAt?: number;
	endedAt?: number;
}

// IDs are copied into Pi entries and, on explicit user request, /agy bg prompts.
// Reject malformed values instead of truncating or normalizing them into a match.
export function stableId(value: unknown): string | undefined {
	// Native manage_task identifiers may be scoped as <conversation-id>/task-123.
	// Keep the whole identifier; matching the numeric suffix would cross sessions.
	return typeof value === "string" && value.length <= 256 && /^[A-Za-z0-9_:.@-]+(?:\/task-[0-9]+)?$/.test(value)
		? value : undefined;
}

export function taskIdFrom(value: unknown): string | undefined {
	if (!isRecord(value)) return undefined;
	const fields = [value.TaskId, value.taskId, value.task_id].filter(id => id != null);
	return fields.every(id => id === fields[0]) ? stableId(fields[0]) : undefined;
}

export function taskStatus(status: string | undefined, exitCode?: number): TaskObservation["status"] {
	switch (status?.trim().toLowerCase()) {
		case "running":
		case "in_progress": return "running";
		case "cancelled":
		case "canceled": return "cancelled";
		case "failed": return "failed";
		// Completion can acknowledge a launch, not the command's exit.
		case "completed": return exitCode === undefined ? "unknown" : exitCode === 0 ? "completed" : "failed";
		default: return "unknown";
	}
}

export function describeTask(task: TaskObservation): string {
	const id = task.taskId ?? (task.toolCallId ? `tool:${task.toolCallId}` : task.terminalId ? `terminal:${task.terminalId}` : undefined);
	return `${id ? `${id}: ` : ""}${task.status}${task.exitCode !== undefined ? ` (exit ${task.exitCode})` : ""}`;
}
