/**
 * Native Pi TUI polish for `agy-native`:
 * - FIFO dialog mutex so concurrent permission/elicitation prompts never collide
 * - Trojan-source / ANSI / bidi / zero-width sanitizer (`visibleText`)
 * - Rich interactive `session/request_permission` dialog (duplicate disambiguation,
 *   security warnings, autoReview badges, paginated long previews)
 * - Defensive `pi-permission-system` `ToolInputFormatter` for `agy_*` tools
 * - ACP `plan` (`update_steps`) checklist widget
 * - Pure-ACP out-of-turn `"Antigravity · on its own"` autonomous card buffer + entry renderers
 * - ACP `session/load` visual history replay converter
 */

import { stripVTControlCharacters } from "node:util";
import type { AssistantMessage, Message, UserMessage } from "@earendil-works/pi-ai";
import {
	truncateToVisualLines,
	type CustomEntry,
	type EntryRenderOptions,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionUIContext,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import {
	isRecord,
	type AcpPermissionOption,
	type AcpPermissionRequest,
	type AcpPlanEntry,
	type AcpSessionUpdate,
} from "./acp-wire.ts";
import {
	AGY_COMMAND_TOOL,
	AGY_EDIT_TOOL,
	AGY_MESSAGE_TOOL,
	AGY_OTHER_TOOL,
	AGY_SEARCH_TOOL,
	AGY_SUBAGENT_TOOL,
	AGY_TASK_TOOL,
	AGY_WRITE_TOOL,
} from "./approval.ts";
import { AGY_API, AGY_PROVIDER_ID } from "./models.ts";
import {
	COMPACTED_SESSION_ENTRY_TYPE,
	LOADED_SESSION_ENTRY_TYPE,
	RETIRED_SESSION_ENTRY_TYPE,
	SESSION_RESPONSE_PREFIX,
} from "./session-manager.ts";
import { zeroUsage } from "./stream-writer.ts";
import { describeTask, type TaskObservation } from "./task-observation.ts";

export const PLAN_WIDGET_KEY = "agy-plan";
export const AUTONOMOUS_ENTRY_TYPE = "agy-native-autonomous";
export const TASK_ENTRY_TYPE = "agy-native-task";

// Bidi overrides, directional isolates, and zero-width chars used in Trojan-source / spoofing attacks.
const DANGEROUS_UNICODE = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;
const CONTROL_CHARS = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

/** Escapes ANSI sequences, control chars, bidi overrides, and zero-width characters in untrusted text. */
export function visibleText(text: string): string {
	return stripVTControlCharacters(text)
		.replace(DANGEROUS_UNICODE, (ch) => `\\u{${ch.codePointAt(0)!.toString(16).toUpperCase()}}`)
		.replace(CONTROL_CHARS, "");
}

// --- FIFO Dialog Mutex ------------------------------------------------------

let dialogChain: Promise<unknown> = Promise.resolve();

/** Serializes interactive Pi TUI dialogs (`select`, `confirm`, `input`) in strict FIFO order. */
export function enqueueDialog<T>(fn: () => Promise<T>): Promise<T> {
	const next = dialogChain.then(fn, fn);
	dialogChain = next.then(
		() => undefined,
		() => undefined,
	);
	return next;
}

// --- Rich Interactive Permission Dialog -------------------------------------

const GENERIC_TITLES = new Set([
	"run command",
	"execute command",
	"edit file",
	"write file",
	"read file",
	"tool call",
	"permission request",
]);

function firstString(record: Record<string, unknown>, ...keys: string[]): string | undefined {
	for (const key of keys) {
		const value = record[key];
		if (typeof value === "string" && value.trim()) return value.trim();
	}
	return undefined;
}

export function enrichPermissionTitle(request: AcpPermissionRequest): string {
	const baseTitle = visibleText(request.title?.trim() || (request.kind ? `Agy permission: ${request.kind}` : "Agy permission request"));
	const badges: string[] = [];
	if (request.autoReview) badges.push("[auto-review]");
	const badgeSuffix = badges.length > 0 ? ` ${badges.join(" ")}` : "";

	const input = isRecord(request.rawInput) ? request.rawInput : undefined;
	const isGeneric = !request.title?.trim() || GENERIC_TITLES.has(request.title.trim().toLowerCase());
	if (!isGeneric) return `${baseTitle}${badgeSuffix}`;

	const detail =
		(input && firstString(input, "CommandLine", "command", "Path", "AbsolutePath", "TargetFile", "Query", "query", "Url", "url")) ??
		request.locations?.[0]?.path;
	if (!detail) return `${baseTitle}${badgeSuffix}`;
	const compact = visibleText(detail).replace(/\s+/g, " ");
	const capped = compact.length > 100 ? `${compact.slice(0, 99)}…` : compact;
	return `${baseTitle}: ${capped}${badgeSuffix}`;
}

export function formatPermissionOptionLabels(options: readonly AcpPermissionOption[]): string[] {
	const counts = new Map<string, number>();
	for (const option of options) {
		const base = visibleText(option.name);
		counts.set(base, (counts.get(base) ?? 0) + 1);
	}
	const seen = new Map<string, number>();
	return options.map((option) => {
		const base = visibleText(option.name);
		let label = base;
		if ((counts.get(base) ?? 0) > 1) {
			const idx = (seen.get(base) ?? 0) + 1;
			seen.set(base, idx);
			const disambiguator = option.optionId && option.optionId !== option.name ? option.optionId : `#${idx}`;
			label = `${base} [${visibleText(disambiguator)}]`;
		}
		if (option.securityWarning) {
			label += ` [⚠ ${visibleText(option.securityWarning)}]`;
		}
		return label;
	});
}

function buildPermissionPreview(request: AcpPermissionRequest): string | undefined {
	const lines: string[] = [];
	if (request.locations && request.locations.length > 0) {
		for (const loc of request.locations.slice(0, 4)) {
			lines.push(`location: ${visibleText(loc.path)}${loc.line !== undefined ? `:${loc.line}` : ""}`);
		}
	}
	if (isRecord(request.rawInput)) {
		const cmd = firstString(request.rawInput, "CommandLine", "command");
		const cwd = firstString(request.rawInput, "Cwd", "cwd");
		if (cmd) {
			lines.push(cwd ? `cwd: ${visibleText(cwd)}` : "");
			lines.push(`$ ${visibleText(cmd)}`);
		} else {
			const json = visibleText(JSON.stringify(request.rawInput, null, 2));
			if (json && json !== "{}") lines.push(json);
		}
	} else if (typeof request.rawInput === "string" && request.rawInput.trim()) {
		lines.push(visibleText(request.rawInput.trim()));
	}
	const joined = lines.filter(Boolean).join("\n");
	return joined || undefined;
}

const PREVIEW_PAGE_LINES = 18;

export async function promptAgyPermissionDialog(
	request: AcpPermissionRequest,
	ctx: Pick<ExtensionContext, "hasUI" | "ui"> | undefined,
	signal: AbortSignal | undefined,
	onDialogState?: (open: boolean) => void,
): Promise<boolean | string> {
	if (!ctx?.hasUI || signal?.aborted) return false;
	return await enqueueDialog(async () => {
		if (signal?.aborted) return false;
		const selectOpts = { signal, blockedKind: "permission" as const } as { signal?: AbortSignal };
		onDialogState?.(true);
		try {
			const title = enrichPermissionTitle(request);
			const preview = buildPermissionPreview(request);
			const previewLines = preview ? preview.split("\n") : [];

			if (request.options.length > 0) {
				const labels = formatPermissionOptionLabels(request.options);
				if (previewLines.length <= PREVIEW_PAGE_LINES) {
					const header = preview && !title.includes(preview) ? `${title}\n${preview}` : title;
					const chosen = await ctx.ui.select(header, labels, selectOpts);
					if (chosen === undefined) return false;
					const idx = labels.indexOf(chosen);
					return idx >= 0 ? request.options[idx]!.optionId : false;
				}
				// Paginate long command/diff previews so the tail cannot be hidden behind a truncated prompt.
				let page = 0;
				const totalPages = Math.ceil(previewLines.length / PREVIEW_PAGE_LINES);
				while (!signal?.aborted) {
					const slice = previewLines.slice(page * PREVIEW_PAGE_LINES, (page + 1) * PREVIEW_PAGE_LINES).join("\n");
					const header = `${title} (preview ${page + 1}/${totalPages})\n${slice}`;
					const navChoices: string[] = [];
					if (page + 1 < totalPages) navChoices.push(`Next preview page (${page + 2}/${totalPages})`);
					if (page > 0) navChoices.push(`Previous preview page (${page}/${totalPages})`);
					const choices = [...labels, ...navChoices];
					const chosen = await ctx.ui.select(header, choices, selectOpts);
					if (chosen === undefined) return false;
					if (chosen.startsWith("Next preview page")) {
						page += 1;
						continue;
					}
					if (chosen.startsWith("Previous preview page")) {
						page -= 1;
						continue;
					}
					const idx = labels.indexOf(chosen);
					return idx >= 0 ? request.options[idx]!.optionId : false;
				}
				return false;
			}
			const detail = preview ?? title;
			return await ctx.ui.confirm(title, detail, selectOpts);
		} finally {
			onDialogState?.(false);
		}
	});
}

// --- pi-permission-system ToolInputFormatter --------------------------------

/**
 * Defensive `ToolInputFormatter` for `pi-permission-system`: returns a short,
 * grammatical preview fragment for `agy_*` approval tools, never throwing.
 */
export function formatAgyToolInput(toolName: string, input: Record<string, unknown>): string | undefined {
	try {
		const sub = input.subagent === true ? " (subagent)" : "";
		switch (toolName) {
			case AGY_EDIT_TOOL: {
				const path = typeof input.path === "string" ? visibleText(input.path) : undefined;
				if (!path) return undefined;
				const oldLines = typeof input.oldText === "string" ? input.oldText.split("\n").length : undefined;
				const newLines = typeof input.newText === "string" ? input.newText.split("\n").length : undefined;
				const delta = oldLines !== undefined && newLines !== undefined ? ` (-${oldLines}/+${newLines} lines)` : "";
				return `to edit ${path}${delta}${sub}`;
			}
			case AGY_WRITE_TOOL: {
				const path = typeof input.path === "string" ? visibleText(input.path) : undefined;
				if (!path) return undefined;
				const mode = input.append === true ? "append to" : input.overwrite === true ? "overwrite" : "write";
				const chars = typeof input.content === "string" ? ` (${input.content.length} chars)` : "";
				return `to ${mode} ${path}${chars}${sub}`;
			}
			case AGY_SEARCH_TOOL: {
				const query = typeof input.query === "string" ? visibleText(input.query) : undefined;
				return query ? `for "${query}"${sub}` : undefined;
			}
			case AGY_SUBAGENT_TOOL: {
				const tool = typeof input.tool === "string" ? visibleText(input.tool) : "invoke_subagent";
				const args = isRecord(input.arguments) ? input.arguments : {};
				const role = typeof args.Role === "string" ? visibleText(args.Role) : undefined;
				return role ? `(${tool}: ${role})${sub}` : `(${tool})${sub}`;
			}
			case AGY_MESSAGE_TOOL:
				return `between Antigravity agents${sub}`;
			case AGY_TASK_TOOL: {
				const action = typeof input.action === "string" ? visibleText(input.action) : undefined;
				const taskId = typeof input.taskId === "string" ? visibleText(input.taskId) : undefined;
				if (!action) return undefined;
				return taskId ? `to ${action} task ${taskId}${sub}` : `to ${action} tasks${sub}`;
			}
			case AGY_OTHER_TOOL: {
				const tool = typeof input.tool === "string" ? visibleText(input.tool) : undefined;
				const path = typeof input.path === "string" ? visibleText(input.path) : undefined;
				if (!tool) return undefined;
				return path ? `(${tool} on ${path})${sub}` : `(${tool})${sub}`;
			}
			case AGY_COMMAND_TOOL: {
				const cmd = typeof input.command === "string" ? visibleText(input.command) : undefined;
				if (!cmd) return undefined;
				const bypass = input.bypassSandbox === true ? " [bypass sandbox]" : "";
				return `to run \`${cmd.length > 100 ? `${cmd.slice(0, 99)}…` : cmd}\`${bypass}${sub}`;
			}
			default:
				return undefined;
		}
	} catch {
		return undefined;
	}
}

// --- ACP `plan` (`update_steps`) Checklist Widget ---------------------------

export class PlanWidget {
	private ui: Pick<ExtensionUIContext, "setWidget"> | undefined;
	private activeSessionId: string | undefined;
	private lastLines: string[] | undefined;

	attach(ctx: Pick<ExtensionContext, "hasUI" | "ui">): void {
		this.clear();
		this.ui = ctx.hasUI ? ctx.ui : undefined;
	}

	setSession(sessionId: string | undefined): void {
		if (sessionId === this.activeSessionId) return;
		this.activeSessionId = sessionId;
		this.clearUi();
	}

	update(sessionId: string, entries: readonly AcpPlanEntry[]): void {
		if (this.activeSessionId && sessionId !== this.activeSessionId) return;
		this.activeSessionId = sessionId;
		if (!this.ui) return;
		if (entries.length === 0) {
			this.clearUi();
			return;
		}
		const doneCount = entries.filter((e) => e.status === "completed" || e.status === "done").length;
		const lines = [`Antigravity plan (${doneCount}/${entries.length})`];
		for (const entry of entries.slice(0, 12)) {
			const icon =
				entry.status === "completed" || entry.status === "done"
					? "✓"
					: entry.status === "in_progress"
						? "●"
						: entry.status === "failed"
							? "✖"
							: "○";
			const priority = entry.priority ? ` [${entry.priority}]` : "";
			lines.push(`  ${icon} ${visibleText(entry.content)}${priority}`);
		}
		if (entries.length > 12) lines.push(`  +${entries.length - 12} more`);
		if (!sameLines(lines, this.lastLines)) {
			this.ui.setWidget(PLAN_WIDGET_KEY, lines);
			this.lastLines = lines;
		}
	}

	clear(): void {
		this.activeSessionId = undefined;
		this.clearUi();
	}

	dispose(): void {
		this.clear();
		this.ui = undefined;
	}

	private clearUi(): void {
		if (this.ui && this.lastLines !== undefined) {
			this.ui.setWidget(PLAN_WIDGET_KEY, undefined);
		}
		this.lastLines = undefined;
	}
}

function sameLines(a: readonly string[], b: readonly string[] | undefined): boolean {
	if (!b || a.length !== b.length) return false;
	return a.every((line, i) => line === b[i]);
}

// --- Pure-ACP Out-of-Turn Autonomous Card Buffer ----------------------------

export interface AutonomousCardData {
	acpSessionId: string;
	text: string;
	tools: string[];
	timestamp: number;
}

export interface CompactedEntryData {
	acpSessionId: string;
	durationMs?: number;
	tokensBefore?: number;
	contextAfter?: { used: number; size: number };
	summary?: string;
	timestamp: number;
}

export function formatCompactTokens(tokens: number): string {
	const value = Math.max(0, tokens);
	if (value < 1_000) return String(Math.round(value));
	if (value < 100_000) return `${(value / 1_000).toFixed(1)}k`;
	if (value < 999_500) return `${Math.round(value / 1_000)}k`;
	return `${(value / 1_000_000).toFixed(1)}M`;
}

export function formatCompactDuration(durationMs: number): string {
	const ms = Math.max(0, durationMs);
	if (ms < 1_000) return `${Math.round(ms)}ms`;
	const seconds = ms / 1_000;
	if (seconds < 10) return `${seconds.toFixed(1)}s`;
	if (seconds < 60) return `${Math.round(seconds)}s`;
	const mins = Math.floor(seconds / 60);
	const rem = Math.round(seconds % 60);
	return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

/**
 * Buffers pure-ACP out-of-turn bursts (e.g. scheduled timers, background tasks)
 * and emits them as `"Antigravity · on its own"` entries once quiet. Holds
 * bursts if another Pi session is active so updates never bleed across sessions.
 */
export class AutonomousCardBuffer {
	private readonly debounceMs: number;
	private readonly onFlush: (piSessionId: string, card: AutonomousCardData) => void;
	private readonly isActiveSession: (piSessionId: string) => boolean;
	private activePiSessionId: string | undefined;
	private pendingByAcp = new Map<string, { piSessionId: string; text: string; tools: Set<string>; timer?: NodeJS.Timeout }>();
	private heldByPiSession = new Map<string, AutonomousCardData[]>();

	constructor(options: {
		debounceMs?: number;
		isActiveSession: (piSessionId: string) => boolean;
		onFlush: (piSessionId: string, card: AutonomousCardData) => void;
	}) {
		this.debounceMs = options.debounceMs ?? 1_500;
		this.isActiveSession = options.isActiveSession;
		this.onFlush = options.onFlush;
	}

	setActivePiSession(piSessionId: string | undefined): void {
		this.activePiSessionId = piSessionId;
		if (!piSessionId) return;
		const held = this.heldByPiSession.get(piSessionId);
		if (!held || held.length === 0) return;
		this.heldByPiSession.delete(piSessionId);
		for (const card of held) this.onFlush(piSessionId, card);
	}

	push(acpSessionId: string, update: AcpSessionUpdate | undefined): void {
		if (!update || !this.activePiSessionId) return;
		if (update.type !== "agent_message_chunk" && update.type !== "tool_call" && update.type !== "tool_call_update") {
			return;
		}
		let bucket = this.pendingByAcp.get(acpSessionId);
		if (!bucket) {
			bucket = { piSessionId: this.activePiSessionId, text: "", tools: new Set() };
			this.pendingByAcp.set(acpSessionId, bucket);
		}
		if (update.type === "agent_message_chunk") {
			bucket.text += update.text;
		} else {
			const label = update.title?.trim() || update.name?.trim();
			if (label) bucket.tools.add(visibleText(label));
		}
		if (bucket.timer) clearTimeout(bucket.timer);
		bucket.timer = setTimeout(() => this.flushAcp(acpSessionId), this.debounceMs);
		bucket.timer.unref();
	}

	flushAcp(acpSessionId: string): void {
		const bucket = this.pendingByAcp.get(acpSessionId);
		if (!bucket) return;
		if (bucket.timer) clearTimeout(bucket.timer);
		this.pendingByAcp.delete(acpSessionId);
		const text = bucket.text.trim();
		const tools = [...bucket.tools];
		if (!text && tools.length === 0) return;
		const card: AutonomousCardData = {
			acpSessionId,
			text,
			tools,
			timestamp: Date.now(),
		};
		if (this.isActiveSession(bucket.piSessionId)) {
			this.onFlush(bucket.piSessionId, card);
		} else {
			const queue = this.heldByPiSession.get(bucket.piSessionId) ?? [];
			queue.push(card);
			this.heldByPiSession.set(bucket.piSessionId, queue);
		}
	}

	dispose(): void {
		for (const bucket of this.pendingByAcp.values()) {
			if (bucket.timer) clearTimeout(bucket.timer);
		}
		this.pendingByAcp.clear();
		this.heldByPiSession.clear();
		this.activePiSessionId = undefined;
	}
}

// --- Custom Entry Renderers -------------------------------------------------

/** Truncates a string to `width` terminal columns using Pi's ANSI/grapheme/wide-char-aware truncator. */
export function truncateAnsiLine(line: string, width: number): string {
	if (width <= 0) return "";
	const fit = truncateToVisualLines(line, 1, width, 0, "start");
	if (fit.skippedCount === 0) return line;
	if (width === 1) return "…";
	const head = (truncateToVisualLines(line, 1, width - 1, 0, "start").visualLines[0] ?? "").trimEnd();
	return line.includes("\x1b") ? `${head}\x1b[0m…` : `${head}…`;
}

function textComponent(lines: string[]) {
	return {
		render(width: number): string[] {
			if (width <= 0) return [];
			return lines.map((line) => truncateAnsiLine(line, width));
		},
		invalidate() {},
	};
}

export function registerAgyEntryRenderers(pi: Pick<ExtensionAPI, "registerEntryRenderer">): void {
	if (typeof pi.registerEntryRenderer !== "function") return;

	pi.registerEntryRenderer<{ acpSessionId?: string }>(
		LOADED_SESSION_ENTRY_TYPE,
		(entry: CustomEntry<{ acpSessionId?: string }>, _options: EntryRenderOptions, theme: Theme) => {
			const sid = entry.data?.acpSessionId ?? "unknown";
			return textComponent([theme.fg("muted", `↳ Loaded Antigravity session ${visibleText(sid)}`)]);
		},
	);

	pi.registerEntryRenderer<{ acpSessionIds?: string[] }>(
		RETIRED_SESSION_ENTRY_TYPE,
		(entry: CustomEntry<{ acpSessionIds?: string[] }>, _options: EntryRenderOptions, theme: Theme) => {
			const count = entry.data?.acpSessionIds?.length ?? 0;
			return textComponent([
				theme.fg("muted", `↳ Detached ${count} prior Antigravity session${count === 1 ? "" : "s"} (fork/retire)`),
			]);
		},
	);

	pi.registerEntryRenderer<CompactedEntryData>(
		COMPACTED_SESSION_ENTRY_TYPE,
		(entry: CustomEntry<CompactedEntryData>, options: EntryRenderOptions, theme: Theme) => {
			const data = entry.data;
			if (!data) return undefined;
			// Guard against legacy entries where `agy acp` emitted the CHECKPOINT summarizer call's
			// total usage (>= tokensBefore) instead of the post-compaction context window.
			const hasValidAfter =
				data.contextAfter !== undefined &&
				(data.tokensBefore === undefined || data.contextAfter.used < data.tokensBefore);
			const meta: string[] = [];
			if (data.tokensBefore !== undefined && hasValidAfter) {
				meta.push(`context ${formatCompactTokens(data.tokensBefore)} → ${formatCompactTokens(data.contextAfter!.used)}`);
			} else if (data.tokensBefore !== undefined) {
				meta.push(`from ${formatCompactTokens(data.tokensBefore)}`);
			} else if (hasValidAfter) {
				meta.push(
					`context ${formatCompactTokens(data.contextAfter!.used)} / ${formatCompactTokens(data.contextAfter!.size)}`,
				);
			}
			if (data.durationMs !== undefined) {
				meta.push(`took ${formatCompactDuration(data.durationMs)}`);
			}
			const suffix = meta.length > 0 ? ` (${meta.join(" · ")})` : "";
			const hint = !options.expanded ? theme.fg("dim", " · ctrl+o for details") : "";
			const lines: string[] = [
				`${theme.fg("accent", "↳ Compacted Antigravity checkpoint")}${suffix ? theme.fg("muted", suffix) : ""}${hint}`,
			];
			const summaryLines = data.summary?.trim() ? visibleText(data.summary.trim()).split("\n") : [];
			if (options.expanded) {
				lines.push(theme.fg("muted", `  session: ${visibleText(data.acpSessionId)}`));
				if (hasValidAfter && data.contextAfter!.size > 0) {
					const pct = Math.round((data.contextAfter!.used / data.contextAfter!.size) * 100);
					lines.push(
						theme.fg(
							"muted",
							`  context: ${formatCompactTokens(data.contextAfter!.used)} / ${formatCompactTokens(data.contextAfter!.size)} (${pct}%)`,
						),
					);
				} else if (data.tokensBefore !== undefined) {
					lines.push(
						theme.fg(
							"muted",
							`  before: ${formatCompactTokens(data.tokensBefore)} (new context size reports on next turn)`,
						),
					);
				} else {
					lines.push(theme.fg("muted", "  context: updates on next turn"));
				}
				for (const line of summaryLines) {
					lines.push(`  ${line}`);
				}
			} else if (summaryLines.length > 0) {
				const limit = 4;
				for (const line of summaryLines.slice(0, limit)) {
					lines.push(`  ${line}`);
				}
				if (summaryLines.length > limit) {
					lines.push(theme.fg("muted", `  … (+${summaryLines.length - limit} more lines)`));
				}
			}
			return textComponent(lines);
		},
	);

	pi.registerEntryRenderer<TaskObservation>(TASK_ENTRY_TYPE, (entry, _options, theme) => {
		const task = entry.data;
		if (!task) return undefined;
		const duration = task.endedAt !== undefined && task.startedAt !== undefined
			? ` · ${formatCompactDuration(task.endedAt - task.startedAt)}` : "";
		const color = task.status === "failed" ? "error" : task.status === "completed" ? "success" : "warning";
		return textComponent([theme.fg(color, `↳ Background ${visibleText(describeTask(task))}${duration}`)]);
	});

	pi.registerEntryRenderer<AutonomousCardData>(
		AUTONOMOUS_ENTRY_TYPE,
		(entry: CustomEntry<AutonomousCardData>, options: EntryRenderOptions, theme: Theme) => {
			const data = entry.data;
			if (!data) return undefined;
			const lines: string[] = [theme.fg("accent", theme.bold("Antigravity · on its own"))];
			if (data.tools?.length) {
				lines.push(theme.fg("muted", `  tools: ${data.tools.slice(0, 6).join(", ")}`));
			}
			if (data.text) {
				const bodyLines = visibleText(data.text).split("\n");
				const limit = options.expanded ? bodyLines.length : 8;
				for (const line of bodyLines.slice(0, limit)) {
					lines.push(`  ${line}`);
				}
				if (bodyLines.length > limit) {
					lines.push(theme.fg("muted", `  … (+${bodyLines.length - limit} more lines)`));
				}
			}
			return textComponent(lines);
		},
	);
}

// --- ACP `session/load` Visual History Replay Converter ---------------------

/**
 * Converts official ACP `session/load` replay updates (`user_message_chunk`,
 * `agent_thought_chunk`, `agent_message_chunk`, `tool_call`) into Pi transcript
 * messages for display when loading an existing Agy session.
 */
export function replayUpdatesToPiMessages(
	acpSessionId: string,
	updates: readonly AcpSessionUpdate[],
	modelId = "gemini-4-neon",
): Message[] {
	const messages: Message[] = [];
	let currentUser: { text: string; ts: number } | undefined;
	let currentAssistant: {
		thinking: string;
		text: string;
		messageId?: string;
		ts: number;
	} | undefined;
	let ts = Date.now() - Math.max(1, updates.length) * 10;

	const flushUser = () => {
		if (!currentUser) return;
		const text = currentUser.text.trim();
		if (text) {
			const msg: UserMessage = { role: "user", content: text, timestamp: currentUser.ts };
			messages.push(msg);
		}
		currentUser = undefined;
	};

	const flushAssistant = () => {
		if (!currentAssistant) return;
		const content: AssistantMessage["content"] = [];
		if (currentAssistant.thinking.trim()) {
			content.push({ type: "thinking", thinking: currentAssistant.thinking });
		}
		if (currentAssistant.text.trim()) {
			content.push({ type: "text", text: currentAssistant.text });
		}
		if (content.length > 0) {
			const msg: AssistantMessage = {
				role: "assistant",
				content,
				api: AGY_API,
				provider: AGY_PROVIDER_ID,
				model: modelId,
				usage: zeroUsage(),
				stopReason: "stop",
				timestamp: currentAssistant.ts,
				responseId: currentAssistant.messageId
					? `${SESSION_RESPONSE_PREFIX}${acpSessionId}@${currentAssistant.messageId}`
					: `${SESSION_RESPONSE_PREFIX}${acpSessionId}`,
			};
			messages.push(msg);
		}
		currentAssistant = undefined;
	};

	for (const update of updates) {
		ts += 1;
		if (update.type === "user_message_chunk") {
			flushAssistant();
			const chunkTs = update.timestamp ?? ts;
			currentUser ??= { text: "", ts: chunkTs };
			if (update.timestamp !== undefined) currentUser.ts = Math.max(currentUser.ts, update.timestamp);
			currentUser.text += update.text;
		} else if (update.type === "agent_thought_chunk") {
			flushUser();
			const chunkTs = update.timestamp ?? ts;
			currentAssistant ??= { thinking: "", text: "", ts: chunkTs };
			if (update.timestamp !== undefined) currentAssistant.ts = Math.max(currentAssistant.ts, update.timestamp);
			currentAssistant.thinking += update.text;
			if (update.messageId) currentAssistant.messageId = update.messageId;
		} else if (update.type === "agent_message_chunk") {
			flushUser();
			const chunkTs = update.timestamp ?? ts;
			currentAssistant ??= { thinking: "", text: "", ts: chunkTs };
			if (update.timestamp !== undefined) currentAssistant.ts = Math.max(currentAssistant.ts, update.timestamp);
			currentAssistant.text += update.text;
			if (update.messageId) currentAssistant.messageId = update.messageId;
		}
	}
	flushUser();
	flushAssistant();
	return messages;
}
