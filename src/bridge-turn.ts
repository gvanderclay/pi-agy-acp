import type { Api, AssistantMessage, Model, StreamOptions, Tool, TranscriptContext } from "@earendil-works/pi-ai";
import { estimateTokens } from "@earendil-works/pi-coding-agent";
import type { AcpMcpServerHttp, AcpTransport } from "./acp-client.ts";
import type { AcpElicitationRequest, AcpElicitationResponse, AcpPermissionRequest, AcpPromptBlock, AcpPromptResult, AcpSessionUpdate } from "./acp-wire.ts";
import { approvalToolCall, renderToolUpdate, toolResultText, type ApprovedToolResult, type ToolUpdate } from "./approval.ts";
import { selectMcpTools } from "./config.ts";
import { blankAcpTurnError, terminalAcpError, WarningLineFilter } from "./errors.ts";
import { GateServer, type GateRequest, type HookDecision, type HookToolCall } from "./hook-gate.ts";
import {
	isOwnMcpToolName,
	MCP_SERVER_NAME,
	MCP_TOKEN_HEADER,
	McpBridgeServer,
	type ParkedMcpCall,
} from "./mcp-server.ts";
import { normalizeTurnUsage } from "./models.ts";
import { extractPostAssistantTail, userMessagesToPromptBlocks } from "./prompt.ts";
import { SESSION_RESPONSE_PREFIX, type SessionManager } from "./session-manager.ts";
import { errorMessage, finishFromStopReason, type MessageWriter } from "./stream-writer.ts";
import { projectPiTools } from "./tools.ts";

const DEFAULT_PARK_BATCH_MS = 10;
/** Below the hook's one-hour timeout, so Agy gets Pi's reason instead of a hook timeout. */
const DEFAULT_HOOK_DEADLINE_MS = 55 * 60_000;
const DEFAULT_WATCHDOG_IDLE_MS = 180_000;

