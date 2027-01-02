/**
 * Read-only Pi UI for Antigravity's running subagents and background work.
 *
 * The widget observes official ACP `session/update` notifications only. It
 * never sends requests to Agy and never reads Agy's private state files.
 */

import type { ExtensionContext, ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
import { isRecord } from "./acp-wire.ts";
import { truncateAnsiLine } from "./permissions-ui.ts";
import { stableId, taskIdFrom, taskStatus, type TaskObservation, type TaskReference } from "./task-observation.ts";

export const ACTIVITY_WIDGET_KEY = "agy-activity";
export const ACTIVITY_STATUS_KEY = "agy";

const DEFAULT_REFRESH_MS = 1_000;
const DEFAULT_MAX_ITEMS = 4;
const DEFAULT_MAX_RECENT = 10;
const MAX_TITLE_CHARS = 80;
const MAX_OUTPUT_LINE_CHARS = 120;
const TERMINAL_TOOL_STATUSES = new Set(["completed", "failed", "cancelled", "canceled"]);
const SUBAGENT_TOOLS = ["invoke_subagent", "start_subagent", "define_subagent", "manage_subagents"];
// A manage_task call (including a status check) is not itself a background task.
const BACKGROUND_TOOLS = ["schedule", "run_workflow"];
/** Titles that safely imply a background tool (excluding bare "schedule", which matches file names like schedule.ts). */
const BACKGROUND_TITLE_TOOLS = ["run_workflow"];

export type ActivityKind = "subagent" | "task";
type ActivityUi = Pick<ExtensionUIContext, "setWidget" | "setStatus">;

export interface ActivityItemSnapshot {
	id: string;
	taskId?: string;
	kind: ActivityKind;
	title: string;
	command?: string;
	status: string;
	startedAt: number;
	endedAt?: number;
	exitCode?: number;
	lastOutputLine?: string;
}

export interface ActivitySnapshot {
	running: ActivityItemSnapshot[];
	recent: ActivityItemSnapshot[];
}

interface ToolState {
	id: string;
	taskId?: string;
	name?: string;
	title?: string;
	kind?: string;
	status: string;
	rawInput?: unknown;
	command?: string;
	lastOutputLine?: string;
	startedAt: number;
	updatedAt: number;
	explicitKind?: ActivityKind;
}

interface SubagentState {
	id: string;
	title?: string;
	description?: string;
	state?: string;
	active: boolean;
	startedAt: number;
	updatedAt: number;
}

interface TerminalState {
	id: string;
	taskId?: string;
	command?: string;
	startedAt: number;
	updatedAt: number;
}

interface BackgroundSnapshotEntry {
	type: string;
	taskId?: string;
	startedAt: number;
}

interface DisplayItem {
	id: string;
	taskId?: string;
	kind: ActivityKind;
	title: string;
	status: string;
	startedAt: number;
	snapshotKind?: ActivityKind;
	snapshotStartedAt?: number;
	command?: string;
	lastOutputLine?: string;
}

interface ParsedActivityUpdate {
	data: Record<string, unknown>;
	raw: boolean;
	variant: string;
}

export interface ActivityWidgetOptions {
	refreshMs?: number;
	maxItems?: number;
	onTaskFinished?: (item: ActivityItemSnapshot, receipt?: TaskObservation & { acpSessionId: string }) => void;
	maxRecent?: number;
}

/** Whitelist observation metadata; never persist titles, command lines or output previews. */
function observation(item: ActivityItemSnapshot): TaskObservation | undefined {
	if (item.kind !== "task") return undefined;
	const toolCallId = item.id.startsWith("tool:") ? stableId(item.id.slice(5)) : undefined;
	const terminalId = item.id.startsWith("terminal:") ? stableId(item.id.slice(9)) : undefined;
	if (!toolCallId && !terminalId) return undefined;
	const status = taskStatus(item.status, item.exitCode);
	return {
		...(toolCallId ? { toolCallId } : { terminalId }),
		...(item.taskId ? { taskId: item.taskId } : {}),
		status,
		startedAt: item.startedAt,
		...(item.endedAt !== undefined ? { endedAt: item.endedAt } : {}),
		...(item.exitCode !== undefined && (status === "completed" || status === "failed") ? { exitCode: item.exitCode } : {}),
	};
}

function parseUpdate(input: unknown): ParsedActivityUpdate | undefined {
	if (!isRecord(input)) return undefined;
	const data = isRecord(input.update) ? input.update : input;
	const raw = typeof data.sessionUpdate === "string";
	const variant = raw
		? data.sessionUpdate
		: typeof data.type === "string"
			? data.type
			: undefined;
	if (typeof variant !== "string") return undefined;
	return { data, raw, variant };
}

function hasField(update: ParsedActivityUpdate, key: string): boolean {
	return update.raw ? Object.prototype.hasOwnProperty.call(update.data, key) : update.data[key] !== undefined;
}

function textValue(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function nullableText(update: ParsedActivityUpdate, key: string): string | undefined {
	const value = update.data[key];
	return value === null ? undefined : textValue(value);
}

function compactTitle(text: string): string {
	const single = text.replace(/\s+/g, " ").trim();
	return single.length > MAX_TITLE_CHARS ? `${single.slice(0, MAX_TITLE_CHARS - 1)}…` : single;
}

function normalizeStatus(status: string | undefined): string {
	const value = (status ?? "pending").trim().toLowerCase();
	if (value === "in_progress" || value === "running") return "running";
	if (value === "requires_action") return "waiting";
	if (value === "pending" || value === "paused") return value;
	return value || "pending";
}

function isTerminalToolStatus(status: string): boolean {
	return TERMINAL_TOOL_STATUSES.has(status.trim().toLowerCase());
}

function isActiveSubagentState(state: string | undefined): boolean {
	const value = state?.trim().toLowerCase();
	return value === "running" || value === "requires_action";
}

function formatDuration(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
	return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

// Strip ANSI escape sequences (CSI incl. C1, OSC, and two-byte escapes) plus C0/C1 controls.
const ANSI_PATTERN = /(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]|\u001b\](?:[^\u0007\u001b]|\u001b(?!\\))*(?:\u0007|\u001b\\)?|\u001b[ -/]*[0-~]/g;
const CONTROL_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;

function lastOutputLine(raw: string): string | undefined {
	const clean = raw.replace(ANSI_PATTERN, "").replace(CONTROL_PATTERN, "").replace(/\r\n?/g, "\n");
	const lines = clean
		.split("\n")
		.map((line) => line.replace(/\s+/g, " ").trim())
		.filter((line) => line.length > 0);
	const last = lines.at(-1);
	if (!last) return undefined;
	return last.length > MAX_OUTPUT_LINE_CHARS
		? `${last.slice(0, MAX_OUTPUT_LINE_CHARS - 1)}…`
		: last;
}

function outputLineFromValue(value: unknown): string | undefined {
	if (typeof value === "string") return lastOutputLine(value);
	if (Array.isArray(value)) {
		for (let index = value.length - 1; index >= 0; index--) {
			const line = outputLineFromValue(value[index]);
			if (line) return line;
		}
		return undefined;
	}
	if (!isRecord(value)) return undefined;
	for (const key of ["output", "text"]) {
		if (typeof value[key] === "string") {
			const line = lastOutputLine(value[key]);
			if (line) return line;
		}
	}
	if ("content" in value) return outputLineFromValue(value.content);
	return undefined;
}

function outputFromUpdate(update: ParsedActivityUpdate): string | undefined {
	return outputLineFromValue(update.data.rawOutput) ?? outputLineFromValue(update.data.content);
}

function findExitCode(value: unknown): number | undefined {
	if (Array.isArray(value)) {
		for (const entry of value) {
			const code = findExitCode(entry);
			if (code !== undefined) return code;
		}
		return undefined;
	}
	if (!isRecord(value)) return undefined;
	for (const key of ["exit_code", "exitCode"]) {
		const candidate = value[key];
		if (typeof candidate === "number" && Number.isInteger(candidate)) return candidate;
	}
	if ("content" in value) return findExitCode(value.content);
	return undefined;
}

function exitCodeFromUpdate(update: ParsedActivityUpdate): number | undefined {
	return findExitCode(update.data.rawOutput) ?? findExitCode(update.data.content);
}

function rawInputString(rawInput: unknown, keys: readonly string[]): string | undefined {
	if (!isRecord(rawInput)) return undefined;
	for (const key of keys) {
		const value = textValue(rawInput[key]);
		if (value) return value;
	}
	return undefined;
}

function titleMatchesTool(title: string | undefined, names: readonly string[]): boolean {
	if (!title) return false;
	const lower = title.toLowerCase();
	return names.some((name) => {
		const spaced = name.replaceAll("_", " ");
		const pattern = new RegExp(`\\b(?:${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}|${spaced.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})\\b`, "i");
		return pattern.test(lower);
	});
}

function explicitToolKind(state: ToolState): ActivityKind | undefined {
	const name = state.name?.trim().toLowerCase();
	if (name && (SUBAGENT_TOOLS.includes(name) || titleMatchesTool(name, SUBAGENT_TOOLS))) return "subagent";
	if (name && (BACKGROUND_TOOLS.includes(name) || titleMatchesTool(name, BACKGROUND_TOOLS))) return "task";
	if (titleMatchesTool(state.title, SUBAGENT_TOOLS)) return "subagent";
	if (titleMatchesTool(state.title, BACKGROUND_TITLE_TOOLS)) return "task";
	if (isRecord(state.rawInput)) {
		if ("DurationSeconds" in state.rawInput || "CronExpression" in state.rawInput) return "task";
		const flags = [
			state.rawInput.IsDaemon,
			state.rawInput.isDaemon,
			state.rawInput.Background,
			state.rawInput.background,
			state.rawInput.RunInBackground,
			state.rawInput.runInBackground,
			state.rawInput.run_in_background,
		];
		if (flags.some((value) => value === true)) return "task";
	}
	return undefined;
}

function toolDisplayTitle(state: ToolState, kind: ActivityKind): string {
	if (state.title) return compactTitle(state.title);
	if (kind === "subagent") {
		const subagent = rawInputString(state.rawInput, ["Role", "role", "Prompt", "prompt", "Description", "description"]);
		if (subagent) return compactTitle(subagent);
	}
	const fallback = rawInputString(state.rawInput, [
		"CommandLine", "command", "Prompt", "prompt", "CronExpression", "DurationSeconds", "Description", "description",
	]);
	if (fallback) return compactTitle(fallback);
	if (state.name) return compactTitle(state.name);
	return compactTitle(state.id);
}

function subagentDisplayTitle(state: SubagentState): string {
	if (state.title) return compactTitle(state.title);
	if (state.description) return compactTitle(state.description);
	return compactTitle(state.id);
}

export class ActivityWidget {
	private readonly refreshMs: number;
	private readonly maxItems: number;
	private readonly maxRecent: number;
	private readonly onTaskFinished: ActivityWidgetOptions["onTaskFinished"];
	private ui: ActivityUi | undefined;
	private activeSessionId: string | undefined;
	private timer: NodeJS.Timeout | undefined;
	private lastWidgetLines: string[] | undefined;
	private lastStatusText: string | undefined;
	private readonly toolStates = new Map<string, ToolState>();
	private readonly subagentStates = new Map<string, SubagentState>();
	private readonly terminalStates = new Map<string, TerminalState>();
	private readonly finishedKeys = new Set<string>();
	private readonly background = new Map<string, BackgroundSnapshotEntry>();
	private readonly backgroundHistory = new Map<string, BackgroundSnapshotEntry>();
	private readonly recent: ActivityItemSnapshot[] = [];

	constructor(options: ActivityWidgetOptions = {}) {
		this.refreshMs = options.refreshMs ?? DEFAULT_REFRESH_MS;
		this.maxItems = options.maxItems ?? DEFAULT_MAX_ITEMS;
		this.onTaskFinished = options.onTaskFinished;
		const configuredRecent = options.maxRecent ?? DEFAULT_MAX_RECENT;
		this.maxRecent = Number.isFinite(configuredRecent)
			? Math.max(0, Math.floor(configuredRecent))
			: DEFAULT_MAX_RECENT;
	}

	/** Attaches the current Pi session UI; a new session starts with clean state. */
	attach(ctx: Pick<ExtensionContext, "hasUI" | "ui">): void {
		this.clearUi();
		this.resetData();
		this.ui = ctx.hasUI ? ctx.ui : undefined;
		this.sync();
	}

	/** Clears the UI and state while keeping the current UI context for later updates. */
	clear(): void {
		this.resetData();
		this.clearUi();
	}

	/** Cancels/clears observable work and its UI, e.g. when Pi aborts a turn. */
	cancel(): void {
		this.clear();
	}

	/**
	 * Drops tool entries whose terminal `tool_call_update` never arrived before turn end,
	 * keeping only work confirmed in official `background` snapshots (or unexpired timers).
	 */
	settleOpenTasks(): void {
		let changed = false;
		const now = Date.now();
		for (const [id, tool] of [...this.toolStates.entries()]) {
			if (this.background.has(`tool:${id}`)) continue;
			const durationSec =
				isRecord(tool.rawInput) && typeof tool.rawInput.DurationSeconds === "number"
					? tool.rawInput.DurationSeconds
					: undefined;
			if (durationSec !== undefined && Number.isFinite(durationSec) && durationSec > 0) {
				if (now - tool.startedAt < (durationSec + 15) * 1000) continue;
			}
			this.toolStates.delete(id);
			changed = true;
		}
		if (changed) this.sync();
	}

	/** Detaches UI and releases all state, timers and references. */
	dispose(): void {
		this.clearUi();
		this.resetData();
		this.ui = undefined;
	}

	/** Binds updates to one Agy session; a different session starts clean. */
	setSession(sessionId: string | undefined): void {
		if (sessionId === this.activeSessionId) return;
		this.resetData();
		this.clearUi();
		this.activeSessionId = sessionId;
	}

	/** True while observable subagent or background work is active. */
	isBusy(): boolean {
		return this.displayItems().length > 0;
	}

	/** Marks a running tool (e.g. a WaitMsBeforeAsync detached `run_command`) as a live background task. */
	markBackgroundTool(sessionId: string, toolCallId: string, command?: string, taskId?: string): void {
		if (!this.activeSessionId || sessionId !== this.activeSessionId || !toolCallId || this.finishedKeys.has(`tool:${toolCallId}`)) {
			return;
		}
		const now = Date.now();
		const existing = this.toolStates.get(toolCallId);
		if (existing) {
			existing.explicitKind ??= "task";
			existing.updatedAt = now;
			existing.name ??= "run_command";
			existing.taskId ??= taskIdFrom(existing.rawInput) ?? stableId(taskId);
			if (!existing.title && command) existing.title = command;
		} else {
			this.toolStates.set(toolCallId, {
				id: toolCallId,
				name: "run_command",
				taskId: stableId(taskId),
				...(command ? { title: command, rawInput: { CommandLine: command } } : {}),
				status: "unknown",
				startedAt: now,
				updatedAt: now,
				explicitKind: "task",
			});
		}
		const key = `tool:${toolCallId}`;
		if (!this.background.has(key)) {
			const startedAt = this.toolStates.get(toolCallId)?.startedAt ?? now;
			const entry = this.backgroundHistory.get(key) ?? { type: "tool_call", startedAt };
			this.background.set(key, entry);
			this.backgroundHistory.set(key, entry);
		}
		this.sync();
	}

	getTaskObservation(sessionId: string, ref: TaskReference): TaskObservation | undefined {
		if (sessionId !== this.activeSessionId) return undefined;
		const { running, recent } = this.getSnapshot();
		const matches = [...running, ...recent].filter(item => item.kind === "task" && (
			"taskId" in ref ? item.taskId === ref.taskId : item.id === `tool:${ref.toolCallId}`
		));
		return matches.length === 1 ? observation(matches[0]!) : undefined;
	}

	/** Current running work and recently finished tracked tasks (newest first). */
	getSnapshot(): ActivitySnapshot {
		return {
			running: this.displayItems().map((item) => ({
				id: item.id,
				...(item.taskId ? { taskId: item.taskId } : {}),
				kind: item.snapshotKind ?? item.kind,
				title: item.title,
				...(item.command ? { command: item.command } : {}),
				status: item.status,
				startedAt: item.snapshotStartedAt ?? item.startedAt,
				...(item.lastOutputLine ? { lastOutputLine: item.lastOutputLine } : {}),
			})),
			recent: [...this.recent],
		};
	}

	/** Applies one raw ACP `session/update` payload (or its `params` envelope). */
	handleUpdate(sessionId: string, input: unknown): void {
		if (!this.activeSessionId) return;
		const ownsSession = sessionId === this.activeSessionId || this.subagentStates.has(sessionId);
		if (!ownsSession) return;
		const update = parseUpdate(input);
		if (!update) return;

		const now = Date.now();
		if (update.variant === "tool_call" || update.variant === "tool_call_update") {
			if (sessionId !== this.activeSessionId) return;
			this.applyToolUpdate(update, now);
		} else if (update.variant === "subagent_update") {
			if (sessionId !== this.activeSessionId) return;
			this.applySubagentUpdate(update, now);
		} else if (update.variant === "state_update") {
			if (sessionId === this.activeSessionId) this.applyStateUpdate(update, now);
			else this.applySubagentState(sessionId, update.data.state, now);
		} else if (update.variant === "terminal_update") {
			if (sessionId === this.activeSessionId) this.applyTerminalUpdate(update, now);
		} else {
			return;
		}
		this.sync();
	}

	private resetData(): void {
		this.clearTimer();
		this.activeSessionId = undefined;
		this.toolStates.clear();
		this.subagentStates.clear();
		this.terminalStates.clear();
		this.finishedKeys.clear();
		this.background.clear();
		this.backgroundHistory.clear();
		this.recent.length = 0;
	}

	private markFinished(key: string): void {
		this.finishedKeys.add(key);
		if (this.finishedKeys.size > 1_000) this.finishedKeys.delete(this.finishedKeys.values().next().value!);
	}

	private recordFinished(item: ActivityItemSnapshot, background: boolean): void {
		if (this.maxRecent > 0) {
			this.recent.unshift(item);
			if (this.recent.length > this.maxRecent) this.recent.length = this.maxRecent;
		}
		try {
			const task = background ? observation(item) : undefined;
			this.onTaskFinished?.(item, task && this.activeSessionId ? { ...task, acpSessionId: this.activeSessionId } : undefined);
		} catch {
			// Listener failures must never break activity updates.
		}
	}

	private applyToolUpdate(update: ParsedActivityUpdate, now: number): void {
		const id = typeof update.data.toolCallId === "string" ? update.data.toolCallId : undefined;
		if (!id || this.finishedKeys.has(`tool:${id}`)) return;
		const previous = this.toolStates.get(id);
		const next: ToolState = previous ?? {
			id,
			status: "pending",
			startedAt: now,
			updatedAt: now,
		};
		const state: ToolState = { ...next, updatedAt: now };

		if (hasField(update, "status")) {
			const rawStatus = update.data.status;
			if (rawStatus === null) state.status = "pending";
			else if (typeof rawStatus === "string") state.status = rawStatus;
		}
		if (hasField(update, "name")) state.name = nullableText(update, "name");
		if (hasField(update, "title")) state.title = nullableText(update, "title");
		if (hasField(update, "kind")) state.kind = nullableText(update, "kind");
		if (hasField(update, "rawInput")) state.rawInput = update.data.rawInput === null ? undefined : update.data.rawInput;
		if (hasField(update, "rawInput")) {
			const command = rawInputString(state.rawInput, ["CommandLine", "command", "cmd"]);
			if (command) state.command = command;
		}
		if (hasField(update, "rawOutput") && isRecord(update.data.rawOutput)) {
			const outputCommand = textValue(update.data.rawOutput.command);
			if (outputCommand && !state.command) state.command = outputCommand;
		}
		if (hasField(update, "rawOutput") || hasField(update, "content")) {
			const line = outputFromUpdate(update);
			if (line) state.lastOutputLine = line;
		}

		if (state.name !== "manage_task") {
			state.taskId ??= taskIdFrom(update.data) ?? taskIdFrom(update.data.rawOutput) ??
				(state.name === "run_command" ? taskIdFrom(state.rawInput) : undefined);
		}
		const computedKind = explicitToolKind(state);
		if (isTerminalToolStatus(state.status)) {
			state.explicitKind = computedKind ?? previous?.explicitKind;
			const backgroundKey = `tool:${id}`;
			const backgroundEntry = this.background.get(backgroundKey) ?? this.backgroundHistory.get(backgroundKey);
			const tracked = state.explicitKind !== undefined || backgroundEntry !== undefined;
			this.toolStates.delete(id);
			this.markFinished(backgroundKey);
			this.background.delete(backgroundKey);
			this.backgroundHistory.delete(backgroundKey);
			if (tracked) {
				const kind = state.explicitKind ?? "task";
				const taskId = backgroundEntry?.taskId ?? state.taskId;
				// A code on an earlier launch/progress frame need not be the command's exit.
				const exitCode = exitCodeFromUpdate(update);
				const status = backgroundEntry ? taskStatus(state.status, exitCode) : normalizeStatus(state.status);
				this.recordFinished({
					id: backgroundKey,
					...(taskId ? { taskId } : {}),
					kind,
					title: toolDisplayTitle(state, kind),
					...(state.command ? { command: state.command } : {}),
					status,
					startedAt: previous && backgroundEntry
						? Math.min(previous.startedAt, backgroundEntry.startedAt)
						: previous?.startedAt ?? backgroundEntry?.startedAt ?? now,
					endedAt: now,
					...(exitCode !== undefined && status !== "cancelled" && status !== "canceled" ? { exitCode } : {}),
					...(state.lastOutputLine ? { lastOutputLine: state.lastOutputLine } : {}),
				}, backgroundEntry !== undefined);
			}
			return;
		}
		state.explicitKind = computedKind;
		this.toolStates.set(id, state);
	}

	private applySubagentUpdate(update: ParsedActivityUpdate, now: number): void {
		const childId = textValue(update.data.sessionId);
		if (!childId) return;
		const previous = this.subagentStates.get(childId);
		const next: SubagentState = previous ?? {
			id: childId,
			active: false,
			startedAt: now,
			updatedAt: now,
		};
		const state: SubagentState = { ...next, updatedAt: now };
		if (hasField(update, "title")) state.title = nullableText(update, "title");
		if (hasField(update, "description")) state.description = nullableText(update, "description");
		if (hasField(update, "state")) this.updateSubagentState(state, update.data.state, now);
		this.subagentStates.set(childId, state);
	}

	private applySubagentState(childId: string, value: unknown, now: number): void {
		const state = this.subagentStates.get(childId);
		if (!state) return;
		this.updateSubagentState(state, value, now);
		state.updatedAt = now;
	}

	private updateSubagentState(state: SubagentState, value: unknown, now: number): void {
		let nextState: string | undefined;
		if (value === null) nextState = undefined;
		else if (typeof value === "string") nextState = textValue(value);
		else if (isRecord(value)) nextState = textValue(value.state);
		state.state = nextState;
		const active = isActiveSubagentState(nextState);
		if (active && !state.active) state.startedAt = now;
		state.active = active;
	}

	private applyStateUpdate(update: ParsedActivityUpdate, now: number): void {
		if (!hasField(update, "background") || !Array.isArray(update.data.background)) return;
		const previous = this.background;
		const next = new Map<string, BackgroundSnapshotEntry>();
		for (const item of update.data.background) {
			if (!isRecord(item)) continue;
			const type = textValue(item.type) ?? "unknown";
			let key: string | undefined;
			if (type === "tool_call" && textValue(item.toolCallId)) key = `tool:${item.toolCallId}`;
			else if (type === "subagent" && textValue(item.sessionId)) key = `subagent:${textValue(item.sessionId)}`;
			else if (type === "terminal" && textValue(item.terminalId)) key = `terminal:${item.terminalId}`;
			else key = `unknown:${type}:${next.size}`;
			if (!key || next.has(key) || this.finishedKeys.has(key)) continue;
			const entry = previous.get(key) ?? this.backgroundHistory.get(key) ?? { type, startedAt: now };
			entry.taskId ??= taskIdFrom(item);
			next.set(key, entry);
			this.backgroundHistory.set(key, entry);
		}
		this.background.clear();
		for (const [key, entry] of next) this.background.set(key, entry);
	}

	private applyTerminalUpdate(update: ParsedActivityUpdate, now: number): void {
		const id = typeof update.data.terminalId === "string" ? update.data.terminalId : undefined;
		if (!id || this.finishedKeys.has(`terminal:${id}`)) return;
		const exited = hasField(update, "exitStatus") && isRecord(update.data.exitStatus);
		if (exited) {
			const previous = this.terminalStates.get(id);
			const key = `terminal:${id}`;
			const backgroundEntry = this.background.get(key) ?? this.backgroundHistory.get(key);
			const tracked = backgroundEntry !== undefined;
			const updateCommand = hasField(update, "command") ? nullableText(update, "command") : undefined;
			const command = updateCommand ?? previous?.command;
			const exitStatus = update.data.exitStatus as Record<string, unknown>;
			const exitCode = typeof exitStatus.exitCode === "number" && Number.isInteger(exitStatus.exitCode)
				? exitStatus.exitCode
				: undefined;
			this.terminalStates.delete(id);
			this.markFinished(key);
			this.background.delete(key);
			this.backgroundHistory.delete(key);
			if (tracked) {
				const taskId = backgroundEntry.taskId ?? previous?.taskId ?? taskIdFrom(update.data);
				this.recordFinished({
					id: key,
					...(taskId ? { taskId } : {}),
					kind: "task",
					title: compactTitle(command ?? id),
					...(command ? { command } : {}),
					status: taskStatus("completed", exitCode),
					startedAt: previous
						? Math.min(previous.startedAt, backgroundEntry.startedAt)
						: backgroundEntry.startedAt,
					endedAt: now,
					...(exitCode !== undefined ? { exitCode } : {}),
				}, true);
			}
			return;
		}
		const previous = this.terminalStates.get(id);
		const state: TerminalState = previous ?? { id, startedAt: now, updatedAt: now };
		state.updatedAt = now;
		state.taskId ??= taskIdFrom(update.data);
		if (hasField(update, "command")) state.command = nullableText(update, "command");
		this.terminalStates.set(id, state);
	}

	private displayItems(): DisplayItem[] {
		const items: DisplayItem[] = [];
		const knownBackground = new Set<string>();

		for (const tool of this.toolStates.values()) {
			const backgroundKey = `tool:${tool.id}`;
			const backgroundEntry = this.background.get(backgroundKey);
			if (backgroundEntry) knownBackground.add(backgroundKey);
			const kind = tool.explicitKind ?? (backgroundEntry ? "task" : undefined);
			if (!kind) continue;
			items.push({
				id: backgroundKey,
				taskId: backgroundEntry?.taskId ?? tool.taskId,
				kind,
				title: toolDisplayTitle(tool, kind),
				status: normalizeStatus(tool.status),
				startedAt: tool.startedAt,
				...(backgroundEntry && backgroundEntry.startedAt < tool.startedAt
					? { snapshotStartedAt: backgroundEntry.startedAt }
					: {}),
				...(tool.command ? { command: tool.command } : {}),
				...(tool.lastOutputLine ? { lastOutputLine: tool.lastOutputLine } : {}),
			});
		}

		for (const subagent of this.subagentStates.values()) {
			const backgroundKey = `subagent:${subagent.id}`;
			const backgroundEntry = this.background.get(backgroundKey);
			if (backgroundEntry) knownBackground.add(backgroundKey);
			if (!subagent.active && !backgroundEntry) continue;
			const startedAt = subagent.active ? subagent.startedAt : backgroundEntry?.startedAt ?? subagent.startedAt;
			items.push({
				id: backgroundKey,
				kind: "subagent",
				title: subagentDisplayTitle(subagent),
				status: normalizeStatus(subagent.state ?? "running"),
				startedAt,
				...(backgroundEntry && backgroundEntry.startedAt < startedAt
					? { snapshotStartedAt: backgroundEntry.startedAt }
					: {}),
			});
		}

		for (const terminal of this.terminalStates.values()) {
			const backgroundKey = `terminal:${terminal.id}`;
			const backgroundEntry = this.background.get(backgroundKey);
			if (!backgroundEntry) continue;
			knownBackground.add(backgroundKey);
			items.push({
				id: backgroundKey,
				taskId: backgroundEntry.taskId ?? terminal.taskId,
				kind: "task",
				title: compactTitle(terminal.command ?? terminal.id),
				status: "running",
				startedAt: backgroundEntry.startedAt,
				...(terminal.startedAt < backgroundEntry.startedAt
					? { snapshotStartedAt: terminal.startedAt }
					: {}),
				...(terminal.command ? { command: terminal.command } : {}),
			});
		}

		for (const [key, entry] of this.background) {
			if (knownBackground.has(key)) continue;
			items.push({
				id: key,
				taskId: entry.taskId,
				kind: "task",
				title: compactTitle(`background ${entry.type}`),
				status: "running",
				startedAt: entry.startedAt,
				...(entry.type === "subagent" ? { snapshotKind: "subagent" } : {}),
			});
		}

		return items.sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));
	}

	private sync(): void {
		const items = this.displayItems();
		if (items.length === 0) {
			this.clearTimer();
			this.clearUi();
			return;
		}
		this.ensureTimer();

		const now = Date.now();
		const shown = items.slice(0, this.maxItems);
		const rows = shown.map((item) => ({
			kind: item.kind,
			runtime: formatDuration(now - item.startedAt),
			title: item.status !== "running" ? `${item.title} (${item.status})` : item.title,
		}));
		const total = items.length;
		const signature = [
			String(total),
			...rows.map((r) => `${r.kind}\t${r.runtime}\t${r.title}`),
		];
		if (!this.ui) return;
		if (!sameLines(signature, this.lastWidgetLines)) {
			this.ui.setWidget(ACTIVITY_WIDGET_KEY, (_tui, theme) => ({
				render: (width: number): string[] => this.draw(rows, total, width, theme),
				invalidate(): void {},
			}));
			this.lastWidgetLines = signature;
		}
	}

	private draw(
		rows: ReadonlyArray<{ kind: ActivityKind; runtime: string; title: string }>,
		total: number,
		width: number,
		theme: Theme,
	): string[] {
		const safeWidth = Math.max(20, width);
		const lines = [theme.fg("muted", `Background tasks (${total})`)];
		for (const entry of rows) {
			const runtimeText = entry.runtime.padStart(4);
			const text = entry.kind === "subagent" ? `subagent: ${entry.title}` : entry.title;
			lines.push(`  ${theme.fg("dim", runtimeText)}  ${theme.fg("muted", text)}`);
		}
		if (total > rows.length) {
			lines.push(theme.fg("dim", `  +${total - rows.length} more`));
		}
		return lines.map((line) => truncateAnsiLine(line, safeWidth));
	}

	private ensureTimer(): void {
		if (!this.ui || this.timer) return;
		this.timer = setInterval(() => this.sync(), this.refreshMs);
		this.timer.unref();
	}

	private clearTimer(): void {
		if (!this.timer) return;
		clearInterval(this.timer);
		this.timer = undefined;
	}

	private clearUi(): void {
		if (this.ui) {
			if (this.lastWidgetLines !== undefined) this.ui.setWidget(ACTIVITY_WIDGET_KEY, undefined);
			if (this.lastStatusText !== undefined) this.ui.setStatus(ACTIVITY_STATUS_KEY, undefined);
		}
		this.lastWidgetLines = undefined;
		this.lastStatusText = undefined;
	}
}

function sameLines(a: readonly string[], b: readonly string[] | undefined): boolean {
	if (!b || a.length !== b.length) return false;
	return a.every((line, index) => line === b[index]);
}
