/**
 * Pi extension entry point: registers the `agy-native` provider, which runs the
 * stock Antigravity agent (`agy acp`) and routes its tool calls through Pi.
 */

import { createRequire } from "node:module";
import { join } from "node:path";
import { aborted } from "node:util";
import type { Message, Model } from "@earendil-works/pi-ai";
import {
	getAgentDir,
	parseArgs,
	type AgentToolUpdateCallback,
	type BuildSystemPromptOptions,
	type ExtensionAPI,
	type ExtensionContext,
	type ProviderConfig,
	type ProviderModelConfig,
	type SessionEntry,
	type SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { resolveAgyBinary } from "./acp-client.ts";
import { isRecord, type AcpPermissionRequest } from "./acp-wire.ts";
import { ActivityWidget } from "./activity-widget.ts";
import { registerAgyCommands, type AgyCachedContextUsage } from "./commands.ts";
import { loadAgyNativeConfig, selectMcpTools } from "./config.ts";
import { elicit } from "./elicitation.ts";
import {
	createDebugLogger,
	createTraceWriter,
	detectWorkspaceAgyConfig,
	inspectAgyCreditsSetting,
} from "./log-monitor.ts";
import {
	AUTONOMOUS_ENTRY_TYPE,
	TASK_ENTRY_TYPE,
	AutonomousCardBuffer,
	formatAgyToolInput,
	PlanWidget,
	promptAgyPermissionDialog,
	registerAgyEntryRenderers,
} from "./permissions-ui.ts";
import {
	AGY_API,
	AGY_COMMAND_TOOL,
	AGY_EDIT_TOOL,
	AGY_MESSAGE_TOOL,
	AGY_OTHER_TOOL,
	AGY_PROVIDER_ID,
	AGY_SEARCH_TOOL,
	AGY_SUBAGENT_TOOL,
	AGY_TASK_TOOL,
	AGY_TOOL_NAMES,
	AGY_WRITE_TOOL,
	agyRoleInstructions,
	createAgyNativeProvider,
	type SessionView,
} from "./provider.ts";
import {
	agyEntryMarks,
	retiredAgySessions,
	unrecoverableAgySessions,
	RETIRED_SESSION_ENTRY_TYPE,
	type AgyEntryLike,
	type AgyTurnMark,
} from "./session-manager.ts";
import { approvalRenderers } from "./tool-renderers.ts";
import { describeAgyHandoff } from "./tos-policy.ts";

const COMPACTION_SUMMARY =
	"Pi compacted its local copy of this conversation without a summary. Antigravity keeps its own session; use /agy compact to compact Antigravity explicitly.";
const OVERFLOW_RECOVERY_SUMMARY =
	"Previous Antigravity session exceeded its context limit and was retired. The next turn will open a fresh Antigravity session with a bounded handoff summary.";

function toProviderModelConfig(model: Model<typeof AGY_API>): ProviderModelConfig {
	return {
		type: "chat",
		id: model.id,
		name: model.name,
		api: model.api,
		baseUrl: model.baseUrl,
		reasoning: model.reasoning,
		...(model.thinkingLevelMap ? { thinkingLevelMap: model.thinkingLevelMap } : {}),
		input: model.input,
		...(model.inputLimits ? { inputLimits: model.inputLimits } : {}),
		cost: model.cost,
		contextWindow: model.contextWindow,
		maxTokens: model.maxTokens,
	};
}

function latestMark(entries: readonly AgyEntryLike[]): AgyTurnMark | undefined {
	let latest: AgyTurnMark | undefined;
	for (const mark of agyEntryMarks(entries)) {
		if (!latest || mark.timestamp >= latest.timestamp) latest = mark;
	}
	return latest;
}

function contentToText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part) => (isRecord(part) && part.type === "text" && typeof part.text === "string" ? part.text : ""))
		.filter(Boolean)
		.join("\n");
}

/**
 * Extracts branch conversation messages including `custom_message` (`session_mail`,
 * `claim-verifier`, delegate notices) and `!` `bashExecution` entries while honoring
 * Pi 1.11 `context_edit` omissions and replacements (without cutting off pre-compaction
 * history needed for cross-provider handoffs).
 */
export function branchConversationMessages(entries: readonly SessionEntry[]): Message[] {
	const edits = new Map<string, { replacement: null | { content: unknown } }>();
	for (const entry of entries) {
		const raw = entry as unknown as Record<string, unknown>;
		if (raw.type === "context_edit" && typeof raw.targetId === "string") {
			const replacement = raw.replacement === null
				? null
				: isRecord(raw.replacement)
					? { content: raw.replacement.content }
					: undefined;
			if (replacement !== undefined) edits.set(raw.targetId, { replacement });
		}
	}

	const out: Message[] = [];
	for (const entry of entries) {
		const raw = entry as unknown as Record<string, unknown>;
		const id = typeof raw.id === "string" ? raw.id : undefined;
		const edit = id ? edits.get(id) : undefined;
		if (edit?.replacement === null) continue;

		if (entry.type === "message") {
			const message = entry.message as unknown as Record<string, unknown>;
			const role = typeof message.role === "string" ? message.role : "";
			if (role === "system" || role === "user" || role === "assistant" || role === "toolResult") {
				if (edit?.replacement) {
					const nextContent =
						(role === "assistant" || role === "toolResult") && typeof edit.replacement.content === "string"
							? [{ type: "text", text: edit.replacement.content }]
							: edit.replacement.content;
					out.push({ ...(entry.message as unknown as Record<string, unknown>), content: nextContent } as unknown as Message);
				} else {
					out.push(entry.message as unknown as Message);
				}
			} else if (role === "bashExecution" && message.excludeFromContext !== true) {
				const cmd = typeof message.command === "string" ? message.command : "";
				const output = typeof message.output === "string" ? message.output : "";
				const text = [cmd ? `$ ${cmd}` : "", output].filter(Boolean).join("\n").trim();
				if (text) {
					out.push({
						role: "user",
						content: text,
						timestamp: typeof message.timestamp === "number" ? message.timestamp : Date.parse(String(raw.timestamp ?? "")) || 0,
					});
				}
			}
		} else if (entry.type === "custom_message") {
			const rawContent = edit?.replacement ? edit.replacement.content : (raw.content ?? []);
			const text = contentToText(rawContent).trim();
			if (text) {
				out.push({
					role: "user",
					content: text,
					timestamp: typeof raw.timestamp === "number" ? raw.timestamp : Date.parse(String(raw.timestamp ?? "")) || 0,
				});
			}
		}
	}
	return out;
}