export interface TurnBridgeOptions {
	forwardSlashCommands?: boolean;
	canRequestPiApproval?: () => boolean;
	parkBatchMs?: number;
	hookDeadlineMs?: number;
	watchdogIdleMs?: number;
	isBusy?: () => boolean;
	log?: (message: string) => void;
	/** Optional glob patterns of Pi tools to project to Agy over MCP (empty by default). */
	mcpToolPatterns?: readonly string[];
	/** Returns active Pi tools eligible for selective MCP projection. */
	getAvailableTools?: () => readonly Tool[];
	mcpPreDetachMs?: number;
	mcpProgressIntervalMs?: number;
	mcpServer?: McpBridgeServer;
	/** Handles Agy's `session/request_permission` prompts when `permissions === "agy"`. */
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
	/** Binds activity display to the Agy session of the active Pi branch. */
	onActivitySession?: (sessionId: string) => void;
	/** Clears activity display when a turn fails, is abandoned, or is no longer observable. */
	onActivityClear?: (sessionId?: string) => void;
	/** Receives the bound session's title from ACP `session_info_update`. */
	onSessionTitle?: (title: string) => void;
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

type PhaseEnd =
	| { kind: "parked"; hooks: ParkedHook[]; mcpCalls: ParkedMcpCall[] }
	| { kind: "done"; result: AcpPromptResult }
	| { kind: "error"; error: Error }
	| { kind: "aborted" };

interface ActiveBridge {
	transport: AcpTransport;
	sessionId: string;
	model: Model<Api>;
	promptController: AbortController;
	/** Bumped by a steering prompt; Agy resolves the earlier prompt at once. */
	promptGeneration: number;
	formController?: AbortController;
	writer: MessageWriter | null;
	onRawUpdate?: (params: unknown) => void;
	detachSignal: (() => void) | null;
	bufferedUpdates: AcpSessionUpdate[];
	pendingParks: ParkedHook[];
	awaitingResults: Map<string, ParkedHook>;
	pendingMcpParks: ParkedMcpCall[];
	awaitingMcpResults: Map<string, ParkedMcpCall>;
	parkBatchTimer: NodeJS.Timeout | null;
	watchdogTimer: NodeJS.Timeout | null;
	activePermissions: number;
	activeElicitations: number;
	phaseResolve: ((end: PhaseEnd) => void) | null;
	terminalOutcome: { kind: "done"; result: AcpPromptResult } | { kind: "error"; error: Error } | null;
	latestUsageUpdate: Extract<AcpSessionUpdate, { type: "usage_update" }> | null;
	messageId?: string;
	stepCount: number;
	aborted: boolean;
	activityObserved: boolean;
	tools: Map<string, ToolUpdate>;
	toolWaiters: Map<string, Array<(update: ToolUpdate | undefined) => void>>;
	warningFilter: WarningLineFilter;
}

/** Pi's own transcript size, so Pi's context meter and compaction ignore Agy's separate history. */
function piTranscriptTokens(context: TranscriptContext, message: AssistantMessage): number {
	let total = estimateTokens(message);
	for (const entry of context.messages) if (entry.role !== "system") total += estimateTokens(entry);
	return total;
}

/** ACP tool_call_update frames omit unchanged fields; the wire parser represents those as undefined. */
export function mergeToolUpdate(previous: ToolUpdate | undefined, update: ToolUpdate): ToolUpdate {
	if (!previous) return update;
	return { ...previous, ...Object.fromEntries(Object.entries(update).filter(([, value]) => value !== undefined)) };
}

export type TurnBridge = ReturnType<typeof createTurnBridge>;

export function createTurnBridge(options: TurnBridgeOptions, sessions: SessionManager) {
	const log = options.log ?? (() => {});
	const parkBatchMs = options.parkBatchMs ?? DEFAULT_PARK_BATCH_MS;
	const hookDeadlineMs = options.hookDeadlineMs ?? DEFAULT_HOOK_DEADLINE_MS;
	const watchdogIdleMs = options.watchdogIdleMs ?? DEFAULT_WATCHDOG_IDLE_MS;
	const mcpPatterns = options.mcpToolPatterns ?? [];
	let activeBridge: ActiveBridge | null = null;
	let mcpServer: McpBridgeServer | null = options.mcpServer ?? null;
	let hookSeq = 0;
	/** Agy tool calls Pi approved; Agy's own permission prompt for them is answered with allow. */
	const approvedToolCalls = new Set<string>();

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

	const observeActivity = (transport: AcpTransport): boolean => {
		if (activityObserver?.transport === transport) return true;
		if (activityObserver) clearActivityObserver();
		if ((!options.onActivityUpdate && !options.onSessionTitle) || !transport.observeSessionUpdates) return false;
		const observation: ActivityObservation = { transport };
		activityObserver = observation;
		try {
			observation.dispose = transport.observeSessionUpdates(
				(sessionId, update, raw) => {
					if (activityObserver !== observation || sessions.isTemporary(sessionId)) return;
					options.onActivityUpdate?.(sessionId, raw);
					forwardSessionTitle(sessionId, update);
				},
				() => {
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

	const allowPiGatePermission = (toolCallId: string | undefined) =>
		toolCallId !== undefined && approvedToolCalls.has(toolCallId);
	const handleAgyPermission = async (request: AcpPermissionRequest): Promise<boolean | string> => {
		if (request.sessionId !== undefined && sessions.isTemporary(request.sessionId)) return false;
		const current = activeBridge;
		if (!current || (request.sessionId && request.sessionId !== current.sessionId)) return false;
		if (!options.onPermissionRequest) return false;
		current.activePermissions += 1;
		try {
			return await options.onPermissionRequest(request, current.promptController.signal);
		} finally {
			current.activePermissions = Math.max(0, current.activePermissions - 1);
			armWatchdog(current);
		}
	};

	const handleElicitation = async (transport: AcpTransport, request: AcpElicitationRequest): Promise<AcpElicitationResponse> => {
		const current = activeBridge;
		const signal = current?.formController?.signal;
		if (!current || current.transport !== transport || !signal || signal.aborted ||
			(request.sessionId !== undefined && (request.sessionId !== current.sessionId || sessions.isTemporary(request.sessionId))) ||
			!options.onElicitationRequest) return { action: "cancel" };
		current.activeElicitations += 1;
		try {
			const response = await options.onElicitationRequest(request, signal);
			return signal.aborted || activeBridge !== current ? { action: "cancel" } : response;
		} finally {
			current.activeElicitations = Math.max(0, current.activeElicitations - 1);
			armWatchdog(current);
		}
	};

	const deny = (reason: string): HookDecision => ({ decision: "deny", reason });

	const onGateRequest = ({ call, closed }: GateRequest): Promise<HookDecision> => {
		if (call.conversationId !== undefined && sessions.isTemporary(call.conversationId)) {
			log(`hook ${call.toolName} denied: side request`);
			return Promise.resolve(deny("Tools are not available for this request."));
		}
		const bridge = activeBridge;
		if (!bridge || bridge.aborted) {
			log(`hook ${call.toolName} denied: no Pi turn running`);
			return Promise.resolve(deny("No Pi turn is running, so Pi cannot approve this tool call."));
		}
		if (mcpServer && isOwnMcpToolName(call.toolName)) {
			log(`hook ${call.toolName} -> auto_approve (own MCP tool)`);
			return Promise.resolve({ decision: "auto_approve" });
		}
		if (options.canRequestPiApproval?.() === false) {
			return Promise.resolve(deny("No Pi permission handler is ready for this headless session."));
		}
		return new Promise<HookDecision>((resolvePromise) => {
			const park: ParkedHook = {
				id: call.toolCallId ?? `agy-hook-${++hookSeq}`,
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
			});
			bridge.pendingParks.push(park);
			if (!bridge.parkBatchTimer) {
				bridge.parkBatchTimer = setTimeout(() => flushPendingParks(bridge), parkBatchMs);
				bridge.parkBatchTimer.unref();
			}
		});
	};

	const gate = new GateServer(onGateRequest);

	const onMcpPark = (call: ParkedMcpCall): boolean => {
		const bridge = activeBridge;
		if (!bridge || bridge.aborted) {
			log(`mcp ${call.piName} rejected: no Pi turn running`);
			return false;
		}
		log(`mcp park ${call.piName} ${call.callId}`);
		bridge.pendingMcpParks.push(call);
		if (!bridge.parkBatchTimer) {
			bridge.parkBatchTimer = setTimeout(() => flushPendingParks(bridge), parkBatchMs);
			bridge.parkBatchTimer.unref();
		}
		return true;
	};

	const onMcpCancel = (callId: string): void => {
		const bridge = activeBridge;
		if (!bridge) return;
		bridge.pendingMcpParks = bridge.pendingMcpParks.filter((call) => call.callId !== callId);
		bridge.awaitingMcpResults.delete(callId);
	};

	const ensureMcpServers = async (): Promise<AcpMcpServerHttp[]> => {
		if (mcpPatterns.length === 0) return [];
		const selected = selectMcpTools(options.getAvailableTools?.() ?? [], mcpPatterns);
		const projected = projectPiTools(selected);
		if (projected.length === 0 && !mcpServer) return [];
		mcpServer ??= new McpBridgeServer({
			preDetachMs: options.mcpPreDetachMs,
			progressIntervalMs: options.mcpProgressIntervalMs,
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
	};

	const clearWatchdog = (bridge: ActiveBridge): void => {
		if (bridge.watchdogTimer) {
			clearTimeout(bridge.watchdogTimer);
			bridge.watchdogTimer = null;
		}
	};

	const isWatchdogPaused = (bridge: ActiveBridge): boolean =>
		bridge.pendingParks.length > 0 ||
		bridge.awaitingResults.size > 0 ||
		bridge.pendingMcpParks.length > 0 ||
		bridge.awaitingMcpResults.size > 0 ||
		bridge.activePermissions > 0 ||
		bridge.activeElicitations > 0 ||
		options.isBusy?.() === true;

	const armWatchdog = (bridge: ActiveBridge): void => {
		clearWatchdog(bridge);
		if (watchdogIdleMs <= 0 || bridge.aborted || activeBridge !== bridge) return;
		bridge.watchdogTimer = setTimeout(() => {
			bridge.watchdogTimer = null;
			if (bridge.aborted || activeBridge !== bridge) return;
			if (isWatchdogPaused(bridge)) {
				armWatchdog(bridge);
				return;
			}
			const seconds = Math.max(1, Math.round(watchdogIdleMs / 1_000));
			failBridgeRateLimit(bridge, `Antigravity stalled with no output for ${seconds}s.`);
		}, watchdogIdleMs);
		bridge.watchdogTimer.unref();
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
			bridge.promptController.abort();
		}

		if (activeBridge === bridge) {
			activeBridge = null;
			approvedToolCalls.clear();
			bridge.transport.setUpdateListener(bridge.sessionId, undefined);
			if (!keepActivity || !bridge.activityObserved) clearActivityObserver(bridge.sessionId);
			sessions.scheduleIdleRelease();
		}
	};

	const abandonParkedTurn = (reason?: string): void => {
		if (!activeBridge) {
			// A bare agent_end leaves healthy post-turn activity observable.
			if (reason !== undefined) clearActivityObserver();
			return;
		}
		const bridge = activeBridge;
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

	const routeUpdate = (bridge: ActiveBridge, update: AcpSessionUpdate): void => {
		armWatchdog(bridge);
		if (update.type === "usage_update") {
			bridge.latestUsageUpdate = { ...update, turnUsage: update.turnUsage ?? bridge.latestUsageUpdate?.turnUsage };
			return;
		}
		if (update.type === "tool_call" || update.type === "tool_call_update") {
			const tool = mergeToolUpdate(bridge.tools.get(update.toolCallId), update);
			bridge.tools.set(update.toolCallId, tool);
			if (tool.status !== "completed" && tool.status !== "failed") return;
			const waiters = bridge.toolWaiters.get(update.toolCallId);
			bridge.toolWaiters.delete(update.toolCallId);
			for (const wake of waiters ?? []) wake(tool);
			return;
		}
		if (update.type !== "agent_message_chunk" && update.type !== "agent_thought_chunk") return;
		if (update.messageId) bridge.messageId = update.messageId;
		if (!bridge.writer || bridge.writer.isSettled) {
			bridge.bufferedUpdates.push(update);
			return;
		}
		const writer = bridge.writer;
		const kind = update.type === "agent_message_chunk" ? "text" : "thinking";
		const quotaError = bridge.warningFilter.push(kind, update.text, (streamKind, text) => writer.append(streamKind, text));
		if (quotaError) failBridgeRateLimit(bridge, quotaError);
	};

	const flushBufferedUpdates = (bridge: ActiveBridge): void => {
		if (!bridge.writer || bridge.bufferedUpdates.length === 0) return;
		const queued = bridge.bufferedUpdates;
		bridge.bufferedUpdates = [];
		for (const update of queued) routeUpdate(bridge, update);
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
		});
	};

	const sendPrompt = (bridge: ActiveBridge, prompt: AcpPromptBlock[], steer: boolean): void => {
		const generation = ++bridge.promptGeneration;
		armWatchdog(bridge);
		bridge.formController?.abort();
		const formController = new AbortController();
		bridge.formController = formController;
		void bridge.transport
			.prompt({ sessionId: bridge.sessionId, prompt, signal: bridge.promptController.signal, steer })
			.then(
				(result): PhaseEnd => {
					log(`raw ACP usage sid=${bridge.sessionId}: ${JSON.stringify(result.usage ?? null)}`);
					return { kind: "done", result };
				},
				(error: unknown): PhaseEnd => ({ kind: "error", error: error instanceof Error ? error : new Error(String(error)) }),
			)
			.then((outcome) => {
				formController.abort();
				if (bridge.aborted || generation !== bridge.promptGeneration || outcome.kind === "parked" || outcome.kind === "aborted") return;
				releaseToolWaiters(bridge);
				const resolve = bridge.phaseResolve;
				bridge.phaseResolve = null;
				if (resolve) resolve(outcome);
				else bridge.terminalOutcome = outcome;
			});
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
		message.usage.totalTokens = piTranscriptTokens(context, message);

		if (phase.kind === "parked") {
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
			clearBridge(bridge);
			writer.fail("aborted", "Request was aborted");
			return;
		}
		if (phase.kind === "error") {
			const reason = errorMessage(phase.error);
			clearBridge(bridge, { cancelReason: reason });
			writer.fail("error", reason);
			return;
		}

		const { result } = phase;
		const heldQuotaError = bridge.warningFilter.finish((kind, text) => writer.append(kind, text));
		const usage = result.turnUsage ?? bridge.latestUsageUpdate?.turnUsage ?? result.usage;
		message.usage = normalizeTurnUsage(bridge.model, usage, bridge.latestUsageUpdate);
		message.usage.totalTokens = piTranscriptTokens(context, message);
		const terminalError = heldQuotaError ?? terminalAcpError(message, result) ?? blankAcpTurnError(message, result, bridge.stepCount);
		const keepActivity = !terminalError && result.stopReason !== "cancelled" && result.stopReason !== "refusal";
		clearBridge(bridge, { keepActivity });
		if (terminalError) {
			writer.fail("error", terminalError);
			return;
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
		if (!bridge) return false;
		const { writer, message, context, model, streamOptions } = turn;
		const tail = extractPostAssistantTail(context.messages);
		const resultById = new Map((tail?.toolResults ?? []).map((result) => [result.toolCallId, result]));
		if (
			(bridge.awaitingResults.size === 0 && bridge.awaitingMcpResults.size === 0) ||
			!tail ||
			bridge.model.id !== model.id ||
			![...bridge.awaitingResults.keys()].every((id) => resultById.has(id)) ||
			![...bridge.awaitingMcpResults.keys()].every((id) => resultById.has(id))
		) {
			abandonParkedTurn("Pi transcript changed before deciding on this tool call.");
			return false;
		}
		message.responseId = `${SESSION_RESPONSE_PREFIX}${bridge.sessionId}`;
		writer.ensureStarted();
		bridge.writer = writer;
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
		const steering = userMessagesToPromptBlocks(tail.steeringUsers, options);
		if (steering.length > 0) {
			log(`steering prompt sid=${bridge.sessionId}`);
			sendPrompt(bridge, steering, true);
		}
		flushBufferedUpdates(bridge);
		armWatchdog(bridge);
		const phase = await awaitBridgePhase(bridge);
		settlePhase(bridge, phase, writer, message, context);
		return true;
	};

	const startTurn = async (turn: Turn, transport: AcpTransport, sessionId: string, prompt: AcpPromptBlock[]): Promise<void> => {
		const { writer, message, context, model, streamOptions } = turn;
		message.responseId = `${SESSION_RESPONSE_PREFIX}${sessionId}`;
		writer.ensureStarted();

		const bridge: ActiveBridge = {
			transport,
			sessionId,
			model,
			promptController: new AbortController(),
			promptGeneration: 0,
			writer,
			onRawUpdate: rawListener(turn),
			detachSignal: null,
			bufferedUpdates: [],
			pendingParks: [],
			awaitingResults: new Map(),
			pendingMcpParks: [],
			awaitingMcpResults: new Map(),
			parkBatchTimer: null,
			watchdogTimer: null,
			activePermissions: 0,
			activeElicitations: 0,
			phaseResolve: null,
			terminalOutcome: null,
			latestUsageUpdate: null,
			stepCount: 1,
			aborted: false,
			activityObserved: observeActivity(transport),
			tools: new Map(),
			toolWaiters: new Map(),
			warningFilter: new WarningLineFilter(),
		};
		activeBridge = bridge;
		options.onActivitySession?.(sessionId);
		transport.setUpdateListener(sessionId, (update, raw) => {
			if (activeBridge !== bridge) return;
			bridge.onRawUpdate?.(raw);
			routeUpdate(bridge, update);
			if (!bridge.activityObserved && !sessions.isTemporary(sessionId)) {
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

	const runApprovedTool = async (toolCallId: string, signal: AbortSignal | undefined): Promise<ApprovedToolResult> => {
		const bridge = activeBridge;
		const park = bridge?.awaitingResults.get(toolCallId);
		if (!bridge || !park || park.answered) {
			return { text: "Agy is no longer waiting for this tool call.", isError: true };
		}
		park.answer({ decision: "auto_approve" });
		if (park.subagent) return { text: "Approved. Pi cannot see the output of Agy subagent tool calls.", isError: false };
		const tool = bridge.tools.get(toolCallId);
		if (tool?.status === "completed" || tool?.status === "failed") return renderToolUpdate(tool);
		const update = await new Promise<ToolUpdate | undefined>((resolvePromise) => {
			const waiters = bridge.toolWaiters.get(toolCallId) ?? [];
			const onAbort = () => resolvePromise(undefined);
			signal?.addEventListener("abort", onAbort, { once: true });
			waiters.push((value) => {
				signal?.removeEventListener("abort", onAbort);
				resolvePromise(value);
			});
			bridge.toolWaiters.set(toolCallId, waiters);
		});
		if (signal?.aborted) return { text: "Aborted while Agy ran this tool call.", isError: true };
		return renderToolUpdate(update);
	};

	return {
		gate,
		allowPiGatePermission,
		handleAgyPermission,
		handleElicitation,
		ensureMcpServers,
		resumeParkedTurn,
		startTurn,
		abandonParkedTurn,
		runApprovedTool,
		async dispose(): Promise<void> {
			clearActivityObserver();
			mcpServer?.setParkHandler(undefined);
			await mcpServer?.stop();
			mcpServer = null;
			await gate.stop();
		},
	};
}
