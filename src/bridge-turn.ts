import type { Api, AssistantMessage, calculateCost, Message, Model, StreamOptions, Tool, TranscriptContext } from "@earendil-works/pi-ai";
import type { AcpMcpServerHttp, AcpTransport } from "./acp-client.ts";
import {
	isRecord,
	type AcpElicitationRequest,
	type AcpElicitationResponse,
	type AcpPermissionRequest,
	type AcpPlanEntry,
	type AcpPromptBlock,
	type AcpPromptResult,
	type AcpSessionUpdate,
} from "./acp-wire.ts";
import {
	approvalToolCall,
	renderBackgroundDetachedResult,
	renderToolUpdate,
	toolResultText,
	type ApprovedToolResult,
	type ToolUpdate,
} from "./approval.ts";
import { selectMcpTools } from "./config.ts";
import { blankAcpTurnError, formatAgyError, isSessionRetiringError, terminalAcpError, WarningLineFilter } from "./errors.ts";
import {
	GateServer,
	touchesProtectedGatePath,
	type GateRequest,
	type HookDecision,
	type HookToolCall,
	type PostToolUseEvent,
} from "./hook-gate.ts";
import { AgyLogMonitor } from "./log-monitor.ts";
import {
	MCP_SERVER_NAME,
	MCP_TOKEN_HEADER,
	McpBridgeServer,
	type ParkMcpCancelReason,
	type ParkedMcpCall,
} from "./mcp-server.ts";
import { normalizeTurnUsage } from "./models.ts";
import { extractPostAssistantTail, guardPromptBlockSize, userMessagesToPromptBlocks } from "./prompt.ts";
import { SESSION_RESPONSE_PREFIX, type SessionManager } from "./session-manager.ts";
import { errorMessage, finishFromStopReason, type MessageWriter } from "./stream-writer.ts";
import { taskIdFrom, type TaskObservation, type TaskReference } from "./task-observation.ts";
import { projectPiTools } from "./tools.ts";

// Give parallel `agy 1.6.2` PreToolUse hook spawns (~30-45ms Node startup jitter)
// time to arrive together so sibling tool calls batch into one Pi approval turn.
const DEFAULT_PARK_BATCH_MS = 50;
const DEFAULT_AUTONOMOUS_WAKE_ATTACH_TIMEOUT_MS = 5_000;
const DEFAULT_AUTONOMOUS_WAKE_QUIET_MS = 1_500;
const NO_PI_TURN_APPROVAL_REASON = "No Pi turn is running, so Pi cannot approve this tool call.";
/** Below the hook's one-hour timeout, so Agy gets Pi's reason instead of a hook timeout. */
const DEFAULT_HOOK_DEADLINE_MS = 55 * 60_000;
const DEFAULT_WATCHDOG_IDLE_MS = 900_000;
const WATCHDOG_SLICE_MS = 60_000;
const HOST_SLEEP_TOLERANCE_MS = 15_000;
const DEFAULT_SILENCE_STATUS_MS = 15_000;
const DEFAULT_RETRY_STORM_LIMIT_MS = 60_000;
const MAX_WATCHDOG_STRETCH_MS = 30 * 60_000;
const TERMINAL_TOOL_STATUSES = new Set(["completed", "failed", "cancelled", "canceled"]);
const DETACHED_TOOL = Symbol("detached-tool");
type ToolWaiter = (update: ToolUpdate | undefined | typeof DETACHED_TOOL) => void;

export interface TurnBridgeOptions {
	estimateTokens?: (message: Exclude<Message, { role: "system" }>) => number;
	calculateCost?: typeof calculateCost;
	forwardSlashCommands?: boolean;
	canRequestPiApproval?: () => boolean;
	parkBatchMs?: number;
	hookDeadlineMs?: number;
	watchdogIdleMs?: number;
	/** Milliseconds of ACP silence before updating `onWorkingStatus`; 0 disables (default 15000). */
	silenceStatusMs?: number;
	/** Milliseconds of output quiet before yielding an active turn to queued steer input (default 300). */
	steerYieldQuietMs?: number;
	/** Milliseconds of sustained silent 429/5xx retries in Agy's log before failing fast; 0 disables. */
	retryStormLimitMs?: number;
	/** Wait for `PostToolUse` hook output for native Agy subagents (requires `installPostToolUse: true`). */
	captureSubagentToolOutput?: boolean;
	/** File paths protected by `pi-gate` self-protection (`hooks.json`, `pi-gate-hook.mjs`). */
	protectedGatePaths?: readonly string[];
	/** Directory for spilling >10,162-byte MCP tool outputs. */
	mcpSpillDir?: string;
	isBusy?: () => boolean;
	log?: (message: string) => void;
	/** Optional opt-in raw ACP trace writer (`PI_AGY_TRACE=1`). */
	onTraceUpdate?: (sessionId: string, raw: unknown) => void;
	/** Optional glob patterns of Pi tools to project to Agy over MCP (empty by default). */
	mcpToolPatterns?: readonly string[];
	/** Returns active Pi tools eligible for selective MCP projection. */
	getAvailableTools?: () => readonly Tool[];
	mcpPreDetachMs?: number;
	mcpProgressIntervalMs?: number;
	mcpServer?: McpBridgeServer;
	/** Handles Agy's `session/request_permission` prompts when `permissions === "agy"` (or `interaction_*`). */
	onPermissionRequest?: (
		request: AcpPermissionRequest,
		signal: AbortSignal | undefined,
	) => boolean | string | Promise<boolean | string>;
	onElicitationRequest?: (
		request: AcpElicitationRequest,
		signal: AbortSignal,
	) => AcpElicitationResponse | Promise<AcpElicitationResponse>;
	/** Observes raw ACP `session/update` params for read-only activity display. */
	onActivityUpdate?: (sessionId: string, raw: unknown) => void;
	/** Notifies activity tracking when a running `run_command` detaches to the background. */
	onToolDetached?: (sessionId: string, toolCallId: string, command?: string, taskId?: string) => void;
	/** Reads only the activity already observed for this session. */
	getTaskObservation?: (sessionId: string, ref: TaskReference) => TaskObservation | undefined;
	/** Binds activity display to the Agy session of the active Pi branch. */
	onActivitySession?: (sessionId: string) => void;
	/** Clears activity display when a turn fails, is abandoned, or is no longer observable. */
	onActivityClear?: (sessionId?: string) => void;
	/** Called when a turn settles so stale non-background open tasks can be cleared. */
	onTurnEnd?: () => void;
	/** Receives the bound session's title from ACP `session_info_update`. */
	onSessionTitle?: (title: string) => void;
	/** Receives Agy's server-side context window occupancy from ACP `usage_update`. */
	onContextUsage?: (usage: { used: number; size: number; sessionId: string }) => void;
	/** Receives ACP `plan` (`update_steps`) checklist updates. */
	onPlanUpdate?: (sessionId: string, entries: readonly AcpPlanEntry[]) => void;
	/** Receives active tool and wait labels for Pi's working spinner; undefined restores Pi's default. */
	onWorkingStatus?: (label: string | undefined) => void;
	/** Receives ACP updates that arrive outside any active Pi turn (autonomous / scheduled work). */
	onAutonomousUpdate?: (sessionId: string, update: AcpSessionUpdate | undefined, raw: unknown) => void;
	/** Requests a Pi wake turn for autonomous Agy activity (e.g. a tool approval or background update). */
	onAutonomousWakeNeeded?: (sessionId: string) => void;
	/** How long to wait for Pi to attach a wake turn before denying parked hooks and falling back to `onAutonomousUpdate` (default 5000). */
	autonomousWakeAttachTimeoutMs?: number;
	/** Quiet period on an attached autonomous wake turn before settling it as done (default 1500). */
	autonomousWakeQuietMs?: number;
	/** Resolves once bound-session internal commands have released their update listener. */
	waitForBoundInternalOperation?: () => Promise<void>;
	/** Called when an unrecoverable session error (context overflow / 404) retires a bound session. */
	onSessionRetired?: (sessionId: string, reason: string) => void;
}

interface Turn {
	writer: MessageWriter;
	message: AssistantMessage;
	context: TranscriptContext;
	model: Model<Api>;
	streamOptions?: StreamOptions;
}

/** An Agy tool call waiting in the `pi-gate` hook for Pi's decision. */
interface ParkedHook {
	id: string;
	call: HookToolCall;
	subagent: boolean;
	answered: boolean;
	answer(decision: HookDecision): void;
}

/** Autonomous Agy activity waiting for Pi to attach a wake turn. */
interface PendingAutonomousWake {
	sessionId: string;
	transport: AcpTransport;
	bufferedUpdates: Array<{ update: AcpSessionUpdate | undefined; raw: unknown }>;
	pendingParks: ParkedHook[];
	attachTimer: NodeJS.Timeout | null;
	wakeNotified: boolean;
}

type PhaseEnd =
	| { kind: "parked"; hooks: ParkedHook[]; mcpCalls: ParkedMcpCall[] }
	| { kind: "steer_yield" }
	| { kind: "done"; result: AcpPromptResult }
	| { kind: "error"; error: Error }
	| { kind: "aborted" };

interface ActiveBridge {
	transport: AcpTransport;
	sessionId: string;
	model: Model<Api>;
	appliedModelId?: string;
	appliedThoughtLevel?: string;
	promptController: AbortController;
	/** Bumped by a steering prompt; Agy resolves the earlier prompt at once. */
	promptGeneration: number;
	formController?: AbortController;
	writer: MessageWriter | null;
	streamOptions?: StreamOptions;
	onRawUpdate?: (params: unknown) => void;
	detachSignal: (() => void) | null;
	bufferedUpdates: Array<{ update: AcpSessionUpdate; generation: number }>;
	pendingParks: ParkedHook[];
	awaitingResults: Map<string, ParkedHook>;
	pendingMcpParks: ParkedMcpCall[];
	awaitingMcpResults: Map<string, ParkedMcpCall>;
	detachedMcpCalls: Map<string, ParkedMcpCall>;
	parkBatchTimer: NodeJS.Timeout | null;
	watchdogTimer: NodeJS.Timeout | null;
	watchdogElapsedMs: number;
	watchdogStretchMs: number;
	silenceStatusTimer: NodeJS.Timeout | null;
	silenceElapsedMs: number;
	showingSilenceStatus: boolean;
	retryStatus: { attempts: number; detail: string } | null;
	logMonitor: AgyLogMonitor | null;
	workingLabel?: string;
	activeDialogs: Set<{ waitingFor: string }>;
	phaseResolve: ((end: PhaseEnd) => void) | null;
	terminalOutcome: { kind: "done"; result: AcpPromptResult } | { kind: "error"; error: Error } | null;
	latestUsageUpdate: Extract<AcpSessionUpdate, { type: "usage_update" }> | null;
	lastOutputAtMs: number;
	yieldedForSteer: boolean;
	pendingSteerYield: boolean;
	hasPendingSteerMessages?: () => boolean;
	steerYieldTimer: NodeJS.Timeout | null;
	bufferChunksUntilSend: boolean;
	deferredPromptBlocks?: AcpPromptBlock[];
	messageId?: string;
	stepCount: number;
	aborted: boolean;
	activityObserved: boolean;
	tools: Map<string, ToolUpdate>;
	toolWaiters: Map<string, ToolWaiter[]>;
	toolProgressListeners: Map<string, Set<(result: ApprovedToolResult) => void>>;
	backgroundToolIds: Set<string>;
	detachedToolIds: Set<string>;
	backgroundNonToolKeys: Set<string>;
	activeSubagentIds: Set<string>;
	warningFilter: WarningLineFilter;
	autonomousWake?: boolean;
	autonomousQuietTimer?: NodeJS.Timeout | null;
	autonomousQuietCompletion?: boolean;
}