export function findBranchSummaryAfterMark(entries: readonly SessionEntry[], mark: AgyTurnMark | undefined): string | undefined {
	let startIdx = 0;
	if (mark) {
		let markIdx = -1;
		for (let i = entries.length - 1; i >= 0; i--) {
			const entry = entries[i]!;
			const marks = agyEntryMarks([entry]);
			const hit = marks.find(
				(candidate) =>
					candidate.acpSessionId === mark.acpSessionId &&
					candidate.timestamp === mark.timestamp &&
					candidate.messageId === mark.messageId,
			);
			if (hit) {
				markIdx = i;
				break;
			}
		}
		if (markIdx < 0) return undefined;
		startIdx = markIdx + 1;
	} else {
		// No prior Agy turn on this branch (e.g. `other -> /tree -> agy`): collect branch summaries
		// after the latest compaction entry (or from the start of the branch).
		for (let i = entries.length - 1; i >= 0; i--) {
			if (entries[i]!.type === "compaction") {
				startIdx = i + 1;
				break;
			}
		}
	}
	const summaries: string[] = [];
	for (let i = startIdx; i < entries.length; i++) {
		const entry = entries[i]!;
		if (entry.type === "branch_summary" && typeof entry.summary === "string" && entry.summary.trim()) {
			summaries.push(entry.summary.trim());
		}
	}
	return summaries.length > 0 ? summaries.join("\n\n") : undefined;
}

function collectAgyFileOps(entries: readonly SessionEntry[]): { edited: string[]; written: string[] } {
	const edited = new Set<string>();
	const written = new Set<string>();
	for (const entry of entries) {
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		for (const part of entry.message.content) {
			if (part.type !== "toolCall") continue;
			const args = isRecord(part.arguments) ? part.arguments : undefined;
			const path = typeof args?.path === "string" ? args.path.trim() : "";
			if (!path) continue;
			if (part.name === AGY_EDIT_TOOL) edited.add(path);
			else if (part.name === AGY_WRITE_TOOL) written.add(path);
		}
	}
	return { edited: [...edited], written: [...written] };
}

