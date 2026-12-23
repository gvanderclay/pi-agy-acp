/**
 * Pi `Provider` (`agy-native`) that runs the stock Antigravity agent (`agy acp`).
 *
 * Agy keeps its own prompt, tools and history. Each Agy tool call reaches Pi
 * through the `pi-gate` hook (see `hook-gate.ts`) and is shown to Pi as an
 * approval tool call, so Pi's permission system decides whether it runs.
 */

import {
	createAssistantMessageEventStream,
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	type Model,
	type Provider,
	type SimpleStreamOptions,
	type StreamOptions,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { AgyAcpClient, resolveAgyBinary, type AcpTransport } from "./acp-client.ts";
import {
	isRecord,
	type AcpAgentInfo,
	type AcpAvailableCommand,
	type AcpPromptBlock,
	type AcpSessionSummary,
	type AcpTierInfo,
} from "./acp-wire.ts";
import { forwardable, type ApprovedToolResult } from "./approval.ts";
import { createTurnBridge, type TurnBridgeOptions } from "./bridge-turn.ts";
import { DEFAULT_SYSTEM_PROMPT_SECTIONS, type AgyMode, type AgyPermissionsMode } from "./config.ts";
import { buildCrossProviderHandoff } from "./handoff.ts";
import { GATE_URL_ENV, installHook, type GateServer } from "./hook-gate.ts";
import { pruneDeadAgyLogFiles } from "./log-monitor.ts";
import { AGY_API, AGY_PROVIDER_ID, createModelCatalog } from "./models.ts";
import { userMessagesToPromptBlocks } from "./prompt.ts";
import { SessionManager, type LoadedSessionReplay, type SessionManagerOptions } from "./session-manager.ts";
import { isSideRequestReentry, runSideRequest, type SideRequestOptions } from "./side-requests.ts";
import { createMessageWriter, errorMessage, newAssistantMessage } from "./stream-writer.ts";
import { latestAgyTurnMark, validateTurnContinuity } from "./tos-policy.ts";

export {
	AGY_COMMAND_TOOL, AGY_EDIT_TOOL, AGY_WRITE_TOOL, AGY_SEARCH_TOOL, AGY_SUBAGENT_TOOL, AGY_MESSAGE_TOOL,
	AGY_TASK_TOOL, AGY_OTHER_TOOL, AGY_TOOL_NAMES, approvalToolCall, type ApprovedToolResult,
} from "./approval.ts";
export {
	AGY_API, AGY_PROVIDER_ID, BASELINE_MODELS, modelsFromSessionConfig, normalizeTurnUsage, resolveAgyModelValue,
} from "./models.ts";
export { agyTurnMark, type AgyTurnMark, type SessionView } from "./session-manager.ts";

export interface SessionSyncContext {
	piSessionId: string;
	cwd: string;
}

export interface AgyNativeProviderOptions extends SessionManagerOptions, TurnBridgeOptions, SideRequestOptions {
	cacheDir: string;
	binaryPath?: string;
	processPerSession?: boolean;
	contextWindow?: number;
	forwardSlashCommands?: boolean;
	notify?: (message: string) => void;
	/** Permission engine for Agy's built-in tools: Pi's `pi-gate` ("pi", default) or Agy's native engine ("agy"). */
	permissions?: AgyPermissionsMode;
	/** Pass `--sandbox` to `agy acp` to run terminal commands inside Agy's OS sandbox. */
	sandbox?: boolean;
	/** Additional workspace directories passed to `agy acp --add-dir` (trusted global config only). */
	additionalDirs?: readonly string[];
	/** Test seams. */
	createTransport?: (env: Record<string, string>, onPermissionRequest: (toolCallId: string | undefined) => boolean) => AcpTransport;
	installGate?: () => void;
	uninstallGate?: () => void;
	checkAvailable?: () => boolean;
}

/**
 * The parts of Pi's system prompt that tell this session its role: configured
 * named sections (by default Squire's `squire_delegate_task`, optionally also
 * `squire_parent_delegation`, etc.) and `--append-system-prompt`. The rest
 * describes Pi's built-in file/shell harness, which Agy does not use.
 */
export function agyRoleInstructions(
	options: { appendSystemPrompt?: string; sections?: Record<string, string> },
	sectionNames: readonly string[] = DEFAULT_SYSTEM_PROMPT_SECTIONS,
): string | undefined {
	const seen = new Set<string>();
	const parts: string[] = [];
	for (const name of sectionNames) {
		if (seen.has(name)) continue;
		seen.add(name);
		const text = options.sections?.[name]?.trim();
		if (text) parts.push(text);
	}
	const appended = options.appendSystemPrompt?.trim();
	if (appended) parts.push(appended);
	return parts.length > 0 ? parts.join("\n\n") : undefined;
}

export interface AgyNativeProviderHandle {
	provider: Provider<typeof AGY_API> & { getDefaultModelId?: () => string | undefined };
	gate: GateServer;
	syncSession(ctx: SessionSyncContext): void;
	reconcileBoundSession(): void;
	expectLiveRequest(signal: AbortSignal | undefined): void;
	/** Lets the Agy tool call behind a Pi approval tool call run, and returns its output. */
	runApprovedTool(
		toolCallId: string,
		signal: AbortSignal | undefined,
		onUpdate?: (partial: ApprovedToolResult) => void,
	): Promise<ApprovedToolResult>;
	steerActiveTurn(prompt: AcpPromptBlock[]): Promise<boolean>;
	abandonParkedTurn(reason?: string): void;
	isTurnActive(): boolean;
	getSessionStatus(): {
		sessionId?: string;
		mode?: string;
		configuredMode?: AgyMode;
		binaryUpdated?: boolean;
		tier?: AcpTierInfo;
	};
	setMode(mode: AgyMode, signal?: AbortSignal, persist?: boolean): Promise<{ sessionId?: string; mode: string }>;
	setDefaultMode?(mode: AgyMode): void;
	restart(): Promise<void>;
	listSessions(options: { cwd: string; signal?: AbortSignal }): Promise<AcpSessionSummary[]>;
	loadSession(sessionId: string, options: { cwd: string; signal?: AbortSignal }): Promise<LoadedSessionReplay>;
	probeAgentInfo(signal?: AbortSignal): Promise<AcpAgentInfo>;
	probeAuth(signal?: AbortSignal): Promise<void>;
	queryUsage(signal?: AbortSignal): Promise<{ text: string; sessionId?: string } | undefined>;
	queryBoundUsage(signal?: AbortSignal): Promise<{ text: string; sessionId: string } | undefined>;
	availableCommands(signal?: AbortSignal): Promise<readonly AcpAvailableCommand[]>;
	getCachedAvailableCommands(): readonly AcpAvailableCommand[];
	runAgyCommand(commandText: string, signal?: AbortSignal): Promise<{ text: string; sessionId: string }>;
	askBtw(question: string, signal?: AbortSignal): Promise<{ text: string; sourceSessionId: string }>;
	logout(signal?: AbortSignal): Promise<void>;
	compactSession(options?: {
		customInstructions?: string;
		model?: Model<Api>;
		reasoning?: SimpleStreamOptions["reasoning"];
		signal?: AbortSignal;
	}): Promise<string | undefined>;
	probeMcpServers(): Promise<{ configured: boolean; tools: string[]; ok: boolean; detail?: string }>;
	dispose(): Promise<void>;
}

export function createAgyNativeProvider(options: AgyNativeProviderOptions): AgyNativeProviderHandle {
	const log = options.log ?? (() => {});
	const hooksPath = join(options.geminiDir, "config", "hooks.json");
	const scriptPath = join(options.cacheDir, "pi-gate-hook.mjs");
	const protectedGatePaths = options.protectedGatePaths ?? [hooksPath, scriptPath];
	let activePiSessionId: string | undefined;
	let pendingLiveSignal: AbortSignal | undefined;
	let turnActive = false;
	let activeTurnMessage: AssistantMessage | undefined;
	const isTurnActive = (): boolean =>
		turnActive && (activeTurnMessage?.stopReason === "pending" || activeTurnMessage?.stopReason === "toolUse");
	const sessions = new SessionManager(
		{ ...options, isBusy: () => isTurnActive() || (options.isBusy?.() ?? false) },
		createTransport,
	);
	const bridge = createTurnBridge(
		{
			...options,
			protectedGatePaths,
			mcpSpillDir: options.mcpSpillDir ?? join(options.cacheDir, "mcp-spill"),
		},
		sessions,
	);
	const assertIdleForMutation = (): void => {
		if (isTurnActive()) throw new Error("Cannot change Antigravity session state while a turn is active.");
	};

	const checkAvailable = (): boolean =>
		options.checkAvailable ? options.checkAvailable() : resolveAgyBinary(options.binaryPath) !== undefined;

	async function createTransport(): Promise<AcpTransport> {
		const useAgyPermissions = options.permissions === "agy";
		let env: Record<string, string> = {};
		if (useAgyPermissions) {
			// Do not remove the shared `pi-gate` entry from `hooks.json`: concurrent
			// `permissions: "pi"` sessions rely on it, and `pi-gate` already answers
			// `{"decision":"allow"}` when `PI_AGY_GATE_URL` is unset.
			options.uninstallGate?.();
		} else {
			(options.installGate ?? (() => installHook({
				hooksPath,
				scriptPath,
				installPostToolUse: options.captureSubagentToolOutput === true,
			})))();
			const url = await bridge.gate.start();
			env = { [GATE_URL_ENV]: url };
		}
		if (options.createTransport) return options.createTransport(env, bridge.allowPiGatePermission);
		let logFile: string | undefined;
		if ((options.retryStormLimitMs ?? 60_000) > 0) {
			try {
				mkdirSync(options.cacheDir, { recursive: true, mode: 0o700 });
				pruneDeadAgyLogFiles(options.cacheDir);
				logFile = join(options.cacheDir, `agy-acp-${process.pid}.log`);
			} catch {
				logFile = undefined;
			}
		}
		const transport: AcpTransport = new AgyAcpClient({
			binaryPath: options.binaryPath,
			geminiDir: options.geminiDir,
			sandbox: options.sandbox,
			processPerSession: options.processPerSession,
			additionalDirs: options.additionalDirs,
			logFile,
			env,
			onPermissionRequest: useAgyPermissions
				? bridge.handleAgyPermission
				: (request) =>
						request.toolCallId?.startsWith("interaction_")
							? bridge.handleAgyPermission(request)
							: bridge.allowPiGatePermission(request.toolCallId),
			onElicitationRequest: options.onElicitationRequest ? (request) => bridge.handleElicitation(transport, request) : undefined,
			log: (msg) => log(`acp: ${msg}`),
		});
		return transport;
	}

	const takeLiveRequest = (streamOptions: StreamOptions | undefined): boolean => {
		// Pi 1.6 dist/core/sdk.js installs this observer on the agent loop.
		// A nested streamSimple call can share both ctx.signal and sessionId.
		if (
			!pendingLiveSignal ||
			!activePiSessionId ||
			streamOptions?.signal !== pendingLiveSignal ||
			streamOptions.sessionId !== activePiSessionId ||
			!streamOptions.onProviderStreamEvent ||
			streamOptions.disableContinuation
		) {
			return false;
		}
		pendingLiveSignal = undefined;
		return true;
	};

	const abandonParkedTurn = (reason?: string): void => {
		turnActive = false;
		pendingLiveSignal = undefined;
		bridge.abandonParkedTurn(reason);
	};

	async function runTurn(
		stream: AssistantMessageEventStream,
		model: Model<Api>,
		context: TranscriptContext,
		streamOptions?: SimpleStreamOptions,
	): Promise<void> {
		const signal = streamOptions?.signal;
		const message = newAssistantMessage(model);
		const writer = createMessageWriter(stream, message);
		const turn = { writer, message, context, model, streamOptions };
		let session;
		let finalPrompt: AcpPromptBlock[];
		turnActive = true;
		activeTurnMessage = message;
		try {
			try {
				const view = options.getSessionView?.();
				if (view?.incompatibleReason) {
					writer.fail("error", view.incompatibleReason);
					return;
				}
				const conversation = forwardable(context.messages, context.messages);
				const branchConversation = view?.branchMessages ? forwardable(view.branchMessages, view.branchMessages) : undefined;
				const rawMark = view ? view.branchMark : latestAgyTurnMark(conversation);
				const recoveredFromUnrecoverable = Boolean(rawMark && view?.unrecoverable?.has(rawMark.acpSessionId));
				const mark = recoveredFromUnrecoverable ? undefined : rawMark;
				const continuity = validateTurnContinuity({
					warm: mark !== undefined,
					conversation,
					mark,
					branchConversation,
					recoveredFromUnrecoverable,
				});
				if (!continuity.ok) {
					writer.fail("error", continuity.reason);
					return;
				}
				if (await bridge.resumeParkedTurn(turn)) return;
				const userBlocks = userMessagesToPromptBlocks(continuity.unseenUsers, options);
				if (userBlocks.length === 0) {
					writer.fail("error", "No prompt content found to send to Antigravity.");
					return;
				}
				const handoffText = continuity.handoff
					? buildCrossProviderHandoff({
							kind: continuity.handoff.kind,
							messages: continuity.handoff.messages,
							cwd: sessions.cwd,
							sessionName: view?.sessionName,
							sessionFile: view?.sessionFile,
						})
					: undefined;
				const branchSummaryText = view?.branchSummaryAfterMark?.trim()
					? `<branch-summary>\nSummary of the abandoned branch before rewinding this conversation with /tree:\n\n${view.branchSummaryAfterMark.trim()}\n</branch-summary>`
					: undefined;
				const contextPrefixBlocks: AcpPromptBlock[] = [];
				if (branchSummaryText) contextPrefixBlocks.push({ type: "text", text: branchSummaryText });
				if (handoffText) contextPrefixBlocks.push({ type: "text", text: handoffText });
				const promptBlocks: AcpPromptBlock[] = [...contextPrefixBlocks, ...userBlocks];

				session = await sessions.acquireSession(bridge.ensureMcpServers, context.messages, model, streamOptions, view ?? null);
				const rewritten = (await streamOptions?.onPayload?.({ sessionId: session.sessionId, prompt: promptBlocks }, model)) as
					| { prompt?: AcpPromptBlock[] }
					| undefined;
				finalPrompt = rewritten?.prompt ?? promptBlocks;
			} catch (error) {
				if (session) sessions.scheduleIdleRelease();
				if (signal?.aborted) writer.fail("aborted", "Request was aborted");
				else writer.fail("error", errorMessage(error));
				return;
			}

			const { transport, sessionId, continuedFrom, appliedModelId, appliedThoughtLevel } = session;
			log(`prompt sid=${sessionId} warm=${!!continuedFrom} blocks=${finalPrompt.length}`);
			await bridge.startTurn(turn, transport, sessionId, finalPrompt, { appliedModelId, appliedThoughtLevel });
		} finally {
			if (message.stopReason !== "toolUse") turnActive = false;
		}
	}

	const stream = (
		model: Model<typeof AGY_API>,
		context: TranscriptContext,
		streamOptions?: SimpleStreamOptions,
	): AssistantMessageEventStream => {
		const events = createAssistantMessageEventStream();
		const live = !isSideRequestReentry(context) && takeLiveRequest(streamOptions);
		log(`stream start live=${live} model=${model.id} msgs=${context.messages.length}`);
		const request = live
			? runTurn(events, model, context, streamOptions)
			: runSideRequest(sessions, log, events, model, context, streamOptions, options);
		request.catch((error: unknown) => log(`stream crashed: ${errorMessage(error)}`));
		return events;
	};

	const provider: Provider<typeof AGY_API> & { getDefaultModelId?: () => string | undefined } = {
		id: AGY_PROVIDER_ID,
		name: "Antigravity",
		baseUrl: `acp://${AGY_PROVIDER_ID}`,
		auth: {
			apiKey: {
				name: "Antigravity CLI (agy acp)",
				check: async () => (checkAvailable() ? { type: "api_key" as const, source: "Antigravity CLI" } : undefined),
				resolve: async () => (checkAvailable() ? { auth: {}, source: "Antigravity CLI" } : undefined),
			},
		},
		...createModelCatalog(
			options.contextWindow,
			checkAvailable,
			(signal) => sessions.withTemporarySession(signal, ({ config }) => config),
			log,
			join(options.cacheDir, "model-probe.lock"),
		),
		stream,
		streamSimple: stream,
	};

	const probeMcpServers = async (): Promise<{ configured: boolean; tools: string[]; ok: boolean; detail?: string }> => {
		const configured = (options.mcpToolPatterns?.length ?? 0) > 0;
		if (!configured) return { configured: false, tools: [], ok: true };
		try {
			const servers = await bridge.ensureMcpServers();
			if (servers.length === 0) {
				return { configured: true, tools: [], ok: true, detail: "no matching Pi tools available to project" };
			}
			const server = servers[0];
			const headers: Record<string, string> = { "content-type": "application/json" };
			for (const header of server.headers) headers[header.name] = header.value;
			const response = await fetch(server.url, {
				method: "POST",
				headers,
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
				signal: AbortSignal.timeout(5_000),
			});
			if (!response.ok) return { configured: true, tools: [], ok: false, detail: `MCP server answered HTTP ${response.status}` };
			const payload: unknown = await response.json();
			const result = isRecord(payload) && isRecord(payload.result) ? payload.result : undefined;
			const rawTools = result && Array.isArray(result.tools) ? result.tools : [];
			const tools = rawTools.flatMap((tool) => (isRecord(tool) && typeof tool.name === "string" ? [tool.name] : []));
			return { configured: true, tools, ok: true };
		} catch (error) {
			return { configured: true, tools: [], ok: false, detail: errorMessage(error) };
		}
	};

	return {
		provider,
		gate: bridge.gate,
		syncSession(ctx: SessionSyncContext): void {
			abandonParkedTurn("Pi switched session or branch.");
			if (activePiSessionId !== undefined && activePiSessionId !== ctx.piSessionId) {
				sessions.clearSessionMode();
			}
			activePiSessionId = ctx.piSessionId;
			sessions.cwd = ctx.cwd;
			sessions.reconcileBoundSession();
		},
		reconcileBoundSession(): void {
			sessions.reconcileBoundSession();
		},
		expectLiveRequest(signal: AbortSignal | undefined): void {
			pendingLiveSignal = signal;
		},
		runApprovedTool: bridge.runApprovedTool,
		steerActiveTurn: bridge.steerActiveTurn,
		abandonParkedTurn,
		isTurnActive,
		getSessionStatus: () => sessions.getSessionStatus(),
		async setMode(mode: AgyMode, signal?: AbortSignal, persist = false): Promise<{ sessionId?: string; mode: string }> {
			assertIdleForMutation();
			return sessions.changeMode(mode, signal, persist);
		},
		setDefaultMode(mode: AgyMode): void {
			sessions.setDefaultMode(mode);
		},
		async restart(): Promise<void> {
			assertIdleForMutation();
			await sessions.dispose();
		},
		async listSessions({ cwd, signal }: { cwd: string; signal?: AbortSignal }): Promise<AcpSessionSummary[]> {
			try {
				return await sessions.listSessions(cwd, signal);
			} finally {
				if (!turnActive) sessions.scheduleIdleRelease();
			}
		},
		async loadSession(
			sessionId: string,
			{ cwd, signal }: { cwd: string; signal?: AbortSignal },
		): Promise<LoadedSessionReplay> {
			assertIdleForMutation();
			const mcpServers = await bridge.ensureMcpServers();
			return sessions.loadSession(sessionId, {
				cwd,
				mcpServers,
				systemPromptAppend: options.getSystemPromptAppend?.(),
				signal,
			});
		},
		async probeAgentInfo(signal?: AbortSignal): Promise<AcpAgentInfo> {
			const transport = await sessions.getTransport();
			const info = await transport.ensureReady(signal);
			if (!turnActive) sessions.scheduleIdleRelease();
			return info;
		},
		async probeAuth(signal?: AbortSignal): Promise<void> {
			assertIdleForMutation();
			try {
				await sessions.probeSession(signal);
			} finally {
				if (!turnActive) sessions.scheduleIdleRelease();
			}
		},
		async queryUsage(signal?: AbortSignal): Promise<{ text: string; sessionId?: string } | undefined> {
			if (isTurnActive()) return undefined;
			try {
				return await sessions.queryUsage(signal);
			} finally {
				if (!turnActive) sessions.scheduleIdleRelease();
			}
		},
		async queryBoundUsage(signal?: AbortSignal): Promise<{ text: string; sessionId: string } | undefined> {
			if (isTurnActive()) return undefined;
			try {
				return await sessions.queryBoundUsage(signal);
			} finally {
				if (!turnActive) sessions.scheduleIdleRelease();
			}
		},
		async availableCommands(signal?: AbortSignal): Promise<readonly AcpAvailableCommand[]> {
			try {
				return await sessions.getAvailableCommands(signal);
			} finally {
				if (!turnActive) sessions.scheduleIdleRelease();
			}
		},
		getCachedAvailableCommands(): readonly AcpAvailableCommand[] {
			return sessions.getCachedAvailableCommands();
		},
		async runAgyCommand(commandText: string, signal?: AbortSignal): Promise<{ text: string; sessionId: string }> {
			assertIdleForMutation();
			try {
				return await sessions.runSlashCommand(commandText, { ensureMcpServers: bridge.ensureMcpServers, signal });
			} finally {
				if (!turnActive) sessions.scheduleIdleRelease();
			}
		},
		async askBtw(question: string, signal?: AbortSignal): Promise<{ text: string; sourceSessionId: string }> {
			try {
				return await sessions.askBtw(question, signal);
			} finally {
				if (!turnActive) sessions.scheduleIdleRelease();
			}
		},
		async logout(signal?: AbortSignal): Promise<void> {
			assertIdleForMutation();
			await sessions.logout(signal);
		},
		async compactSession(
			compactOptions: {
				customInstructions?: string;
				model?: Model<Api>;
				reasoning?: SimpleStreamOptions["reasoning"];
				signal?: AbortSignal;
			} = {},
		): Promise<string | undefined> {
			if (isTurnActive()) return undefined;
			try {
				return await sessions.compactSession({ ...compactOptions, ensureMcpServers: bridge.ensureMcpServers });
			} finally {
				if (!turnActive) sessions.scheduleIdleRelease();
			}
		},
		probeMcpServers,
		async dispose(): Promise<void> {
			turnActive = false;
			activeTurnMessage = undefined;
			abandonParkedTurn("Pi session shutting down.");
			await sessions.dispose();
			await bridge.dispose();
		},
	};
}