/** Pi's own transcript size, so Pi's context meter and compaction ignore Agy's separate history. */
function piTranscriptTokens(context: TranscriptContext, message: AssistantMessage, estimateTokens: TurnBridgeOptions["estimateTokens"]): number {
	if (!estimateTokens) return message.usage.totalTokens;
	let total = estimateTokens(message);
	for (const entry of context.messages) if (entry.role !== "system") total += estimateTokens(entry);
	return total;
}

/** ACP tool_call_update frames omit unchanged fields; the wire parser represents those as undefined. */
export function mergeToolUpdate(previous: ToolUpdate | undefined, update: ToolUpdate): ToolUpdate {
	if (!previous) return update;
	return { ...previous, ...Object.fromEntries(Object.entries(update).filter(([, value]) => value !== undefined)) };
}

function isTerminalTool(tool: ToolUpdate): boolean {
	return TERMINAL_TOOL_STATUSES.has(tool.status?.trim().toLowerCase() ?? "");
}

function activeWork(bridge: ActiveBridge): string | undefined {
	// Native dialogs are presented FIFO; neither the question nor its options belong in the spinner.
	const dialog = bridge.activeDialogs.values().next().value;
	if (dialog) return `waiting for ${dialog.waitingFor}…`;
	if ([...bridge.pendingParks, ...bridge.awaitingResults.values()].some((park) => !park.answered)) {
		return "waiting for Pi permission…";
	}
	const projected = bridge.awaitingMcpResults.values().next().value
		?? bridge.detachedMcpCalls.values().next().value
		?? bridge.pendingMcpParks[0];
	if (projected) return `waiting for Pi extension tool: ${projected.piName}…`;
	let title: string | undefined;
	for (const [id, tool] of bridge.tools) {
		if (bridge.detachedToolIds.has(id) || bridge.backgroundToolIds.has(id)) continue;
		if (!isTerminalTool(tool)) title = tool.title?.trim() || tool.name?.trim() || title;
	}
	return title;
}

export type TurnBridge = ReturnType<typeof createTurnBridge>;