export default function agyNativeExtension(pi: ExtensionAPI): void {
	const agentDir = getAgentDir();
	const cacheDir = join(agentDir, "cache", "agy-native");
	const geminiDir = join(agentDir, "agy-native");
	const debugLogger = process.env.PI_AGY_ACP_DEBUG === "1" ? createDebugLogger(cacheDir) : undefined;
	const log = debugLogger?.log;
	const traceWriter = createTraceWriter(cacheDir);
	const configWarnings: string[] = [];
	const config = loadAgyNativeConfig(join(agentDir, "agy-native.json"), log, configWarnings);
	log?.(`Loaded provider from ${import.meta.url} (mcpTools=${config.mcpTools.length}, permissions=${config.permissions}, sandbox=${config.sandbox})`);

	let session: ExtensionContext | undefined;
	// The permission extension may announce during its session_start before ours runs.
	const readySessions = new Set<string>();
	const piPermissionReadiness = (ctx: ExtensionContext) =>
		ctx.hasUI ? "ui" : readySessions.has(ctx.sessionManager.getSessionId()) ? "handler" : "unavailable";
	const formatterDisposers: Array<() => void> = [];
	let formattersSessionId: string | undefined;

	const registerPermissionFormatters = (sessionId: string): void => {
		if (formattersSessionId === sessionId) return;
		formattersSessionId = sessionId;
		void (async () => {
			try {
				const pkgPath = createRequire(join(agentDir, "npm", "package.json")).resolve("@gotgenes/pi-permission-system");
				const mod = (await import(pkgPath)) as {
					getPermissionsService?: (id: string) => {
						registerToolInputFormatter?: (
							toolName: string,
							formatter: (input: Record<string, unknown>) => string | undefined,
						) => () => void;
					} | undefined;
				};
				const service = mod.getPermissionsService?.(sessionId);
				if (!service?.registerToolInputFormatter || formattersSessionId !== sessionId) return;
				for (const toolName of AGY_TOOL_NAMES) {
					try {
						const dispose = service.registerToolInputFormatter(toolName, (input) =>
							formatAgyToolInput(toolName, input),
						);
						formatterDisposers.push(dispose);
					} catch {
						// Already registered on this node.
					}
				}
			} catch {
				// @gotgenes/pi-permission-system is optional; degrade gracefully.
			}
		})();
	};

	const disposeFormatters = (): void => {
		for (const dispose of formatterDisposers.splice(0)) {
			try {
				dispose();
			} catch {
				// Best effort.
			}
		}
		formattersSessionId = undefined;
	};

	pi.events.on("permissions:ready", (event) => {
		if (isRecord(event) && typeof event.sessionId === "string") {
			readySessions.add(event.sessionId);
			registerPermissionFormatters(event.sessionId);
		}
	});

	// The run's prompt options; handlers that run after this one still edit the same object.
	let promptOptions: BuildSystemPromptOptions | undefined;
	let commandPromptOptions: BuildSystemPromptOptions | undefined;

	const activity = new ActivityWidget({
		onTaskFinished: (_item, receipt) => {
			if (receipt && session && handle.getSessionStatus().sessionId === receipt.acpSessionId) {
				pi.appendEntry(TASK_ENTRY_TYPE, receipt);
			}
		},
	});
	const planWidget = new PlanWidget();
	const autonomousCards = new AutonomousCardBuffer({
		isActiveSession: (piSessionId) => session?.sessionManager.getSessionId() === piSessionId,
		onFlush: (_piSessionId, card) => {
			pi.appendEntry(AUTONOMOUS_ENTRY_TYPE, card);
			if (session?.hasUI) {
				const preview = card.text.split("\n")[0]?.slice(0, 80) || card.tools.join(", ");
				session.ui.notify(`Antigravity · on its own: ${preview}`, "info");
			}
		},
	});
	registerAgyEntryRenderers(pi);

	let uiPromptSeq = 0;
	const emitUiPromptState = (requestId: string, open: boolean): void => {
		pi.events.emit(open ? "agy-native:ui_prompt" : "agy-native:ui_done", { requestId });
	};

	const promptAgyPermission = async (
		request: AcpPermissionRequest,
		signal: AbortSignal | undefined,
	): Promise<boolean | string> => {
		const requestId = `agy-perm-${++uiPromptSeq}`;
		return await promptAgyPermissionDialog(request, session, signal, (open) => emitUiPromptState(requestId, open));
	};

	const getAvailableTools = () => {
		const active = new Set(pi.getActiveTools());
		return pi.getAllTools().filter((tool) => tool.exposure !== "hidden" && active.has(tool.name));
	};

	const onAgy = (ctx: ExtensionContext): boolean => ctx.model?.provider === AGY_PROVIDER_ID;
	let lastAgyContextUsed: number | undefined;
	let cachedAgyContext: AgyCachedContextUsage | undefined;
	const resetAgyContext = (): void => {
		lastAgyContextUsed = undefined;
		cachedAgyContext = undefined;
	};
	const isValidContextUsage = (usage: { used: number; size: number } | undefined): usage is { used: number; size: number } =>
		usage !== undefined &&
		Number.isFinite(usage.used) &&
		usage.used >= 0 &&
		Number.isFinite(usage.size) &&
		usage.size > 0;

	const handle = createAgyNativeProvider({
		cacheDir,
		geminiDir,
		log,
		onTraceUpdate: traceWriter,
		isBusy: () => activity.isBusy(),
		onActivityUpdate: (sessionId, raw) => activity.handleUpdate(sessionId, raw),
		onToolDetached: (sessionId, toolCallId, command, taskId) => activity.markBackgroundTool(sessionId, toolCallId, command, taskId),
		getTaskObservation: (sessionId, ref) => activity.getTaskObservation(sessionId, ref),
		onActivitySession: (sessionId) => {
			activity.setSession(sessionId);
			planWidget.setSession(sessionId);
		},
		onActivityClear: () => {
			activity.clear();
			planWidget.clear();
		},
		onTurnEnd: () => activity.settleOpenTasks(),
		onPlanUpdate: (sessionId, entries) => planWidget.update(sessionId, entries),
		onWorkingStatus: (label) => {
			if (session?.hasUI && typeof session.ui.setWorkingMessage === "function") {
				session.ui.setWorkingMessage(label);
			}
		},
		onContextUsage: (usage) => {
			if (isValidContextUsage(usage)) {
				lastAgyContextUsed = usage.used;
				cachedAgyContext = { sessionId: usage.sessionId, used: usage.used, size: usage.size };
			}
			pi.events.emit("agy-native:context", usage);
		},
		onAutonomousUpdate: (sessionId, update) => {
			autonomousCards.push(sessionId, update);
		},
		onAutonomousWakeNeeded: (acpSessionId) => {
			if (!session || !onAgy(session) || !session.isIdle()) return;
			pi.sendMessage(
				{
					customType: "agy-background-wake",
					content: [{ type: "text", text: `Antigravity background task update (${acpSessionId})` }],
					display: false,
				},
				{ deliverAs: "steer", triggerTurn: true },
			);
		},
		onSessionRetired: (sessionId, reason) => {
			pi.appendEntry(RETIRED_SESSION_ENTRY_TYPE, { acpSessionIds: [sessionId], reason, unrecoverable: true });
		},
		onSessionTitle: (title) => {
			if (!config.syncSessionTitle || !session || !onAgy(session) || pi.getSessionName()?.trim()) return;
			pi.setSessionName(title);
		},
		notify: (message) => session?.ui.notify(message, "warning"),
		mcpToolPatterns: config.mcpTools,
		permissions: config.permissions,
		sandbox: config.sandbox,
		additionalDirs: config.additionalDirs,
		processPerSession: config.processPerSession,
		idleReleaseMinutes: config.idleReleaseMinutes,
		retryStormLimitMs: config.retryStormLimitMs,
		captureSubagentToolOutput: config.captureSubagentToolOutput,
		forwardSlashCommands: config.forwardSlashCommands,
		sideRequestModel: config.sideRequestModel,
		isSessionInitialized: () => session !== undefined,
		resolveModel: (provider, id) => {
			const model = session?.modelRegistry.find(provider, id);
			return model && { model };
		},
		streamDelegated: (model, context, options) => {
			if (!session) throw new Error("No active Pi session for side request.");
			return session.modelRegistry.streamSimple(model, context, options);
		},
		canRequestPiApproval: () => !!session && piPermissionReadiness(session) !== "unavailable",
		mcpPreDetachMs: config.mcpPreDetachMs,
		mcpProgressIntervalMs: config.mcpProgressIntervalMs,
		watchdogIdleMs: config.watchdogIdleMs,
		agyMode: config.agyMode,
		contextWindow: config.contextWindow,
		onPermissionRequest: promptAgyPermission,
		onElicitationRequest: async (request, turnSignal) => {
			const ctx = session;
			const signal = ctx?.signal;
			const combinedSignal = signal ? AbortSignal.any([signal, turnSignal]) : turnSignal;
			const requestId = `agy-elicit-${++uiPromptSeq}`;
			if (ctx?.hasUI) emitUiPromptState(requestId, true);
			try {
				return await elicit(request, ctx && { hasUI: ctx.hasUI, ui: ctx.ui, signal: combinedSignal });
			} finally {
				if (ctx?.hasUI) emitUiPromptState(requestId, false);
			}
		},
		getAvailableTools,
		getSystemPromptAppend: () => {
			const opts = promptOptions ?? commandPromptOptions;
			return opts ? agyRoleInstructions(opts, config.systemPromptSections) : undefined;
		},
		getSessionView: (): SessionView | undefined => {
			const manager = session?.sessionManager;
			if (!manager) return undefined;
			const all = manager.getEntries();
			const branch = manager.getBranch();
			const latest = new Map<string, number>();
			for (const mark of agyEntryMarks(all)) {
				const previous = latest.get(mark.acpSessionId);
				latest.set(mark.acpSessionId, previous === undefined ? mark.timestamp : Math.max(previous, mark.timestamp));
			}
			const branchMark = latestMark(branch);
			const messages = branchConversationMessages(branch);
			const branchSummaryAfterMark = findBranchSummaryAfterMark(branch, branchMark);
			const unrecoverable = unrecoverableAgySessions(all);
			const view: SessionView = {
				branchMark,
				branchMessages: messages,
				...(branchSummaryAfterMark ? { branchSummaryAfterMark } : {}),
				sessionFile: manager.getSessionFile(),
				sessionName: pi.getSessionName(),
				latestTimestamp: (acpSessionId: string) => latest.get(acpSessionId),
				retired: retiredAgySessions(all),
				...(unrecoverable.size > 0 ? { unrecoverable } : {}),
			};
			return view;
		},
	});

	// Register via the config form with a literal apiKey when `agy` is installed so
	// Pi's ModelRuntime marks `agy-native` provisionally configured synchronously,
	// avoiding the startup availability-refresh race where defaultProvider/defaultModel
	// falls back to another provider before async auth checks commit.
	if (resolveAgyBinary() !== undefined) {
		const providerConfig: ProviderConfig & { getDefaultModelId?: () => string | undefined } = {
			name: handle.provider.name,
			baseUrl: handle.provider.baseUrl,
			api: AGY_API,
			apiKey: "agy-cli",
			models: handle.provider.getModels().map(toProviderModelConfig),
			refreshModels: async (context) => {
				await handle.provider.refreshModels?.(context);
				return handle.provider.getModels().map(toProviderModelConfig);
			},
			getDefaultModelId: handle.provider.getDefaultModelId,
			streamSimple: (model, context, streamOptions) =>
				handle.provider.streamSimple(model as Model<typeof AGY_API>, context, streamOptions),
		};
		pi.registerProvider(AGY_PROVIDER_ID, providerConfig);
	}
	let usageRequestInFlight = false;
	pi.events.on("agy-native:request-usage", (raw) => {
		if (!isRecord(raw) || usageRequestInFlight || handle.isTurnActive() || !handle.getSessionStatus().sessionId) {
			return;
		}
		raw.handled = true;
		usageRequestInFlight = true;
		const onDone = typeof raw.onDone === "function" ? (raw.onDone as (ok: boolean) => void) : undefined;
		const signal = raw.signal instanceof AbortSignal ? raw.signal : undefined;
		void handle
			.queryBoundUsage(signal)
			.then((result) => {
				if (result?.text) {
					pi.events.emit("agy-native:usage", {
						source: "acp",
						text: result.text,
						sessionId: result.sessionId,
						updatedAt: Date.now(),
					});
					onDone?.(true);
				} else {
					onDone?.(false);
				}
			})
			.catch(() => {
				onDone?.(false);
			})
			.finally(() => {
				usageRequestInFlight = false;
			});
	});
	registerAgyCommands(pi, {
		configPath: join(agentDir, "agy-native.json"),
		config,
		configWarnings,
		geminiDir,
		cacheDir,
		debugLogPath: debugLogger?.currentLogPath() ?? join(cacheDir, "debug.log"),
		resolveBinary: () => resolveAgyBinary(),
		exec: (command, args, options) => pi.exec(command, args, options),
		handle,
		getProjectedMcpTools: () => selectMcpTools(getAvailableTools(), config.mcpTools).map((tool) => tool.name),
		getPiSessionState: (ctx) => {
			if (!session || session.sessionManager.getSessionId() !== ctx.sessionManager.getSessionId()) return undefined;
			return { modelRegistry: session.modelRegistry, permission: piPermissionReadiness(session) };
		},
		appendEntry: (customType, data) => pi.appendEntry(customType, data),
		getActivitySnapshot: () => activity.getSnapshot(),
		dispatchTaskPrompt: (prompt) => {
			pi.sendUserMessage(prompt, handle.isTurnActive() ? { deliverAs: "steer" } : undefined);
		},
		onUsageReport: (event) => pi.events.emit("agy-native:usage", event),
		onCompacted: (event) => {
			lastAgyContextUsed = event.contextUsage?.used;
			cachedAgyContext = isValidContextUsage(event.contextUsage)
				? { sessionId: event.sessionId, used: event.contextUsage.used, size: event.contextUsage.size }
				: { sessionId: event.sessionId, compactedAwaitingUsage: true };
			pi.events.emit("agy-native:compacted", event);
		},
		getLastContextUsed: () => lastAgyContextUsed,
		getCachedContextUsage: () => cachedAgyContext,
		rendersCompactionCard: typeof pi.registerEntryRenderer === "function",
		onCommandContext: (ctx) => {
			const getter = (ctx as { getSystemPromptOptions?: () => BuildSystemPromptOptions }).getSystemPromptOptions;
			if (typeof getter === "function") {
				try {
					commandPromptOptions = getter();
				} catch {
					// Best effort.
				}
			}
		},
	});

	const run = (
		toolCallId: string,
		signal: AbortSignal | undefined,
		onUpdate?: AgentToolUpdateCallback<unknown>,
	) =>
		handle
			.runApprovedTool(
				toolCallId,
				signal,
				onUpdate
					? (partial) =>
							onUpdate({
								content: [{ type: "text" as const, text: partial.text }],
								details: partial.details,
							})
					: undefined,
			)
			.then((output) => ({
				content: [{ type: "text" as const, text: output.text }],
				details: output.details,
				...(output.isError ? { isError: true } : {}),
			}));

	const subagent = Type.Optional(Type.Boolean({ description: "True when an Agy subagent made the call" }));
	// A hidden tool is registered but never declared or callable. An inactive one is not enough: when an
	// extension registers a tool, Pi re-activates every inactive tool a `--tools` allowlist names.
	const registerApprovalTools = (exposure: "direct" | "hidden"): void => {
		pi.registerTool({
			name: AGY_COMMAND_TOOL,
			label: "Agy command",
			description: "A shell command Antigravity wants to run. Only the agy-native provider calls this tool.",
			parameters: Type.Object({
				command: Type.String({ description: "Command line" }),
				cwd: Type.String({ description: "Working directory" }),
				bypassSandbox: Type.Optional(Type.Boolean({ description: "Whether Antigravity requested bypassing the OS sandbox" })),
				subagent,
			}),
			annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
			defaultActive: false,
			exposure,
			...approvalRenderers(AGY_COMMAND_TOOL),
			execute: (toolCallId, _params, signal, onUpdate) => run(toolCallId, signal, onUpdate),
		});
		pi.registerTool({
			name: AGY_EDIT_TOOL,
			label: "Agy edit",
			description: "A file Antigravity wants to edit. Only the agy-native provider calls this tool.",
			parameters: Type.Object({
				path: Type.String({ description: "File path" }),
				oldText: Type.Optional(Type.String({ description: "Bounded preview of text being replaced" })),
				newText: Type.Optional(Type.String({ description: "Bounded preview of replacement text" })),
				subagent,
			}),
			annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
			defaultActive: false,
			exposure,
			...approvalRenderers(AGY_EDIT_TOOL),
			execute: (toolCallId, _params, signal, onUpdate) => run(toolCallId, signal, onUpdate),
		});
		pi.registerTool({
			name: AGY_WRITE_TOOL,
			label: "Agy write",
			description: "A file Antigravity wants to write. Only the agy-native provider calls this tool.",
			parameters: Type.Object({
				path: Type.String({ description: "File path" }),
				content: Type.Optional(Type.String({ description: "Bounded preview of content to write" })),
				overwrite: Type.Optional(Type.Boolean({ description: "Whether an existing file may be overwritten" })),
				append: Type.Optional(Type.Boolean({ description: "Whether content is appended to an existing file" })),
				subagent,
			}),
			annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
			defaultActive: false,
			exposure,
			...approvalRenderers(AGY_WRITE_TOOL),
			execute: (toolCallId, _params, signal, onUpdate) => run(toolCallId, signal, onUpdate),
		});
		pi.registerTool({
			name: AGY_SEARCH_TOOL,
			label: "Agy web search",
			description: "A web search Antigravity wants to run. Only the agy-native provider calls this tool.",
			parameters: Type.Object({ query: Type.String({ description: "Search query" }), subagent }),
			annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
			defaultActive: false,
			exposure,
			...approvalRenderers(AGY_SEARCH_TOOL),
			execute: (toolCallId, _params, signal, onUpdate) => run(toolCallId, signal, onUpdate),
		});
		const agyArguments = Type.Record(Type.String(), Type.Unknown(), { description: "Antigravity tool arguments" });
		pi.registerTool({
			name: AGY_SUBAGENT_TOOL,
			label: "Agy subagent",
			description: "An Antigravity subagent action (invoke, define, or manage). Only the agy-native provider calls this tool.",
			parameters: Type.Object({
				tool: Type.Optional(Type.String({ description: "Subagent tool name when not invoke_subagent" })),
				arguments: agyArguments,
				subagent,
			}),
			annotations: { readOnlyHint: false, openWorldHint: true },
			defaultActive: false,
			exposure,
			...approvalRenderers(AGY_SUBAGENT_TOOL),
			execute: (toolCallId, _params, signal, onUpdate) => run(toolCallId, signal, onUpdate),
		});
		pi.registerTool({
			name: AGY_MESSAGE_TOOL,
			label: "Agy message",
			description: "A message between Antigravity's agent and its subagents. Only the agy-native provider calls this tool.",
			parameters: Type.Object({ arguments: agyArguments, subagent }),
			annotations: { readOnlyHint: false, openWorldHint: false },
			defaultActive: false,
			exposure,
			...approvalRenderers(AGY_MESSAGE_TOOL),
			execute: (toolCallId, _params, signal, onUpdate) => run(toolCallId, signal, onUpdate),
		});
		pi.registerTool({
			name: AGY_TASK_TOOL,
			label: "Agy task",
			description: "A background task management action Antigravity wants to run. Only the agy-native provider calls this tool.",
			parameters: Type.Object({
				action: Type.Optional(Type.String({ description: "Task action (list, status, kill, send_input)" })),
				taskId: Type.Optional(Type.String({ description: "Target task ID" })),
				arguments: agyArguments,
				subagent,
			}),
			annotations: { readOnlyHint: false, openWorldHint: false },
			defaultActive: false,
			exposure,
			...approvalRenderers(AGY_TASK_TOOL),
			execute: (toolCallId, _params, signal, onUpdate) => run(toolCallId, signal, onUpdate),
		});
		pi.registerTool({
			name: AGY_OTHER_TOOL,
			label: "Agy tool",
			description: "Another Antigravity tool call. Only the agy-native provider calls this tool.",
			parameters: Type.Object({
				tool: Type.String({ description: "Antigravity tool name" }),
				arguments: Type.Record(Type.String(), Type.Unknown(), { description: "Antigravity tool arguments" }),
				path: Type.Optional(Type.String({ description: "File the call touches, if any" })),
				subagent,
			}),
			annotations: { readOnlyHint: false, openWorldHint: true },
			defaultActive: false,
			exposure,
			...approvalRenderers(AGY_OTHER_TOOL),
			execute: (toolCallId, _params, signal, onUpdate) => run(toolCallId, signal, onUpdate),
		});
	};
	registerApprovalTools("hidden");
	let exposed = false;
	const activatedMcpTools = new Set<string>();
	const consideredDeferredTools = new Set<string>();

	/** The approval tools (in Pi permission mode) and projected deferred MCP tools run only for Agy. */
	const syncTools = (onAgyModel: boolean): void => {
		const exposeApproval = onAgyModel && config.permissions === "pi";
		if (exposed !== exposeApproval) {
			exposed = exposeApproval;
			registerApprovalTools(exposeApproval ? "direct" : "hidden");
		}
		const active = new Set(pi.getActiveTools());
		const before = active.size;
		if (onAgyModel) {
			if (exposeApproval) {
				for (const name of AGY_TOOL_NAMES) active.add(name);
			}
			const deferredNames = new Set<string>();
			const candidates = pi
				.getAllTools()
				.filter((tool) => {
					if (tool.exposure === "hidden") return false;
					if (tool.exposure === "deferred") deferredNames.add(tool.name);
					return active.has(tool.name) || (tool.exposure === "deferred" && !consideredDeferredTools.has(tool.name));
				});
			for (const tool of selectMcpTools(candidates, config.mcpTools)) {
				if (deferredNames.has(tool.name)) consideredDeferredTools.add(tool.name);
				if (!active.has(tool.name)) {
					active.add(tool.name);
					activatedMcpTools.add(tool.name);
				}
			}
		} else {
			for (const name of AGY_TOOL_NAMES) active.delete(name);
			for (const name of activatedMcpTools) active.delete(name);
			activatedMcpTools.clear();
			consideredDeferredTools.clear();
		}
		if (active.size !== before) {
			pi.setActiveTools([...active]);
			if (onAgyModel && activatedMcpTools.size > 0) {
				const applied = new Set(pi.getActiveTools());
				for (const name of [...activatedMcpTools]) {
					if (!applied.has(name)) activatedMcpTools.delete(name);
				}
			}
		}
	};

	let warnedCredits = false;
	let warnedUntrustedCwd: string | undefined;

	const warnAgySafetyNotices = (ctx: ExtensionContext): void => {
		if (!ctx.hasUI) return;
		if (config.warnOnCredits && !warnedCredits) {
			const credits = inspectAgyCreditsSetting(geminiDir);
			if (credits.enabled) {
				warnedCredits = true;
				ctx.ui.notify(
					`Antigravity useG1Credits is enabled (${credits.settingsPath}): quota exhaustion may spend paid AI credits.`,
					"warning",
				);
			}
		}
		const trusted = typeof ctx.isProjectTrusted === "function" ? ctx.isProjectTrusted() : true;
		if (!trusted && warnedUntrustedCwd !== ctx.cwd) {
			const repoConfigs = detectWorkspaceAgyConfig(ctx.cwd);
			if (repoConfigs.length > 0) {
				warnedUntrustedCwd = ctx.cwd;
				ctx.ui.notify(
					`Untrusted workspace contains ${repoConfigs.join(", ")} — agy acp loads repo .agents/ hooks/MCP without prompting.`,
					"warning",
				);
			}
		}
	};

	// Another extension can send a user message while Pi is still dispatching session_start.
	// Rebinding the same session would abandon a live turn and discard its prompt options.
	const bindSession = (ctx: ExtensionContext, start?: SessionStartEvent): void => {
		const piSessionId = ctx.sessionManager.getSessionId();
		if (session?.sessionManager.getSessionId() === piSessionId) return;
		// Pi 1.10–1.12 dist/main.js creates --fork sessions before the initial runtime,
		// so they emit "startup", not "fork". Only consult argv for that initial session.
		const cliFork = start?.reason === "startup" &&
			ctx.sessionManager.getHeader()?.parentSession && parseArgs(process.argv.slice(2)).fork;
		if (start?.reason === "fork" || cliFork) {
			const ids = [...new Set(agyEntryMarks(ctx.sessionManager.getEntries()).map((mark) => mark.acpSessionId))];
			if (ids.length > 0) pi.appendEntry(RETIRED_SESSION_ENTRY_TYPE, { acpSessionIds: ids });
		} else if (!start && agyEntryMarks(ctx.sessionManager.getEntries()).length > 0) {
			// A new fork can inherit even its parent's retirement entries. In-memory forks
			// also lack parentSession (Pi SessionManager.createBranchedSession).
			const header = ctx.sessionManager.getHeader();
			if (!header || header.parentSession || !ctx.sessionManager.getSessionFile()) return;
		}
		if (session) {
			promptOptions = undefined;
			commandPromptOptions = undefined;
		}
		session = ctx;
		resetAgyContext();
		activity.attach(ctx);
		planWidget.attach(ctx);
		autonomousCards.setActivePiSession(piSessionId);
		if (readySessions.has(piSessionId)) registerPermissionFormatters(piSessionId);
		consideredDeferredTools.clear();
		handle.syncSession({ piSessionId, cwd: ctx.cwd });
		if (onAgy(ctx)) warnAgySafetyNotices(ctx);
	};

	const startup = Promise.withResolvers<void>();
	pi.on("session_start", (event, ctx) => {
		try {
			bindSession(ctx, event);
			syncTools(onAgy(ctx));
		} finally {
			startup.resolve();
		}
	});

	pi.on("session_before_switch", (_event, ctx) => {
		if (!onAgy(ctx)) return undefined;
		if (activity.isBusy() && ctx.hasUI) {
			ctx.ui.notify(
				"Antigravity still has running subagents or background tasks; switching sessions will clear local activity tracking.",
				"warning",
			);
		}
		return undefined;
	});

	pi.on("session_before_tree", (event, ctx) => {
		if (!onAgy(ctx)) return undefined;
		const targetEntry = ctx.sessionManager.getEntry(event.preparation.targetId);
		const isUserNavTarget =
			targetEntry !== undefined &&
			((targetEntry.type === "message" && targetEntry.message.role === "user") || targetEntry.type === "custom_message");
		const effectiveLeafId = isUserNavTarget ? (targetEntry.parentId ?? undefined) : event.preparation.targetId;
		if (event.preparation.userWantsSummary && !config.sideRequestModel?.trim()) {
			if (ctx.hasUI) {
				ctx.ui.notify(
					"Skipping /tree summary: sideRequestModel is not configured in agy-native.json (stateless summaries never run on Antigravity).",
					"warning",
				);
			}
		}
		if (!effectiveLeafId) return undefined;
		const branchToTarget = ctx.sessionManager.getBranch(effectiveLeafId);
		const targetMark = latestMark(branchToTarget);
		if (!targetMark) return undefined;
		const allMarks = agyEntryMarks(ctx.sessionManager.getEntries());
		const latestTs = allMarks
			.filter((m) => m.acpSessionId === targetMark.acpSessionId)
			.reduce((max, m) => Math.max(max, m.timestamp), -Infinity);
		if (targetMark.timestamp < latestTs && !targetMark.messageId && ctx.hasUI) {
			ctx.ui.notify(
				"Warning: target Antigravity turn has no messageId; continuing after /tree rewind may require /new.",
				"warning",
			);
		}
		return undefined;
	});

	pi.on("session_before_fork", (event, ctx) => {
		if (!onAgy(ctx)) return undefined;
		const position = (event as { position?: "before" | "at" }).position ?? "before";
		const selected = ctx.sessionManager.getEntry(event.entryId);
		const effectiveLeafId = position === "before" ? (selected?.parentId ?? undefined) : event.entryId;
		if (!effectiveLeafId) return undefined;
		const branchToEntry = ctx.sessionManager.getBranch(effectiveLeafId);
		const targetMark = latestMark(branchToEntry);
		if (!targetMark) return undefined;
		const allMarks = agyEntryMarks(ctx.sessionManager.getEntries());
		const latestTs = allMarks
			.filter((m) => m.acpSessionId === targetMark.acpSessionId)
			.reduce((max, m) => Math.max(max, m.timestamp), -Infinity);
		if (targetMark.timestamp < latestTs && !targetMark.messageId && ctx.hasUI) {
			ctx.ui.notify(
				"Warning: target Antigravity turn has no messageId; forking mid-branch may fail if agy cannot rewind.",
				"warning",
			);
		}
		return undefined;
	});

	pi.on("session_tree", (_event, ctx) => {
		resetAgyContext();
		activity.clear();
		planWidget.clear();
		handle.syncSession({ piSessionId: ctx.sessionManager.getSessionId(), cwd: ctx.cwd });
	});

	pi.on("model_select", (event, ctx) => {
		const isAgy = event.model.provider === AGY_PROVIDER_ID;
		syncTools(isAgy);
		if (!isAgy) {
			resetAgyContext();
			planWidget.clear();
			return;
		}
		if (event.previousModel?.provider === AGY_PROVIDER_ID) {
			if (event.model.id !== event.previousModel.id) resetAgyContext();
			return;
		}
		warnAgySafetyNotices(ctx);
		const handoff = describeAgyHandoff(branchConversationMessages(ctx.sessionManager.getBranch()));
		if (handoff) ctx.ui.notify(handoff.notice, "info");
	});

	// Never let Pi's cache warmer trigger side requests or bill sideRequestModel on agy-native.
	pi.on("cache_warming_decision", (_event, ctx) => {
		if (!onAgy(ctx)) return undefined;
		return { action: "stop" };
	});

	// Agy keeps the full conversation, so it is not sent Pi's compaction or pre-mark branch summaries.
	// Post-mark `/tree` branch summaries are forwarded once via `SessionView.branchSummaryAfterMark`.
	pi.on("context", (event, ctx) => {
		if (!onAgy(ctx)) return undefined;
		const messages = event.messages.filter((message) => message.role !== "compactionSummary" && message.role !== "branchSummary");
		return messages.length === event.messages.length ? undefined : { messages };
	});

	pi.on("session_before_compact", async (event, ctx) => {
		if (!onAgy(ctx)) return undefined;
		// Antigravity manages its own automatic checkpoints. Cancelling Pi's automatic threshold
		// and non-retry overflow compactions prevents Pi from wiping its local transcript with a
		// hollow placeholder on normal turns.
		if (event.reason === "threshold" || (event.reason === "overflow" && !event.willRetry)) {
			return { cancel: true };
		}
		// Fold files Antigravity edited/wrote into Pi's compaction details (Pi ignores preparation.fileOps
		// when an extension supplies `compaction`, so return `details` explicitly).
		const fileOps = collectAgyFileOps(event.branchEntries);
		const modifiedSet = new Set<string>([
			...(event.preparation?.fileOps?.edited ?? []),
			...(event.preparation?.fileOps?.written ?? []),
			...fileOps.edited,
			...fileOps.written,
		]);
		const readSet = new Set<string>(event.preparation?.fileOps?.read ?? []);
		for (const mod of modifiedSet) readSet.delete(mod);
		const details = { readFiles: [...readSet].sort(), modifiedFiles: [...modifiedSet].sort() };

		// Never fire ACP `/compact` inside `session_before_compact`: programmatic `ctx.compact()`
		// (e.g. from memory extensions) also emits `reason: "manual"`. Users compact Antigravity
		// explicitly with `/agy compact` (or `/agy run /compact`).
		const summary = event.reason === "overflow" && event.willRetry ? OVERFLOW_RECOVERY_SUMMARY : COMPACTION_SUMMARY;
		return {
			compaction: {
				summary,
				firstKeptEntryId: event.preparation.firstKeptEntryId,
				tokensBefore: event.preparation.tokensBefore,
				details,
			},
		};
	});

	pi.on("before_agent_start", (event, ctx) => {
		bindSession(ctx);
		promptOptions = event.systemPromptOptions;
		syncTools(onAgy(ctx));
	});

	pi.on("context_with_system", async (_event, ctx) => {
		if (handle.isYieldedForSteer() && !onAgy(ctx)) {
			handle.abandonParkedTurn("Pi is continuing on another provider.");
		}
		// Arm live request for direct agy-native models and Pi 1.11 virtual models that may route to agy-native.
		if (onAgy(ctx) || ctx.model?.api === "pi-virtual") {
			bindSession(ctx);
			const signal = ctx.signal;
			if (!session && signal) {
				// Pi awaits this hook before streaming. Let session_start settle fork ownership first.
				await Promise.race([startup.promise, aborted(signal, ctx)]);
				if (!session || signal.aborted || ctx.signal !== signal) return;
			}
			handle.expectLiveRequest(signal);
		}
	});

	pi.on("input", (event, ctx) => {
		if (
			onAgy(ctx) &&
			event.streamingBehavior === "steer" &&
			typeof ctx.isIdle === "function" &&
			!ctx.isIdle()
		) {
			handle.notifySteerInputQueued(() =>
				typeof ctx.hasPendingMessages === "function" ? ctx.hasPendingMessages() : false,
			);
			return { action: "continue" };
		}
		return undefined;
	});

	pi.on("agent_end", () => {
		if (handle.isYieldedForSteer()) return;
		handle.abandonParkedTurn();
	});

	pi.on("agent_settled", (event) => {
		if (event.aborted) {
			handle.abandonParkedTurn("Pi cancelled the turn.");
			activity.cancel();
			planWidget.clear();
			return;
		}
		handle.abandonParkedTurn();
	});

	pi.on("session_shutdown", async () => {
		session = undefined;
		startup.resolve();
		promptOptions = undefined;
		commandPromptOptions = undefined;
		readySessions.clear();
		disposeFormatters();
		activity.dispose();
		planWidget.dispose();
		autonomousCards.dispose();
		await handle.dispose();
	});
}