export function createTurnBridge(options: TurnBridgeOptions, sessions: SessionManager) {
	const log = options.log ?? (() => {});
	const requestedBatchMs = options.parkBatchMs ?? DEFAULT_PARK_BATCH_MS;
	const parkBatchMs =
		options.mcpPreDetachMs !== undefined && options.mcpPreDetachMs > 0
			? Math.min(requestedBatchMs, Math.max(0, Math.floor(options.mcpPreDetachMs / 3)))
			: requestedBatchMs;
	const hookDeadlineMs = options.hookDeadlineMs ?? DEFAULT_HOOK_DEADLINE_MS;
	const watchdogIdleMs = options.watchdogIdleMs ?? DEFAULT_WATCHDOG_IDLE_MS;
	const silenceStatusMs = options.silenceStatusMs ?? DEFAULT_SILENCE_STATUS_MS;
	const retryStormLimitMs = options.retryStormLimitMs ?? DEFAULT_RETRY_STORM_LIMIT_MS;
	const steerYieldQuietMs = options.steerYieldQuietMs ?? 300;
	const autonomousWakeAttachTimeoutMs =
		options.autonomousWakeAttachTimeoutMs ?? DEFAULT_AUTONOMOUS_WAKE_ATTACH_TIMEOUT_MS;
	const autonomousWakeQuietMs = options.autonomousWakeQuietMs ?? DEFAULT_AUTONOMOUS_WAKE_QUIET_MS;
	const protectedGatePaths = options.protectedGatePaths ?? [];
	const mcpPatterns = options.mcpToolPatterns ?? [];
	let activeBridge: ActiveBridge | null = null;
	let pendingAutonomousWake: PendingAutonomousWake | null = null;
	let observedBackgroundMembership: { sessionId: string; toolIds: Set<string>; nonToolKeys: Set<string> } | undefined;
	let persistentBackgroundOwner: { sessionId: string; transport: AcpTransport } | undefined;
	const persistentBackgroundToolIds = new Set<string>();
	let mcpServer: McpBridgeServer | null = options.mcpServer ?? null;
	let hookSeq = 0;
	/** Agy tool calls Pi approved; Agy's own permission prompt for them is answered with allow. */
	const approvedToolCalls = new Set<string>();

	const emitSyntheticResponse = (
		streamOptions: StreamOptions | undefined,
		model: Model<Api>,
		status: number,
		errorDetail?: string,
	): void => {
		if (!streamOptions?.onResponse) return;
		const headers: Record<string, string> = {};
		if (status === 429 && errorDetail) {
			const resetClause = /resets in\s+((?:\d+\s*[smhd]\s*)+)/i.exec(errorDetail);
			if (resetClause) {
				let totalSeconds = 0;
				for (const part of resetClause[1]!.matchAll(/(\d+)\s*([smhd])/gi)) {
					const amount = Number(part[1]);
					const unit = part[2]!.toLowerCase();
					const mult = unit === "s" ? 1 : unit === "m" ? 60 : unit === "h" ? 3600 : 86400;
					if (Number.isFinite(amount) && amount > 0) totalSeconds += amount * mult;
				}
				if (totalSeconds > 0) headers["retry-after"] = String(totalSeconds);
			}
		}
		void Promise.resolve(streamOptions.onResponse({ status, headers }, model)).catch((err) =>
			log(`onResponse failed: ${errorMessage(err)}`),
		);
	};

	const publishWorkingStatus = (label?: string): void => {
		try {
			options.onWorkingStatus?.(label ? `Antigravity: ${label}` : undefined);
		} catch (error) {
			log(`working status failed: ${errorMessage(error)}`);
		}
	};

	const updateWorkingStatus = (bridge: ActiveBridge, modelWait?: string): void => {
		if (!options.onWorkingStatus || activeBridge !== bridge || bridge.aborted) return;
		bridge.showingSilenceStatus = modelWait !== undefined;
		const label = modelWait ?? activeWork(bridge);
		if (label === bridge.workingLabel) return;
		bridge.workingLabel = label;
		publishWorkingStatus(label);
	};

	const denyNoPiTurn = (): HookDecision => ({ decision: "deny", reason: NO_PI_TURN_APPROVAL_REASON });

	const clearPendingAutonomousWakeTimer = (wake: PendingAutonomousWake): void => {
		if (wake.attachTimer) {
			clearTimeout(wake.attachTimer);
			wake.attachTimer = null;
		}
	};

	const clearPendingAutonomousWake = (reason?: string): void => {
		const wake = pendingAutonomousWake;
		if (!wake) return;
		pendingAutonomousWake = null;
		clearPendingAutonomousWakeTimer(wake);
		const parks = wake.pendingParks;
		wake.pendingParks = [];
		wake.bufferedUpdates = [];
		for (const park of parks) {
			if (!park.answered) park.answer({ decision: "deny", reason: reason ?? NO_PI_TURN_APPROVAL_REASON });
		}
	};

	const ensurePendingAutonomousWake = (sessionId: string, transport: AcpTransport): PendingAutonomousWake => {
		if (pendingAutonomousWake && pendingAutonomousWake.sessionId === sessionId) return pendingAutonomousWake;
		if (pendingAutonomousWake) clearPendingAutonomousWake();
		const wake: PendingAutonomousWake = {
			sessionId,
			transport,
			bufferedUpdates: [],
			pendingParks: [],
			attachTimer: null,
			wakeNotified: false,
		};
		pendingAutonomousWake = wake;
		return wake;
	};

	const notifyPendingAutonomousWake = (wake: PendingAutonomousWake): void => {
		if (wake.wakeNotified || !options.onAutonomousWakeNeeded) return;
		wake.wakeNotified = true;
		try {
			options.onAutonomousWakeNeeded(wake.sessionId);
		} catch (error) {
			log(`autonomous wake callback failed: ${errorMessage(error)}`);
		}
	};

	const armPendingAutonomousWakeTimer = (wake: PendingAutonomousWake): void => {
		if (wake.attachTimer) return;
		wake.attachTimer = setTimeout(() => {
			wake.attachTimer = null;
			if (pendingAutonomousWake !== wake) return;
			const buffered = wake.bufferedUpdates;
			clearPendingAutonomousWake(NO_PI_TURN_APPROVAL_REASON);
			for (const entry of buffered) {
				options.onAutonomousUpdate?.(wake.sessionId, entry.update, entry.raw);
			}
		}, autonomousWakeAttachTimeoutMs);
		wake.attachTimer.unref();
	};

	const isAutonomousBurstUpdate = (update: AcpSessionUpdate | undefined): boolean =>
		update?.type === "agent_message_chunk" ||
		update?.type === "agent_thought_chunk" ||
		update?.type === "tool_call" ||
		update?.type === "tool_call_update";

	type ActivityObservation = { transport: AcpTransport; dispose?: () => void };
	let activityObserver: ActivityObservation | undefined;
	const clearActivityObserver = (sessionId?: string): void => {
		const previous = activityObserver;
		activityObserver = undefined;
		previous?.dispose?.();
		options.onActivityClear?.(sessionId);
	};
	const forwardSessionTitle = (sessionId: string, update: AcpSessionUpdate | undefined): void => {
		if (!options.onSessionTitle || update?.type !== "session_info_update") return;
		if (sessions.isTemporary(sessionId) || !sessions.isBound(sessionId)) return;
		const title = update.title?.trim();
		if (title) options.onSessionTitle(title);
	};

	const rememberBackgroundMembership = (sessionId: string, raw: unknown): void => {
		if (!isRecord(raw)) return;
		const update = isRecord(raw.update) ? raw.update : raw;
		const rawSessionId = typeof raw.sessionId === "string" ? raw.sessionId : sessionId;
		if (rawSessionId !== sessionId) return;
		if (update.sessionUpdate !== "state_update" || !Array.isArray(update.background)) return;
		const toolIds = new Set<string>();
		const nonToolKeys = new Set<string>();
		for (const item of update.background) {
			if (!isRecord(item)) continue;
			if (item.type === "tool_call") {
				if (typeof item.toolCallId === "string") toolIds.add(item.toolCallId);
				continue;
			}
			const type = typeof item.type === "string" ? item.type : "unknown";
			const itemId = typeof item.sessionId === "string"
				? item.sessionId
				: typeof item.terminalId === "string"
					? item.terminalId
					: "";
			nonToolKeys.add(`${type}:${itemId}`);
		}
		observedBackgroundMembership = { sessionId, toolIds, nonToolKeys };
	};

	const rememberPersistentBackgroundTool = (
		sessionId: string,
		transport: AcpTransport,
		toolCallId: string,
	): void => {
		if (
			persistentBackgroundOwner &&
			(persistentBackgroundOwner.sessionId !== sessionId || persistentBackgroundOwner.transport !== transport)
		) {
			persistentBackgroundToolIds.clear();
		}
		persistentBackgroundOwner = { sessionId, transport };
		persistentBackgroundToolIds.add(toolCallId);
	};

	const persistentBackgroundToolIdsFor = (sessionId: string, transport: AcpTransport): Set<string> => {
		if (
			persistentBackgroundOwner?.sessionId === sessionId &&
			persistentBackgroundOwner.transport === transport
		) return persistentBackgroundToolIds;
		return new Set<string>();
	};

	const detachTool = (bridge: ActiveBridge, toolCallId: string): void => {
		if (bridge.detachedToolIds.has(toolCallId)) return;
		rememberPersistentBackgroundTool(bridge.sessionId, bridge.transport, toolCallId);
		bridge.detachedToolIds.add(toolCallId);
		bridge.toolProgressListeners.delete(toolCallId);
		const waiters = bridge.toolWaiters.get(toolCallId);
		bridge.toolWaiters.delete(toolCallId);
		for (const wake of waiters ?? []) wake(DETACHED_TOOL);
		const tool = bridge.tools.get(toolCallId);
		const rawInput = isRecord(tool?.rawInput) ? tool.rawInput : undefined;
		const command =
			(typeof rawInput?.CommandLine === "string" && rawInput.CommandLine) ||
			(typeof rawInput?.command === "string" && rawInput.command) ||
			tool?.title;
		const park = bridge.awaitingResults.get(toolCallId);
		if (!park || (!park.subagent && park.call.toolCallId)) {
			options.onToolDetached?.(bridge.sessionId, toolCallId, command, taskIdFrom(park?.call.args));
		}
		updateWorkingStatus(bridge);
		if (bridge.autonomousWake) scheduleAutonomousQuiet(bridge);
	};

	const recordBackgroundActivity = (bridge: ActiveBridge, sessionId: string, raw: unknown): void => {
		if (!isRecord(raw)) return;
		const update = isRecord(raw.update) ? raw.update : raw;
		const rawSessionId = typeof raw.sessionId === "string" ? raw.sessionId : sessionId;
		if (rawSessionId !== bridge.sessionId) {
			if (update.sessionUpdate !== "state_update" || typeof update.state !== "string") return;
			const lower = update.state.trim().toLowerCase();
			if (lower === "running" || lower === "requires_action") bridge.activeSubagentIds.add(rawSessionId);
			else bridge.activeSubagentIds.delete(rawSessionId);
			return;
		}
		if (update.sessionUpdate === "subagent_update" && typeof update.sessionId === "string") {
			const stateValue = update.state;
			const state = typeof stateValue === "string"
				? stateValue
				: isRecord(stateValue) && typeof stateValue.state === "string"
					? stateValue.state
					: undefined;
			const lower = state?.trim().toLowerCase();
			if (lower === "running" || lower === "requires_action") bridge.activeSubagentIds.add(update.sessionId);
			else if (state !== undefined) bridge.activeSubagentIds.delete(update.sessionId);
		}
		if (update.sessionUpdate !== "state_update" || !Array.isArray(update.background)) return;
		bridge.backgroundNonToolKeys.clear();
		for (const item of update.background) {
			if (!isRecord(item)) continue;
			if (item.type === "tool_call") {
				if (typeof item.toolCallId !== "string") continue;
				bridge.backgroundToolIds.add(item.toolCallId);
				rememberPersistentBackgroundTool(bridge.sessionId, bridge.transport, item.toolCallId);
				if (isExplicitBackgroundTool(bridge, item.toolCallId)) detachTool(bridge, item.toolCallId);
				continue;
			}
			const type = typeof item.type === "string" ? item.type : "unknown";
			const itemId = typeof item.sessionId === "string"
				? item.sessionId
				: typeof item.terminalId === "string"
					? item.terminalId
					: "";
			bridge.backgroundNonToolKeys.add(`${type}:${itemId}`);
		}
	};

	const hasBusyOutsideBackgroundCommands = (bridge: ActiveBridge): boolean => {
		if (options.isBusy?.() !== true) return false;
		if (bridge.backgroundNonToolKeys.size > 0 || bridge.activeSubagentIds.size > 0) return true;
		const backgroundIds = new Set([...bridge.backgroundToolIds, ...bridge.detachedToolIds]);
		if (backgroundIds.size === 0) return true;
		for (const id of backgroundIds) {
			const name = bridge.tools.get(id)?.name?.trim();
			if (name && name !== "run_command") return true;
		}
		return false;
	};

	const isWaitingRunCommand = (bridge: ActiveBridge, toolCallId: string): boolean => {
		const tool = bridge.tools.get(toolCallId);
		if (tool && isTerminalTool(tool)) return false;
		const acpName = tool?.name?.trim();
		const toolName = acpName ? acpName : bridge.awaitingResults.get(toolCallId)?.call.toolName;
		return toolName === "run_command";
	};

	const detachWaitingCommands = (
		bridge: ActiveBridge,
		options?: { exceptId?: string; explicitOnly?: boolean },
	): void => {
		for (const toolCallId of [...bridge.toolWaiters.keys()]) {
			if (toolCallId === options?.exceptId) continue;
			if (options?.explicitOnly ? !isExplicitBackgroundTool(bridge, toolCallId) : !isWaitingRunCommand(bridge, toolCallId)) {
				continue;
			}
			rememberPersistentBackgroundTool(bridge.sessionId, bridge.transport, toolCallId);
			detachTool(bridge, toolCallId);
		}
	};

	const observeActivity = (transport: AcpTransport): boolean => {
		if (activityObserver?.transport === transport) return true;
		if (activityObserver) clearActivityObserver();
		if (!transport.observeSessionUpdates) {
			return false;
		}
		const observation: ActivityObservation = { transport };
		activityObserver = observation;
		try {
			observation.dispose = transport.observeSessionUpdates(
				(sessionId, update, raw) => {
					if (activityObserver !== observation || sessions.isTemporary(sessionId)) return;
					if (sessions.isBound(sessionId)) rememberBackgroundMembership(sessionId, raw);
					const bridge = activeBridge;
					if (bridge) {
						recordBackgroundActivity(bridge, sessionId, raw);
						if (bridge.autonomousWake && bridge.sessionId === sessionId) scheduleAutonomousQuiet(bridge);
					}
					options.onTraceUpdate?.(sessionId, raw);
					options.onActivityUpdate?.(sessionId, raw);
					forwardSessionTitle(sessionId, update);
					if (update?.type === "available_commands_update") {
						sessions.noteAvailableCommands(update.commands);
					}
					if (bridge?.showingSilenceStatus && hasBusyOutsideBackgroundCommands(bridge)) updateWorkingStatus(bridge);
					if (bridge && bridge.sessionId === sessionId) {
						if (update === undefined) {
							// Ensure unparsed ACP events (subagent_update, state_update, terminal_update)
							// still refresh the watchdog and reach onProviderStreamEvent.
							bridge.onRawUpdate?.(raw);
							armWatchdog(bridge);
						}
					} else if (
						!bridge &&
						sessions.isBound(sessionId) &&
						!sessions.isInternalPromptActive(sessionId)
					) {
						if (
							options.onAutonomousWakeNeeded &&
							options.canRequestPiApproval?.() !== false &&
							isAutonomousBurstUpdate(update)
						) {
							const wake = ensurePendingAutonomousWake(sessionId, observation.transport);
							wake.bufferedUpdates.push({ update, raw });
							armPendingAutonomousWakeTimer(wake);
							notifyPendingAutonomousWake(wake);
						} else {
							options.onAutonomousUpdate?.(sessionId, update, raw);
						}
					}
				},
				() => {
					if (persistentBackgroundOwner?.transport === transport) {
						persistentBackgroundOwner = undefined;
						persistentBackgroundToolIds.clear();
					}
					const pending = pendingAutonomousWake;
					if (pending?.transport === transport) {
						clearPendingAutonomousWake("Antigravity disconnected before Pi attached the wake turn.");
					}
					const bridge = activeBridge;
					if (bridge && bridge.transport === transport && bridge.autonomousWake) {
						const reason = "Antigravity disconnected during the autonomous wake turn.";
						const outcome: PhaseEnd = { kind: "error", error: new Error(reason) };
						const resolve = bridge.phaseResolve;
						bridge.phaseResolve = null;
						if (!resolve) bridge.terminalOutcome = outcome;
						clearBridge(bridge, { cancelReason: reason });
						resolve?.(outcome);
					}
					if (activityObserver === observation) clearActivityObserver();
				},
			);
			if (activityObserver === observation) return true;
			observation.dispose();
		} catch (error) {
			if (activityObserver === observation) activityObserver = undefined;
			log(`activity observer failed: ${errorMessage(error)}`);
		}
		return false;
	};

	const beginDialog = (bridge: ActiveBridge, waitingFor: "native permission" | "an answer") => {
		const dialog = { waitingFor };
		bridge.activeDialogs.add(dialog);
		if (bridge.autonomousWake) scheduleAutonomousQuiet(bridge);
		updateWorkingStatus(bridge);
		return () => {
			bridge.activeDialogs.delete(dialog);
			const sent = sendDeferredPromptIfReady(bridge);
			if (!sent && bridge.autonomousWake) scheduleAutonomousQuiet(bridge);
			armWatchdog(bridge);
			updateWorkingStatus(bridge);
		};
	};

	const allowPiGatePermission = (toolCallId: string | undefined) =>
		toolCallId !== undefined && approvedToolCalls.has(toolCallId);
	const handleAgyPermission = async (request: AcpPermissionRequest): Promise<boolean | string> => {
		if (request.sessionId !== undefined && sessions.isTemporary(request.sessionId)) return false;
		const current = activeBridge;
		if (!current || (request.sessionId && request.sessionId !== current.sessionId)) return false;
		if (!options.onPermissionRequest) return false;
		const endDialog = beginDialog(current, request.toolCallId?.startsWith("interaction_") ? "an answer" : "native permission");
		try {
			return await options.onPermissionRequest(request, current.promptController.signal);
		} finally {
			endDialog();
		}
	};

	const handleElicitation = async (transport: AcpTransport, request: AcpElicitationRequest): Promise<AcpElicitationResponse> => {
		const current = activeBridge;
		const signal = current?.formController?.signal;
		if (!current || current.transport !== transport || !signal || signal.aborted ||
			(request.sessionId !== undefined && (request.sessionId !== current.sessionId || sessions.isTemporary(request.sessionId))) ||
			!options.onElicitationRequest) return { action: "cancel" };
		const endDialog = beginDialog(current, "an answer");
		try {
			const response = await options.onElicitationRequest(request, signal);
			return signal.aborted || activeBridge !== current ? { action: "cancel" } : response;
		} finally {
			endDialog();
		}
	};

	const deny = (reason: string): HookDecision => ({ decision: "deny", reason });

	const parkedHookIdInUse = (id: string): boolean => {
		const bridge = activeBridge;
		return (
			(bridge?.pendingParks.some((park) => park.id === id) ?? false) ||
			(bridge?.awaitingResults.has(id) ?? false) ||
			(pendingAutonomousWake?.pendingParks.some((park) => park.id === id) ?? false)
		);
	};

	const allocateSyntheticHookId = (): string => {
		let id = `agy-hook-${++hookSeq}`;
		while (parkedHookIdInUse(id)) id = `agy-hook-${++hookSeq}`;
		return id;
	};

	const onGateRequest = ({ call, closed }: GateRequest): Promise<HookDecision> => {
		if (
			(call.conversationId !== undefined && sessions.isTemporary(call.conversationId)) ||
			(call.rootConversationId !== undefined && sessions.isTemporary(call.rootConversationId))
		) {
			log(`hook ${call.toolName} denied: side request`);
			return Promise.resolve(deny("Tools are not available for this request."));
		}
		const bridge = activeBridge;
		if (
			bridge &&
			!bridge.aborted &&
			call.rootConversationId !== undefined &&
			call.rootConversationId !== bridge.sessionId
		) {
			log(`hook ${call.toolName} denied: mismatched rootConversationId ${call.rootConversationId}`);
			return Promise.resolve(deny("This tool call belongs to another Antigravity session."));
		}
		const protectedHit = touchesProtectedGatePath(call, protectedGatePaths, sessions.cwd);
		if (protectedHit) {
			log(`hook ${call.toolName} denied: self-protection (${protectedHit})`);
			return Promise.resolve(deny("Antigravity cannot inspect or modify Pi's pi-gate hook files."));
		}
		if (mcpServer && mcpServer.hasProjectedTool(call.toolName)) {
			log(`hook ${call.toolName} -> auto_approve (own MCP tool)`);
			return Promise.resolve({ decision: "auto_approve" });
		}
		if (options.canRequestPiApproval?.() === false) {
			return Promise.resolve(deny("No Pi permission handler is ready for this headless session."));
		}
		if (call.toolCallId !== undefined && parkedHookIdInUse(call.toolCallId)) {
			log(`hook ${call.toolName} denied: duplicate tool call ID ${call.toolCallId}`);
			return Promise.resolve(deny("A tool call with this ID is already waiting for Pi approval."));
		}
		const parkId = call.toolCallId ?? allocateSyntheticHookId();
		if (!bridge || bridge.aborted) {
			const targetSessionId = call.rootConversationId ?? call.conversationId;
			const transport = activityObserver?.transport;
			if (
				options.onAutonomousWakeNeeded &&
				targetSessionId !== undefined &&
				sessions.isBound(targetSessionId) &&
				!sessions.isInternalPromptActive(targetSessionId) &&
				transport !== undefined
			) {
				const wake = ensurePendingAutonomousWake(targetSessionId, transport);
				return new Promise<HookDecision>((resolvePromise) => {
					const park: ParkedHook = {
						id: parkId,
						call,
						subagent: call.conversationId !== undefined && call.conversationId !== targetSessionId,
						answered: false,
						answer(decision) {
							if (park.answered) return;
							park.answered = true;
							clearTimeout(timer);
							if (decision.decision === "auto_approve") approvedToolCalls.add(park.id);
							if (pendingAutonomousWake === wake) {
								wake.pendingParks = wake.pendingParks.filter((pending) => pending !== park);
							}
							log(`hook ${call.toolName} ${park.id} -> ${decision.decision}`);
							resolvePromise(decision);
						},
					};
					const timer = setTimeout(
						() => park.answer(deny(`Pi did not answer within ${Math.round(hookDeadlineMs / 60_000)} minutes.`)),
						hookDeadlineMs,
					);
					timer.unref();
					void closed.then(() => {
						if (park.answered) return;
						park.answered = true;
						clearTimeout(timer);
						if (pendingAutonomousWake === wake) {
							wake.pendingParks = wake.pendingParks.filter((pending) => pending !== park);
						}
					});
					wake.pendingParks.push(park);
					armPendingAutonomousWakeTimer(wake);
					notifyPendingAutonomousWake(wake);
				});
			}
			log(`hook ${call.toolName} denied: no Pi turn running`);
			return Promise.resolve(denyNoPiTurn());
		}
		return new Promise<HookDecision>((resolvePromise) => {
			const park: ParkedHook = {
				id: parkId,
				call,
				subagent: call.conversationId !== undefined && call.conversationId !== bridge.sessionId,
				answered: false,
				answer(decision) {
					if (park.answered) return;
					park.answered = true;
					clearTimeout(timer);
					if (decision.decision === "auto_approve") approvedToolCalls.add(park.id);
					log(`hook ${call.toolName} ${park.id} -> ${decision.decision}`);
					resolvePromise(decision);
					updateWorkingStatus(bridge);
					const sent = sendDeferredPromptIfReady(bridge);
					if (!sent && bridge.autonomousWake) scheduleAutonomousQuiet(bridge);
				},
			};
			const timer = setTimeout(
				() => park.answer(deny(`Pi did not answer within ${Math.round(hookDeadlineMs / 60_000)} minutes.`)),
				hookDeadlineMs,
			);
			timer.unref();
			void closed.then(() => {
				if (park.answered) return;
				park.answered = true;
				clearTimeout(timer);
				bridge.pendingParks = bridge.pendingParks.filter((pending) => pending !== park);
				updateWorkingStatus(bridge);
				const sent = sendDeferredPromptIfReady(bridge);
				if (!sent && bridge.autonomousWake) scheduleAutonomousQuiet(bridge);
			});
			bridge.pendingParks.push(park);
			updateWorkingStatus(bridge);
			if (bridge.autonomousWake) scheduleAutonomousQuiet(bridge);
			if (!bridge.parkBatchTimer) {
				bridge.parkBatchTimer = setTimeout(() => flushPendingParks(bridge), parkBatchMs);
				bridge.parkBatchTimer.unref();
			}
		});
	};

	const onPostToolUse = (event: PostToolUseEvent): void => {
		const bridge = activeBridge;
		if (!bridge || bridge.aborted || !event.toolCallId) return;
		if (event.rootConversationId !== undefined && event.rootConversationId !== bridge.sessionId) return;
		const isSubagent = event.conversationId !== undefined && event.conversationId !== bridge.sessionId;
		if (!isSubagent) return;
		const synthetic: ToolUpdate = {
			type: "tool_call_update",
			toolCallId: event.toolCallId,
			name: event.toolName,
			title: event.toolName,
			status: event.error ? "failed" : "completed",
			rawInput: event.args,
			rawOutput: event.error ?? event.result ?? "",
			content: undefined,
		};
		const merged = mergeToolUpdate(bridge.tools.get(event.toolCallId), synthetic);
		bridge.tools.set(event.toolCallId, merged);
		if (!bridge.showingSilenceStatus) updateWorkingStatus(bridge);
		const waiters = bridge.toolWaiters.get(event.toolCallId);
		if (waiters) {
			bridge.toolWaiters.delete(event.toolCallId);
			for (const wake of waiters) wake(merged);
		}
		if (bridge.autonomousWake) scheduleAutonomousQuiet(bridge);
	};

	const gate = new GateServer(onGateRequest, onPostToolUse);

	const onMcpPark = (call: ParkedMcpCall): boolean => {
		const bridge = activeBridge;
		if (!bridge || bridge.aborted) {
			log(`mcp ${call.piName} rejected: no Pi turn running`);
			return false;
		}
		log(`mcp park ${call.piName} ${call.callId}`);
		bridge.pendingMcpParks.push(call);
		if (bridge.autonomousWake) scheduleAutonomousQuiet(bridge);
		updateWorkingStatus(bridge);
		if (!bridge.parkBatchTimer) {
			bridge.parkBatchTimer = setTimeout(() => flushPendingParks(bridge), parkBatchMs);
			bridge.parkBatchTimer.unref();
		}
		return true;
	};

	const onMcpCancel = (callId: string, reason: ParkMcpCancelReason = "disconnect"): void => {
		const bridge = activeBridge;
		if (!bridge) return;
		const awaiting = bridge.awaitingMcpResults.get(callId);
		if (!awaiting && !bridge.pendingMcpParks.some((call) => call.callId === callId)) return;
		bridge.pendingMcpParks = bridge.pendingMcpParks.filter((call) => call.callId !== callId);
		if (awaiting) {
			bridge.awaitingMcpResults.delete(callId);
			// Keep tracking the Pi tool call so when Pi finishes it after pre-detach / 180s timeout,
			// resumeParkedTurn delivers the late result as a follow-up prompt instead of abandoning the turn.
			bridge.detachedMcpCalls.set(callId, awaiting);
			log(`mcp ${awaiting.piName} ${callId} detached (${reason}); awaiting late Pi result`);
		}
		updateWorkingStatus(bridge);
		const sent = sendDeferredPromptIfReady(bridge);
		if (!sent && bridge.autonomousWake) scheduleAutonomousQuiet(bridge);
	};

	const ensureMcpServers = async (): Promise<AcpMcpServerHttp[]> => {
		if (mcpPatterns.length === 0) return [];
		const selected = selectMcpTools(options.getAvailableTools?.() ?? [], mcpPatterns);
		const projected = projectPiTools(selected);
		if (projected.length === 0 && !mcpServer) return [];
		mcpServer ??= new McpBridgeServer({
			preDetachMs: options.mcpPreDetachMs,
			progressIntervalMs: options.mcpProgressIntervalMs,
			spillDir: options.mcpSpillDir,
		});
		mcpServer.setParkHandler(onMcpPark, onMcpCancel);
		await mcpServer.start();
		await mcpServer.updateTools(projected);
		return [
			{
				type: "http",
				name: MCP_SERVER_NAME,
				url: mcpServer.url,
				headers: [{ name: MCP_TOKEN_HEADER, value: mcpServer.authToken }],
			},
		];
	};

	const releaseToolWaiters = (bridge: ActiveBridge): void => {
		for (const waiters of bridge.toolWaiters.values()) for (const wake of waiters) wake(undefined);
		bridge.toolWaiters.clear();
		bridge.toolProgressListeners.clear();
	};

	const clearWatchdog = (bridge: ActiveBridge): void => {
		if (bridge.watchdogTimer) {
			clearTimeout(bridge.watchdogTimer);
			bridge.watchdogTimer = null;
		}
	};

	const clearSilenceStatus = (bridge: ActiveBridge, clearLabel = false): void => {
		if (bridge.silenceStatusTimer) {
			clearTimeout(bridge.silenceStatusTimer);
			bridge.silenceStatusTimer = null;
		}
		bridge.silenceElapsedMs = 0;
		if (clearLabel && bridge.showingSilenceStatus) updateWorkingStatus(bridge);
	};

	const hasOpenForegroundTool = (bridge: ActiveBridge): boolean => {
		for (const [id, tool] of bridge.tools) {
			if (bridge.detachedToolIds.has(id) || bridge.backgroundToolIds.has(id)) continue;
			if (isExplicitBackgroundTool(bridge, id)) continue;
			if (!isTerminalTool(tool)) return true;
		}
		return false;
	};

	const hasOpenPromptInterruptions = (bridge: ActiveBridge): boolean =>
		bridge.pendingParks.some((park) => !park.answered) ||
		bridge.pendingMcpParks.length > 0 ||
		bridge.activeDialogs.size > 0;

	const hasAutonomousBlocker = (bridge: ActiveBridge): boolean =>
		bridge.pendingParks.some((park) => !park.answered) ||
		bridge.awaitingResults.size > 0 ||
		bridge.pendingMcpParks.length > 0 ||
		bridge.awaitingMcpResults.size > 0 ||
		bridge.detachedMcpCalls.size > 0 ||
		bridge.activeDialogs.size > 0 ||
		hasOpenForegroundTool(bridge);

	const clearAutonomousQuietTimer = (bridge: ActiveBridge): void => {
		if (bridge.autonomousQuietTimer) {
			clearTimeout(bridge.autonomousQuietTimer);
			bridge.autonomousQuietTimer = null;
		}
	};

	const scheduleAutonomousQuiet = (bridge: ActiveBridge): void => {
		clearAutonomousQuietTimer(bridge);
		if (sendDeferredPromptIfReady(bridge)) return;
		if (!bridge.autonomousWake || bridge.aborted || activeBridge !== bridge) return;
		if (hasAutonomousBlocker(bridge)) return;
		bridge.autonomousQuietTimer = setTimeout(() => {
			bridge.autonomousQuietTimer = null;
			if (!bridge.autonomousWake || bridge.aborted || activeBridge !== bridge) return;
			if (hasAutonomousBlocker(bridge)) return;
			if (sendDeferredPromptIfReady(bridge)) return;
			bridge.autonomousQuietCompletion = true;
			const outcome: PhaseEnd = { kind: "done", result: { stopReason: "end_turn", usage: undefined } };
			const resolve = bridge.phaseResolve;
			if (!resolve) {
				bridge.terminalOutcome = { kind: "done", result: { stopReason: "end_turn", usage: undefined } };
				return;
			}
			bridge.phaseResolve = null;
			resolve(outcome);
		}, autonomousWakeQuietMs);
		bridge.autonomousQuietTimer.unref();
	};

	const isWatchdogPaused = (bridge: ActiveBridge): boolean =>
		options.isBusy?.() === true ||
		bridge.pendingParks.length > 0 ||
		bridge.awaitingResults.size > 0 ||
		bridge.pendingMcpParks.length > 0 ||
		bridge.awaitingMcpResults.size > 0 ||
		bridge.detachedMcpCalls.size > 0 ||
		bridge.activeDialogs.size > 0 ||
		hasOpenForegroundTool(bridge) ||
		hasBusyOutsideBackgroundCommands(bridge);

	const scheduleSilenceStatus = (bridge: ActiveBridge): void => {
		if (bridge.silenceStatusTimer) {
			clearTimeout(bridge.silenceStatusTimer);
			bridge.silenceStatusTimer = null;
		}
		if (!options.onWorkingStatus || silenceStatusMs <= 0 || bridge.aborted || activeBridge !== bridge) return;
		bridge.silenceStatusTimer = setTimeout(() => {
			bridge.silenceStatusTimer = null;
			if (bridge.aborted || activeBridge !== bridge) return;
			if (isWatchdogPaused(bridge) || !bridge.writer || bridge.writer.isSettled) {
				bridge.silenceElapsedMs = 0;
				scheduleSilenceStatus(bridge);
				return;
			}
			bridge.silenceElapsedMs += silenceStatusMs;
			const seconds = Math.max(1, Math.round(bridge.silenceElapsedMs / 1_000));
			updateWorkingStatus(bridge, bridge.retryStatus
				? `retrying (attempt ${bridge.retryStatus.attempts}, ${seconds}s)…`
				: `waiting for response (${seconds}s)…`);
			scheduleSilenceStatus(bridge);
		}, silenceStatusMs);
		bridge.silenceStatusTimer.unref();
	};

	const armSilenceStatus = (bridge: ActiveBridge, clearLabel = false): void => {
		clearSilenceStatus(bridge, clearLabel);
		scheduleSilenceStatus(bridge);
	};

	const scheduleWatchdogSlice = (bridge: ActiveBridge): void => {
		clearWatchdog(bridge);
		if (
			watchdogIdleMs <= 0 ||
			bridge.autonomousWake ||
			bridge.aborted ||
			bridge.yieldedForSteer ||
			activeBridge !== bridge
		) return;
		const effectiveMs = Math.min(MAX_WATCHDOG_STRETCH_MS, Math.max(watchdogIdleMs, bridge.watchdogStretchMs));
		const remaining = Math.max(1, effectiveMs - bridge.watchdogElapsedMs);
		const delay = Math.min(remaining, WATCHDOG_SLICE_MS);
		const sliceStartedAt = Date.now();
		bridge.watchdogTimer = setTimeout(() => {
			bridge.watchdogTimer = null;
			if (bridge.autonomousWake || bridge.aborted || bridge.yieldedForSteer || activeBridge !== bridge) return;
			const now = Date.now();
			// Host sleep/wake jumps wall-clock time past the slice; treat wake as fresh activity.
			if (now - sliceStartedAt > delay + HOST_SLEEP_TOLERANCE_MS) {
				bridge.watchdogElapsedMs = 0;
				scheduleWatchdogSlice(bridge);
				return;
			}
			if (isWatchdogPaused(bridge)) {
				bridge.watchdogElapsedMs = 0;
				scheduleWatchdogSlice(bridge);
				return;
			}
			bridge.watchdogElapsedMs += delay;
			if (bridge.watchdogElapsedMs < effectiveMs) {
				scheduleWatchdogSlice(bridge);
				return;
			}
			const seconds = Math.max(1, Math.round(effectiveMs / 1_000));
			failBridgeRateLimit(bridge, `Antigravity stalled (timed out with no output for ${seconds}s).`);
		}, delay);
		bridge.watchdogTimer.unref();
	};

	const armWatchdog = (bridge: ActiveBridge): void => {
		bridge.watchdogElapsedMs = 0;
		scheduleWatchdogSlice(bridge);
	};

	const isExplicitBackgroundTool = (bridge: ActiveBridge, toolCallId: string): boolean => {
		const tool = bridge.tools.get(toolCallId);
		if (tool && isTerminalTool(tool)) return false;
		const acpName = tool?.name?.trim();
		const toolName = acpName ? acpName : bridge.awaitingResults.get(toolCallId)?.call.toolName;
		if (toolName !== "run_command") return false;
		return bridge.backgroundToolIds.has(toolCallId) || (isRecord(tool?.rawInput) && tool.rawInput.IsDaemon === true);
	};

	const clearSteerYieldTimer = (bridge: ActiveBridge): void => {
		if (bridge.steerYieldTimer) {
			clearTimeout(bridge.steerYieldTimer);
			bridge.steerYieldTimer = null;
		}
	};

	const scheduleSteerYieldCheck = (bridge: ActiveBridge, delayMs = steerYieldQuietMs): void => {
		clearSteerYieldTimer(bridge);
		if (bridge.aborted || activeBridge !== bridge) return;
		bridge.steerYieldTimer = setTimeout(() => {
			bridge.steerYieldTimer = null;
			if (activeBridge !== bridge || bridge.aborted || !bridge.pendingSteerYield) return;
			if (!bridge.hasPendingSteerMessages?.()) {
				bridge.pendingSteerYield = false;
				bridge.hasPendingSteerMessages = undefined;
				return;
			}
			if (
				bridge.activeDialogs.size > 0 ||
				bridge.pendingParks.length > 0 ||
				bridge.awaitingResults.size > 0 ||
				bridge.pendingMcpParks.length > 0 ||
				bridge.awaitingMcpResults.size > 0
			) {
				scheduleSteerYieldCheck(bridge);
				return;
			}
			const remainingQuietMs = steerYieldQuietMs - (Date.now() - bridge.lastOutputAtMs);
			if (remainingQuietMs > 0) {
				scheduleSteerYieldCheck(bridge, remainingQuietMs);
				return;
			}
			bridge.pendingSteerYield = false;
			bridge.hasPendingSteerMessages = undefined;
			if (bridge.phaseResolve) {
				const resolve = bridge.phaseResolve;
				bridge.phaseResolve = null;
				resolve({ kind: "steer_yield" });
			}
		}, Math.max(0, delayMs));
		bridge.steerYieldTimer.unref();
	};

	const clearBridge = (
		bridge: ActiveBridge,
		{ cancelReason, keepActivity }: { cancelReason?: string; keepActivity?: boolean } = {},
	): void => {
		if (bridge.parkBatchTimer) {
			clearTimeout(bridge.parkBatchTimer);
			bridge.parkBatchTimer = null;
		}
		clearWatchdog(bridge);
		clearSilenceStatus(bridge);
		clearSteerYieldTimer(bridge);
		clearAutonomousQuietTimer(bridge);
		bridge.pendingSteerYield = false;
		bridge.hasPendingSteerMessages = undefined;
		bridge.yieldedForSteer = false;
		bridge.bufferChunksUntilSend = false;
		bridge.deferredPromptBlocks = undefined;
		bridge.showingSilenceStatus = false;
		bridge.retryStatus = null;
		bridge.logMonitor?.stop();
		bridge.logMonitor = null;
		bridge.detachSignal?.();
		bridge.detachSignal = null;
		bridge.writer = null;
		bridge.onRawUpdate = undefined;
		bridge.formController?.abort();
		releaseToolWaiters(bridge);

		if (cancelReason !== undefined) {
			bridge.aborted = true;
			for (const park of bridge.pendingParks) park.answer(deny(cancelReason));
			bridge.pendingParks = [];
			for (const park of bridge.awaitingResults.values()) park.answer(deny(cancelReason));
			bridge.awaitingResults.clear();
			for (const mcpCall of bridge.pendingMcpParks) mcpCall.reject(cancelReason);
			bridge.pendingMcpParks = [];
			for (const mcpCall of bridge.awaitingMcpResults.values()) mcpCall.reject(cancelReason);
			bridge.awaitingMcpResults.clear();
			bridge.detachedMcpCalls.clear();
			bridge.promptController.abort();
		}

		if (activeBridge === bridge) {
			activeBridge = null;
			publishWorkingStatus();
			approvedToolCalls.clear();
			bridge.transport.setUpdateListener(bridge.sessionId, undefined);
			if (!keepActivity || !bridge.activityObserved) clearActivityObserver(bridge.sessionId);
			else options.onTurnEnd?.();
			sessions.scheduleIdleRelease();
		}
	};

	const abandonParkedTurn = (reason?: string): void => {
		if (reason !== undefined) clearPendingAutonomousWake(reason);
		if (!activeBridge) {
			// A bare agent_end leaves healthy post-turn activity observable.
			if (reason !== undefined) clearActivityObserver();
			return;
		}
		const bridge = activeBridge;
		if (bridge.yieldedForSteer && reason === undefined) return;
		const resolve = bridge.phaseResolve;
		bridge.phaseResolve = null;
		clearBridge(bridge, { cancelReason: reason ?? "Pi ended the turn before deciding on this tool call." });
		resolve?.({ kind: "aborted" });
	};

	const failBridgeRateLimit = (bridge: ActiveBridge, reason: string): void => {
		const outcome: PhaseEnd = { kind: "error", error: new Error(reason) };
		const resolve = bridge.phaseResolve;
		bridge.phaseResolve = null;
		if (!resolve) bridge.terminalOutcome = outcome;
		clearBridge(bridge, { cancelReason: reason });
		resolve?.(outcome);
	};

	const applyRouteUpdate = (bridge: ActiveBridge, update: AcpSessionUpdate, generation = bridge.promptGeneration): void => {
		armWatchdog(bridge);
		if (
			update.type === "agent_message_chunk" ||
			update.type === "agent_thought_chunk" ||
			update.type === "tool_call" ||
			update.type === "tool_call_update"
		) {
			bridge.lastOutputAtMs = Date.now();
		}
		if (update.type === "usage_update") {
			bridge.latestUsageUpdate = { ...update, turnUsage: update.turnUsage ?? bridge.latestUsageUpdate?.turnUsage };
			options.onContextUsage?.({ used: update.used, size: update.size, sessionId: bridge.sessionId });
			return;
		}
		if (update.type === "plan") {
			options.onPlanUpdate?.(bridge.sessionId, update.entries);
			return;
		}
		if (update.type === "available_commands_update") {
			sessions.noteAvailableCommands(update.commands);
			return;
		}
		if (update.type === "tool_call" || update.type === "tool_call_update") {
			if (update.type === "tool_call") {
				detachWaitingCommands(bridge, {
					exceptId: update.toolCallId,
					explicitOnly: bridge.awaitingResults.has(update.toolCallId),
				});
			}
			bridge.retryStatus = null;
			bridge.logMonitor?.noteProgress();
			armSilenceStatus(bridge);
			const tool = mergeToolUpdate(bridge.tools.get(update.toolCallId), update);
			// Keep the last updated open tool at the end, even across partial updates.
			bridge.tools.delete(update.toolCallId);
			bridge.tools.set(update.toolCallId, tool);
			updateWorkingStatus(bridge);
			if (isRecord(tool.rawInput)) {
				const notifySecs = tool.rawInput.NotificationTimeoutSeconds;
				if (typeof notifySecs === "number" && Number.isFinite(notifySecs) && notifySecs > 0) {
					bridge.watchdogStretchMs = Math.max(bridge.watchdogStretchMs, (notifySecs + 30) * 1_000);
					armWatchdog(bridge);
				}
			}
			if (!isTerminalTool(tool)) {
				if (isExplicitBackgroundTool(bridge, update.toolCallId)) {
					rememberPersistentBackgroundTool(bridge.sessionId, bridge.transport, update.toolCallId);
					if (bridge.toolWaiters.has(update.toolCallId)) detachTool(bridge, update.toolCallId);
				}
				const progressListeners = bridge.toolProgressListeners.get(update.toolCallId);
				if (progressListeners && progressListeners.size > 0) {
					const rendered = renderToolUpdate(tool);
					for (const notifyProgress of [...progressListeners]) {
						try {
							notifyProgress(rendered);
						} catch (error) {
							log(`tool progress callback failed: ${errorMessage(error)}`);
						}
					}
				}
				return;
			}
			bridge.toolProgressListeners.delete(update.toolCallId);
			bridge.backgroundToolIds.delete(update.toolCallId);
			persistentBackgroundToolIds.delete(update.toolCallId);
			observedBackgroundMembership?.toolIds.delete(update.toolCallId);
			const waiters = bridge.toolWaiters.get(update.toolCallId);
			bridge.toolWaiters.delete(update.toolCallId);
			for (const wake of waiters ?? []) wake(tool);
			return;
		}
		if (update.type !== "agent_message_chunk" && update.type !== "agent_thought_chunk") return;
		detachWaitingCommands(bridge);
		bridge.retryStatus = null;
		bridge.logMonitor?.noteProgress();
		armSilenceStatus(bridge, true);
		const currentGeneration = generation === bridge.promptGeneration;
		if (update.messageId && currentGeneration) bridge.messageId = update.messageId;
		if (bridge.bufferChunksUntilSend || !bridge.writer || bridge.writer.isSettled) {
			bridge.bufferedUpdates.push({ update, generation });
			return;
		}
		const writer = bridge.writer;
		const kind = update.type === "agent_message_chunk" ? "text" : "thinking";
		if (!currentGeneration) {
			writer.append(kind, update.text);
			return;
		}
		const quotaError = bridge.warningFilter.push(kind, update.text, (streamKind, text) => writer.append(streamKind, text));
		if (quotaError) failBridgeRateLimit(bridge, quotaError);
	};

	const routeUpdate = (bridge: ActiveBridge, update: AcpSessionUpdate, generation = bridge.promptGeneration): void => {
		applyRouteUpdate(bridge, update, generation);
		if (bridge.autonomousWake) scheduleAutonomousQuiet(bridge);
	};

	const flushBufferedUpdates = (bridge: ActiveBridge): void => {
		if (!bridge.writer || bridge.bufferedUpdates.length === 0) return;
		const queued = bridge.bufferedUpdates;
		bridge.bufferedUpdates = [];
		for (const entry of queued) routeUpdate(bridge, entry.update, entry.generation);
	};

	const attachSignalToBridge = (bridge: ActiveBridge, signal: AbortSignal | undefined): void => {
		bridge.detachSignal?.();
		bridge.detachSignal = null;
		if (!signal) return;
		const onAbort = () => {
			const resolve = bridge.phaseResolve;
			bridge.phaseResolve = null;
			clearBridge(bridge, { cancelReason: "Request was aborted" });
			resolve?.({ kind: "aborted" });
		};
		if (signal.aborted) {
			onAbort();
			return;
		}
		signal.addEventListener("abort", onAbort, { once: true });
		bridge.detachSignal = () => signal.removeEventListener("abort", onAbort);
	};

	const takePendingParks = (bridge: ActiveBridge): ParkedHook[] => {
		const hooks = bridge.pendingParks.filter((park) => !park.answered);
		bridge.pendingParks = [];
		for (const park of hooks) bridge.awaitingResults.set(park.id, park);
		return hooks;
	};

	const takePendingMcpParks = (bridge: ActiveBridge): ParkedMcpCall[] => {
		const calls = bridge.pendingMcpParks;
		bridge.pendingMcpParks = [];
		for (const call of calls) bridge.awaitingMcpResults.set(call.callId, call);
		return calls;
	};

	const flushPendingParks = (bridge: ActiveBridge): void => {
		if (bridge.parkBatchTimer) {
			clearTimeout(bridge.parkBatchTimer);
			bridge.parkBatchTimer = null;
		}
		if (bridge.pendingParks.some((park) => park.answered)) {
			bridge.pendingParks = bridge.pendingParks.filter((park) => !park.answered);
		}
		if ((bridge.pendingParks.length === 0 && bridge.pendingMcpParks.length === 0) || !bridge.phaseResolve) return;
		const resolve = bridge.phaseResolve;
		bridge.phaseResolve = null;
		resolve({ kind: "parked", hooks: takePendingParks(bridge), mcpCalls: takePendingMcpParks(bridge) });
	};

	const awaitBridgePhase = (bridge: ActiveBridge): Promise<PhaseEnd> => {
		if (bridge.terminalOutcome) {
			const outcome = bridge.terminalOutcome;
			bridge.terminalOutcome = null;
			return Promise.resolve(outcome);
		}
		if (bridge.aborted) return Promise.resolve({ kind: "aborted" });
		if (bridge.pendingParks.some((park) => !park.answered) || bridge.pendingMcpParks.length > 0) {
			return Promise.resolve({ kind: "parked", hooks: takePendingParks(bridge), mcpCalls: takePendingMcpParks(bridge) });
		}
		return new Promise<PhaseEnd>((resolve) => {
			bridge.phaseResolve = resolve;
			if (bridge.pendingSteerYield) scheduleSteerYieldCheck(bridge);
		});
	};

	const sendPrompt = (bridge: ActiveBridge, prompt: AcpPromptBlock[], steer: boolean): void => {
		if (bridge.autonomousWake) {
			bridge.autonomousWake = false;
			clearAutonomousQuietTimer(bridge);
		}
		const generation = ++bridge.promptGeneration;
		bridge.terminalOutcome = null;
		bridge.messageId = undefined;
		bridge.latestUsageUpdate = null;
		const guardedPrompt = guardPromptBlockSize(prompt);
		armWatchdog(bridge);
		bridge.retryStatus = null;
		armSilenceStatus(bridge, true);
		const logFile = bridge.transport.logFile?.();
		if (logFile && retryStormLimitMs > 0) {
			bridge.logMonitor ??= new AgyLogMonitor({
				logFile,
				retryStormLimitMs,
				onRetry: (event) => {
					if (bridge.aborted || activeBridge !== bridge) return;
					bridge.retryStatus = event;
					if (!isWatchdogPaused(bridge) && bridge.writer && !bridge.writer.isSettled) {
						updateWorkingStatus(bridge, `retrying (attempt ${event.attempts})…`);
					}
				},
				onStorm: (event) => {
					if (bridge.aborted || activeBridge !== bridge) return;
					const seconds = Math.max(1, Math.round(event.elapsedMs / 1_000));
					log(`retry storm detected (${event.attempts} attempts over ${seconds}s): ${event.detail}`);
					failBridgeRateLimit(bridge, formatAgyError(event.detail, bridge.model.id));
				},
			});
			bridge.logMonitor.start();
		}
		bridge.formController?.abort();
		const formController = new AbortController();
		bridge.formController = formController;
		void bridge.transport
			.prompt({ sessionId: bridge.sessionId, prompt: guardedPrompt, signal: bridge.promptController.signal, steer })
			.then(
				(result): PhaseEnd => {
					log(`raw ACP usage sid=${bridge.sessionId}: ${JSON.stringify(result.usage ?? null)}`);
					return { kind: "done", result };
				},
				(error: unknown): PhaseEnd => ({ kind: "error", error: error instanceof Error ? error : new Error(String(error)) }),
			)
			.then((outcome) => {
				formController.abort();
				if (
					bridge.aborted ||
					generation !== bridge.promptGeneration ||
					outcome.kind === "parked" ||
					outcome.kind === "steer_yield" ||
					outcome.kind === "aborted"
				) return;
				releaseToolWaiters(bridge);
				const resolve = bridge.phaseResolve;
				bridge.phaseResolve = null;
				if (resolve) resolve(outcome);
				else bridge.terminalOutcome = outcome;
			});
	};

	const sendDeferredPromptIfReady = (bridge: ActiveBridge): boolean => {
		const prompt = bridge.deferredPromptBlocks;
		if (!prompt || prompt.length === 0) return false;
		if (
			bridge.aborted ||
			activeBridge !== bridge ||
			bridge.terminalOutcome?.kind === "error" ||
			hasOpenPromptInterruptions(bridge)
		) return false;
		bridge.deferredPromptBlocks = undefined;
		log(`sending deferred prompt sid=${bridge.sessionId} blocks=${prompt.length}`);
		sendPrompt(bridge, prompt, true);
		return true;
	};

	const settlePhase = (
		bridge: ActiveBridge,
		phase: PhaseEnd,
		writer: MessageWriter,
		message: AssistantMessage,
		context: TranscriptContext,
	): void => {
		bridge.detachSignal?.();
		bridge.detachSignal = null;
		bridge.writer = null;
		bridge.onRawUpdate = undefined;
		message.usage.totalTokens = piTranscriptTokens(context, message, options.estimateTokens);
		if (bridge.appliedModelId) message.responseModel = bridge.appliedModelId;
		if (bridge.appliedThoughtLevel) message.providerThinkingLevel = bridge.appliedThoughtLevel;

		if (phase.kind === "steer_yield") {
			clearSilenceStatus(bridge, true);
			clearWatchdog(bridge);
			clearSteerYieldTimer(bridge);
			clearAutonomousQuietTimer(bridge);
			bridge.autonomousWake = false;
			bridge.logMonitor?.stop();
			bridge.logMonitor = null;
			bridge.warningFilter.flush((kind, text) => writer.append(kind, text));
			bridge.warningFilter = new WarningLineFilter(bridge.model.id);
			bridge.yieldedForSteer = true;
			bridge.pendingSteerYield = false;
			bridge.hasPendingSteerMessages = undefined;
			writer.done("stop");
			return;
		}

		if (phase.kind === "parked") {
			clearSilenceStatus(bridge, true);
			bridge.warningFilter.flush((kind, text) => writer.append(kind, text));
			bridge.stepCount += 1;
			for (const park of phase.hooks) {
				const call = approvalToolCall(park.call, park.subagent, sessions.cwd);
				writer.emitToolCall(park.id, call.name, call.arguments);
			}
			for (const mcpCall of phase.mcpCalls) {
				writer.emitToolCall(mcpCall.callId, mcpCall.piName, mcpCall.args);
			}
			writer.done("toolUse");
			return;
		}

		if (phase.kind === "aborted") {
			if (bridge.stepCount <= 1) delete message.responseId;
			clearBridge(bridge);
			writer.fail("aborted", "Request was aborted");
			return;
		}
		if (phase.kind === "error") {
			const rawReason = errorMessage(phase.error);
			const reason =
				/rate.?limit|quota|429|RESOURCE_EXHAUSTED|too many requests|context[_ ]length|prompt (?:is )?too long|503|UNAVAILABLE|INTERNAL/i.test(rawReason) &&
				!rawReason.startsWith("Antigravity ") &&
				!rawReason.startsWith("context_length_exceeded:")
					? formatAgyError(rawReason, bridge.model.id)
					: rawReason;
			if (bridge.stepCount <= 1) delete message.responseId;
			if (/rate limit|quota exceeded|429|RESOURCE_EXHAUSTED/i.test(reason)) {
				emitSyntheticResponse(bridge.streamOptions, bridge.model, 429, reason);
			}
			if (isSessionRetiringError(reason)) {
				void sessions.retireBoundSession(bridge.sessionId).catch(() => {});
				options.onSessionRetired?.(bridge.sessionId, reason);
			}
			clearBridge(bridge, { cancelReason: reason });
			writer.fail("error", reason);
			return;
		}

		const { result } = phase;
		const heldQuotaError = bridge.warningFilter.finish((kind, text) => writer.append(kind, text));
		const usage = result.turnUsage ?? bridge.latestUsageUpdate?.turnUsage ?? result.usage;
		message.usage = normalizeTurnUsage(bridge.model, usage, bridge.latestUsageUpdate, bridge.stepCount, {
			calculateCost: options.calculateCost,
			capToContextWindow: result.stopReason === "end_turn",
		});
		message.usage.totalTokens = piTranscriptTokens(context, message, options.estimateTokens);
		bridge.logMonitor?.stop();
		const logErrorReport = bridge.logMonitor?.latestErrorReport();
		const quietCompletion = bridge.autonomousWake === true && bridge.autonomousQuietCompletion === true;
		const terminalError =
			heldQuotaError ??
			terminalAcpError(message, result, usage) ??
			(quietCompletion ? undefined : blankAcpTurnError(message, result, bridge.stepCount));
		const finalError =
			terminalError && logErrorReport && /without visible output/i.test(terminalError)
				? `${terminalError} (${logErrorReport})`
				: terminalError;
		const keepActivity = !finalError && result.stopReason !== "cancelled" && result.stopReason !== "refusal";
		clearBridge(bridge, { keepActivity });
		if (finalError) {
			if (bridge.stepCount <= 1) delete message.responseId;
			if (/rate limit|quota exceeded|429|RESOURCE_EXHAUSTED/i.test(finalError)) {
				emitSyntheticResponse(bridge.streamOptions, bridge.model, 429, finalError);
			}
			if (isSessionRetiringError(finalError)) {
				void sessions.retireBoundSession(bridge.sessionId).catch(() => {});
				options.onSessionRetired?.(bridge.sessionId, finalError);
			}
			writer.fail("error", finalError);
			return;
		}
		if (result.stopReason === "cancelled" || result.stopReason === "refusal") {
			if (bridge.stepCount <= 1) delete message.responseId;
		} else {
			emitSyntheticResponse(bridge.streamOptions, bridge.model, 200);
		}
		const messageId = result.messageId ?? bridge.messageId;
		if (result.stopReason === "end_turn" && messageId) {
			message.responseId = `${SESSION_RESPONSE_PREFIX}${bridge.sessionId}@${messageId}`;
		}
		finishFromStopReason(writer, result.stopReason);
	};

	const rawListener = ({ model, streamOptions }: Turn) =>
		streamOptions?.onProviderStreamEvent
			? (raw: unknown) => {
					void Promise.resolve(streamOptions.onProviderStreamEvent?.(raw, model)).catch((err) =>
						log(`onProviderStreamEvent failed: ${errorMessage(err)}`),
					);
				}
			: undefined;

	/** Answers parked hooks from Pi's tool results; returns false if the results do not match. */
	const resumeParkedTurn = async (turn: Turn): Promise<boolean> => {
		const bridge = activeBridge;
		if (!bridge || bridge.yieldedForSteer) return false;
		const { writer, message, context, model, streamOptions } = turn;
		const tail = extractPostAssistantTail(context.messages);
		const resultById = new Map((tail?.toolResults ?? []).map((result) => [result.toolCallId, result]));
		if (
			(bridge.awaitingResults.size === 0 && bridge.awaitingMcpResults.size === 0 && bridge.detachedMcpCalls.size === 0) ||
			!tail ||
			bridge.model.id !== model.id ||
			![...bridge.awaitingResults.keys()].every((id) => resultById.has(id)) ||
			![...bridge.awaitingMcpResults.keys()].every((id) => resultById.has(id)) ||
			![...bridge.detachedMcpCalls.keys()].every((id) => resultById.has(id))
		) {
			abandonParkedTurn("Pi transcript changed before deciding on this tool call.");
			return false;
		}
		message.responseId = `${SESSION_RESPONSE_PREFIX}${bridge.sessionId}`;
		writer.ensureStarted();
		bridge.writer = writer;
		bridge.streamOptions = streamOptions;
		bridge.onRawUpdate = rawListener(turn);
		bridge.activityObserved = observeActivity(bridge.transport);
		options.onActivitySession?.(bridge.sessionId);
		attachSignalToBridge(bridge, streamOptions?.signal);

		const hooks = [...bridge.awaitingResults.values()];
		bridge.awaitingResults.clear();
		for (const park of hooks) {
			const result = resultById.get(park.id)!;
			if (result.isError) park.answer(deny(toolResultText(result) || "Pi blocked this tool call."));
			else park.answer({ decision: "auto_approve" });
		}
		const mcpCalls = [...bridge.awaitingMcpResults.values()];
		bridge.awaitingMcpResults.clear();
		for (const mcpCall of mcpCalls) {
			const result = resultById.get(mcpCall.callId)!;
			mcpCall.resolve({ content: result.content, isError: result.isError });
		}
		const detachedCalls = [...bridge.detachedMcpCalls.values()];
		bridge.detachedMcpCalls.clear();
		updateWorkingStatus(bridge);
		const followUpBlocks: AcpPromptBlock[] = [];
		for (const detached of detachedCalls) {
			const result = resultById.get(detached.callId)!;
			const status = result.isError ? "error" : "ok";
			const body = toolResultText(result) || (result.isError ? "Tool failed without output." : "Done.");
			followUpBlocks.push({
				type: "text",
				text: `[Follow-up result for detached Pi tool '${detached.piName}' (${detached.callId}, status=${status})]:\n${body}`,
			});
		}
		const steering = userMessagesToPromptBlocks(tail.steeringUsers, options);
		const deferredPrompt = bridge.deferredPromptBlocks ?? [];
		bridge.deferredPromptBlocks = undefined;
		const outgoingPrompt = guardPromptBlockSize([...deferredPrompt, ...followUpBlocks, ...steering]);
		const hasOpenInterruptions = hasOpenPromptInterruptions(bridge);
		if (outgoingPrompt.length > 0 && bridge.terminalOutcome?.kind !== "error" && !bridge.aborted) {
			let finalOutgoing = outgoingPrompt;
			if (streamOptions?.onPayload) {
				try {
					const rewritten = (await streamOptions.onPayload(
						{ sessionId: bridge.sessionId, prompt: outgoingPrompt },
						model,
					)) as { prompt?: AcpPromptBlock[] } | undefined;
					if (rewritten?.prompt) finalOutgoing = guardPromptBlockSize(rewritten.prompt);
				} catch (error) {
					const reason = errorMessage(error);
					clearBridge(bridge, { cancelReason: reason });
					writer.fail(bridge.aborted ? "aborted" : "error", bridge.aborted ? "Request was aborted" : reason);
					return true;
				}
			}
			if (bridge.aborted) {
				clearBridge(bridge);
				writer.fail("aborted", "Request was aborted");
				return true;
			}
			const shouldSteer = bridge.terminalOutcome === null;
			if (!shouldSteer || !hasOpenInterruptions) {
				if (bridge.terminalOutcome?.kind === "done") {
					bridge.warningFilter.flush((kind, text) => writer.append(kind, text));
					bridge.warningFilter = new WarningLineFilter(bridge.model.id);
					bridge.terminalOutcome = null;
				}
				log(`${shouldSteer ? "steering" : "follow-up"} prompt sid=${bridge.sessionId}`);
				sendPrompt(bridge, finalOutgoing, shouldSteer);
			} else {
				bridge.deferredPromptBlocks = finalOutgoing;
			}
		}
		if (bridge.autonomousWake) scheduleAutonomousQuiet(bridge);
		flushBufferedUpdates(bridge);
		armWatchdog(bridge);
		armSilenceStatus(bridge);
		const phase = await awaitBridgePhase(bridge);
		settlePhase(bridge, phase, writer, message, context);
		return true;
	};

	const resumeYieldedTurn = async (turn: Turn, steeringBlocks: AcpPromptBlock[]): Promise<boolean> => {
		const bridge = activeBridge;
		if (!bridge || !bridge.yieldedForSteer) return false;
		const { writer, message, context, model, streamOptions } = turn;
		if (steeringBlocks.length === 0 || bridge.model.id !== model.id) {
			abandonParkedTurn("Pi continued without steering a yielded Antigravity turn.");
			return false;
		}
		bridge.yieldedForSteer = false;
		bridge.pendingSteerYield = false;
		bridge.hasPendingSteerMessages = undefined;
		clearSteerYieldTimer(bridge);
		message.responseId = `${SESSION_RESPONSE_PREFIX}${bridge.sessionId}`;
		writer.ensureStarted();
		bridge.bufferChunksUntilSend = true;
		bridge.writer = writer;
		bridge.streamOptions = streamOptions;
		bridge.onRawUpdate = rawListener(turn);
		bridge.lastOutputAtMs = Date.now();
		bridge.activityObserved = observeActivity(bridge.transport);
		options.onActivitySession?.(bridge.sessionId);
		attachSignalToBridge(bridge, streamOptions?.signal);

		let finalBlocks = steeringBlocks;
		if (streamOptions?.onPayload) {
			try {
				const rewritten = (await streamOptions.onPayload(
					{ sessionId: bridge.sessionId, prompt: steeringBlocks },
					model,
				)) as { prompt?: AcpPromptBlock[] } | undefined;
				if (rewritten?.prompt) finalBlocks = guardPromptBlockSize(rewritten.prompt);
			} catch (error) {
				const reason = errorMessage(error);
				const aborted = bridge.aborted || streamOptions.signal?.aborted === true;
				clearBridge(bridge, { cancelReason: reason });
				writer.fail(aborted ? "aborted" : "error", aborted ? "Request was aborted" : reason);
				return true;
			}
		}
		if (bridge.aborted) {
			clearBridge(bridge);
			writer.fail("aborted", "Request was aborted");
			return true;
		}
		log(`steering yielded turn sid=${bridge.sessionId} blocks=${finalBlocks.length}`);
		sendPrompt(bridge, finalBlocks, true);
		bridge.bufferChunksUntilSend = false;
		flushBufferedUpdates(bridge);
		armWatchdog(bridge);
		armSilenceStatus(bridge);
		const phase = await awaitBridgePhase(bridge);
		settlePhase(bridge, phase, writer, message, context);
		return true;
	};

	const notifySteerInputQueued = (hasPendingMessages: () => boolean): void => {
		const bridge = activeBridge;
		if (!bridge || bridge.aborted || bridge.yieldedForSteer || !bridge.writer || bridge.writer.isSettled) return;
		bridge.pendingSteerYield = true;
		bridge.hasPendingSteerMessages = hasPendingMessages;
		if (bridge.phaseResolve) scheduleSteerYieldCheck(bridge);
	};

	const isYieldedForSteer = (): boolean => activeBridge?.yieldedForSteer === true;

	const startTurn = async (
		turn: Turn,
		transport: AcpTransport,
		sessionId: string,
		prompt: AcpPromptBlock[],
		meta?: { appliedModelId?: string; appliedThoughtLevel?: string },
	): Promise<void> => {
		const { writer, message, context, model, streamOptions } = turn;
		message.responseId = `${SESSION_RESPONSE_PREFIX}${sessionId}`;
		writer.ensureStarted();

		const bridge: ActiveBridge = {
			transport,
			sessionId,
			model,
			appliedModelId: meta?.appliedModelId,
			appliedThoughtLevel: meta?.appliedThoughtLevel,
			promptController: new AbortController(),
			promptGeneration: 0,
			writer,
			streamOptions,
			onRawUpdate: rawListener(turn),
			detachSignal: null,
			bufferedUpdates: [],
			pendingParks: [],
			awaitingResults: new Map(),
			pendingMcpParks: [],
			awaitingMcpResults: new Map(),
			detachedMcpCalls: new Map(),
			parkBatchTimer: null,
			watchdogTimer: null,
			watchdogElapsedMs: 0,
			watchdogStretchMs: 0,
			silenceStatusTimer: null,
			silenceElapsedMs: 0,
			showingSilenceStatus: false,
			retryStatus: null,
			logMonitor: null,
			activeDialogs: new Set(),
			phaseResolve: null,
			terminalOutcome: null,
			latestUsageUpdate: null,
			lastOutputAtMs: Date.now(),
			yieldedForSteer: false,
			pendingSteerYield: false,
			hasPendingSteerMessages: undefined,
			steerYieldTimer: null,
			bufferChunksUntilSend: false,
			stepCount: 1,
			aborted: false,
			activityObserved: observeActivity(transport),
			tools: new Map(),
			toolWaiters: new Map(),
			toolProgressListeners: new Map(),
			backgroundToolIds: new Set(),
			detachedToolIds: new Set(),
			backgroundNonToolKeys: new Set(),
			activeSubagentIds: new Set(),
			warningFilter: new WarningLineFilter(model.id),
		};
		activeBridge = bridge;
		options.onActivitySession?.(sessionId);
		transport.setUpdateListener(sessionId, (update, raw) => {
			if (activeBridge !== bridge) return;
			bridge.onRawUpdate?.(raw);
			routeUpdate(bridge, update);
			if (!bridge.activityObserved && !sessions.isTemporary(sessionId)) {
				options.onTraceUpdate?.(sessionId, raw);
				options.onActivityUpdate?.(sessionId, raw);
				forwardSessionTitle(sessionId, update);
			}
		});
		attachSignalToBridge(bridge, streamOptions?.signal);
		const phasePromise = awaitBridgePhase(bridge);
		sendPrompt(bridge, prompt, false);
		const phase = await phasePromise;
		settlePhase(bridge, phase, writer, message, context);
	};

	const pendingAutonomousWakeIsCurrent = (wake: PendingAutonomousWake): boolean =>
		activityObserver?.transport === wake.transport &&
		sessions.isBound(wake.sessionId);

	const hasPendingAutonomousWake = (): boolean => {
		const wake = pendingAutonomousWake;
		if (!wake) return false;
		if (!pendingAutonomousWakeIsCurrent(wake)) {
			clearPendingAutonomousWake();
			return false;
		}
		return activeBridge === null;
	};

	const attachAutonomousWake = async (turn: Turn): Promise<boolean> => {
		for (;;) {
			const pending = pendingAutonomousWake;
			if (!pending || activeBridge) return false;
			if (!pendingAutonomousWakeIsCurrent(pending)) {
				clearPendingAutonomousWake();
				return false;
			}
			if (!options.waitForBoundInternalOperation) break;
			await options.waitForBoundInternalOperation();
			const afterWait = pendingAutonomousWake;
			if (!afterWait || activeBridge) return false;
			if (afterWait !== pending) continue;
			if (!pendingAutonomousWakeIsCurrent(afterWait)) {
				clearPendingAutonomousWake();
				return false;
			}
			break;
		}
		const wake = pendingAutonomousWake;
		if (!wake || activeBridge) return false;
		if (!pendingAutonomousWakeIsCurrent(wake)) {
			clearPendingAutonomousWake();
			return false;
		}
		pendingAutonomousWake = null;
		clearPendingAutonomousWakeTimer(wake);

		const { writer, message, context, model, streamOptions } = turn;
		message.responseId = `${SESSION_RESPONSE_PREFIX}${wake.sessionId}`;
		writer.ensureStarted();

		const membership =
			observedBackgroundMembership?.sessionId === wake.sessionId ? observedBackgroundMembership : undefined;
		const backgroundToolIds = new Set(membership?.toolIds ?? []);
		for (const id of persistentBackgroundToolIdsFor(wake.sessionId, wake.transport)) backgroundToolIds.add(id);
		const bridge: ActiveBridge = {
			transport: wake.transport,
			sessionId: wake.sessionId,
			model,
			promptController: new AbortController(),
			promptGeneration: 0,
			writer,
			streamOptions,
			onRawUpdate: rawListener(turn),
			detachSignal: null,
			bufferedUpdates: [],
			pendingParks: wake.pendingParks,
			awaitingResults: new Map(),
			pendingMcpParks: [],
			awaitingMcpResults: new Map(),
			detachedMcpCalls: new Map(),
			parkBatchTimer: null,
			watchdogTimer: null,
			watchdogElapsedMs: 0,
			watchdogStretchMs: 0,
			silenceStatusTimer: null,
			silenceElapsedMs: 0,
			showingSilenceStatus: false,
			retryStatus: null,
			logMonitor: null,
			activeDialogs: new Set(),
			phaseResolve: null,
			terminalOutcome: null,
			latestUsageUpdate: null,
			lastOutputAtMs: Date.now(),
			yieldedForSteer: false,
			pendingSteerYield: false,
			hasPendingSteerMessages: undefined,
			steerYieldTimer: null,
			bufferChunksUntilSend: false,
			stepCount: 1,
			aborted: false,
			activityObserved: observeActivity(wake.transport),
			tools: new Map(),
			toolWaiters: new Map(),
			toolProgressListeners: new Map(),
			backgroundToolIds,
			detachedToolIds: new Set(),
			backgroundNonToolKeys: new Set(membership?.nonToolKeys ?? []),
			activeSubagentIds: new Set(),
			warningFilter: new WarningLineFilter(model.id),
			autonomousWake: true,
			autonomousQuietTimer: null,
			autonomousQuietCompletion: false,
		};
		wake.pendingParks = [];
		activeBridge = bridge;
		options.onActivitySession?.(wake.sessionId);
		wake.transport.setUpdateListener(wake.sessionId, (update, raw) => {
			if (activeBridge !== bridge) return;
			bridge.onRawUpdate?.(raw);
			routeUpdate(bridge, update);
			if (!bridge.activityObserved && !sessions.isTemporary(wake.sessionId)) {
				options.onTraceUpdate?.(wake.sessionId, raw);
				options.onActivityUpdate?.(wake.sessionId, raw);
				forwardSessionTitle(wake.sessionId, update);
			}
		});
		attachSignalToBridge(bridge, streamOptions?.signal);
		for (const entry of wake.bufferedUpdates) {
			if (bridge.aborted || activeBridge !== bridge) break;
			if (entry.update) routeUpdate(bridge, entry.update);
		}
		wake.bufferedUpdates = [];
		const phasePromise = awaitBridgePhase(bridge);
		scheduleAutonomousQuiet(bridge);
		const phase = await phasePromise;
		settlePhase(bridge, phase, writer, message, context);
		return true;
	};

	const runApprovedTool = async (
		toolCallId: string,
		signal: AbortSignal | undefined,
		onUpdate?: (partial: ApprovedToolResult) => void,
	): Promise<ApprovedToolResult> => {
		const bridge = activeBridge;
		const park = bridge?.awaitingResults.get(toolCallId);
		if (!bridge || !park || park.answered) {
			return { text: "Agy is no longer waiting for this tool call.", isError: true };
		}
		if (signal?.aborted) {
			park.answer(deny("Aborted before Agy ran this tool call."));
			return { text: "Aborted while Agy ran this tool call.", isError: true };
		}
		park.answer({ decision: "auto_approve" });
		// Subagent outputs require opt-in `PostToolUse` hook registration + `rootConversationId` (`agy >= 1.5.22`).
		if (park.subagent && (!options.captureSubagentToolOutput || !park.call.rootConversationId)) {
			return { text: "Approved. Pi cannot see the output of Agy subagent tool calls.", isError: false };
		}
		if (bridge.autonomousWake && park.call.toolCallId === undefined) {
			return {
				text: "Approved. Antigravity will run this tool call, but Pi cannot observe its result because the hook did not include a tool call ID.",
				isError: false,
			};
		}
		const lookup = (ref: TaskReference) => park.subagent ? undefined : options.getTaskObservation?.(bridge.sessionId, ref);
		const render = (update: ToolUpdate | undefined) => renderToolUpdate(update, park.call, taskId => lookup({ taskId }));
		const detached = () => renderBackgroundDetachedResult(
			bridge.tools.get(toolCallId), park.call, park.call.toolCallId ? lookup({ toolCallId }) : undefined,
		);
		const tool = bridge.tools.get(toolCallId);
		if (tool && isTerminalTool(tool)) return render(tool);
		if (bridge.detachedToolIds.has(toolCallId) || isExplicitBackgroundTool(bridge, toolCallId)) {
			detachTool(bridge, toolCallId);
			return detached();
		}
		if (onUpdate) {
			let set = bridge.toolProgressListeners.get(toolCallId);
			if (!set) {
				set = new Set();
				bridge.toolProgressListeners.set(toolCallId, set);
			}
			set.add(onUpdate);
		}
		const updatePromise = new Promise<ToolUpdate | undefined | typeof DETACHED_TOOL>((resolvePromise) => {
			const waiters = bridge.toolWaiters.get(toolCallId) ?? [];
			const onAbort = () => resolvePromise(undefined);
			if (signal?.aborted) {
				resolvePromise(undefined);
				return;
			}
			signal?.addEventListener("abort", onAbort, { once: true });
			waiters.push((value) => {
				signal?.removeEventListener("abort", onAbort);
				resolvePromise(value);
			});
			bridge.toolWaiters.set(toolCallId, waiters);
		});
		if (onUpdate && tool) {
			try {
				onUpdate(renderToolUpdate(tool));
			} catch (error) {
				log(`tool progress callback failed: ${errorMessage(error)}`);
			}
		}
		const update = await updatePromise;
		if (onUpdate) {
			const set = bridge.toolProgressListeners.get(toolCallId);
			set?.delete(onUpdate);
			if (set && set.size === 0) bridge.toolProgressListeners.delete(toolCallId);
		}
		if (signal?.aborted) return { text: "Aborted while Agy ran this tool call.", isError: true };
		if (update === DETACHED_TOOL) return detached();
		if (update?.status?.trim().toLowerCase() === "cancelled" || update?.status?.trim().toLowerCase() === "canceled") {
			return { text: "Antigravity cancelled this tool call.", isError: true };
		}
		return render(update);
	};

	const steerActiveTurn = async (prompt: AcpPromptBlock[]): Promise<boolean> => {
		const bridge = activeBridge;
		if (!bridge || bridge.aborted || prompt.length === 0) return false;
		if (bridge.pendingParks.length > 0 || bridge.awaitingResults.size > 0) return false;
		if (bridge.pendingMcpParks.length > 0 || bridge.awaitingMcpResults.size > 0) return false;
		if (bridge.activeDialogs.size > 0) return false;
		log(`mid-turn steer sid=${bridge.sessionId} blocks=${prompt.length}`);
		sendPrompt(bridge, prompt, true);
		return true;
	};

	return {
		gate,
		allowPiGatePermission,
		handleAgyPermission,
		handleElicitation,
		ensureMcpServers,
		resumeParkedTurn,
		resumeYieldedTurn,
		notifySteerInputQueued,
		isYieldedForSteer,
		hasPendingAutonomousWake,
		attachAutonomousWake,
		startTurn,
		steerActiveTurn,
		abandonParkedTurn,
		runApprovedTool,
		async dispose(): Promise<void> {
			clearPendingAutonomousWake();
			clearActivityObserver();
			mcpServer?.setParkHandler(undefined);
			await mcpServer?.stop();
			mcpServer = null;
			await gate.stop();
		},
	};
}
