/**
 * Pi extension entry point: registers the `agy-native` provider, which runs the
 * stock Antigravity agent (`agy acp`) and routes its tool calls through Pi.
 */

import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import {
	getAgentDir,
	type BuildSystemPromptOptions,
	type ExtensionAPI,
	type ExtensionContext,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { resolveAgyBinary } from "./acp-client.ts";
import { registerAgyCommands } from "./commands.ts";
import { loadAgyNativeConfig, selectMcpTools } from "./config.ts";
import { elicit } from "./elicitation.ts";
import {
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
import { describeAgyHandoff } from "./tos-policy.ts";
import { ActivityWidget } from "./activity-widget.ts";
import { isRecord, type AcpPermissionRequest } from "./acp-wire.ts";
import {
	agyEntryMarks,
	retiredAgySessions,
	RETIRED_SESSION_ENTRY_TYPE,
	type AgyEntryLike,
	type AgyTurnMark,
} from "./session-manager.ts";
import { approvalRenderers } from "./tool-renderers.ts";

const COMPACTION_SUMMARY = "Pi compacted its copy of this conversation without a summary. Antigravity keeps the full conversation in its own session.";

function createDebugLogger(cacheDir: string): (message: string) => void {
	const logPath = join(cacheDir, "debug.log");
	let target: "unopened" | "file" | "stderr" = "unopened";
	return (message) => {
		const line = `${new Date().toISOString()} [agy-native:${process.pid}] ${message}\n`;
		if (target !== "stderr") {
			try {
				if (target === "unopened") mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
				appendFileSync(logPath, line, { mode: 0o600 });
				target = "file";
				return;
			} catch (error) {
				target = "stderr";
				process.stderr.write(`[agy-native] Cannot write ${logPath}: ${error instanceof Error ? error.message : String(error)}\n`);
			}
		}
		process.stderr.write(line);
	};
}

function latestMark(entries: readonly AgyEntryLike[]): AgyTurnMark | undefined {
	let latest: AgyTurnMark | undefined;
	for (const mark of agyEntryMarks(entries)) {
		if (!latest || mark.timestamp >= latest.timestamp) latest = mark;
	}
	return latest;
}

function branchConversationMessages(entries: readonly SessionEntry[]): Message[] {
	return entries.flatMap<Message>((entry) => {
		if (entry.type !== "message") return [];
		const { message } = entry;
		return message.role === "system" || message.role === "user" || message.role === "assistant" || message.role === "toolResult"
			? message : [];
	});
}

export default function agyNativeExtension(pi: ExtensionAPI): void {
	const cacheDir = join(getAgentDir(), "cache", "agy-native");
	const log = process.env.PI_AGY_ACP_DEBUG === "1" ? createDebugLogger(cacheDir) : undefined;
	const configWarnings: string[] = [];
	const config = loadAgyNativeConfig(join(getAgentDir(), "agy-native.json"), log, configWarnings);
	log?.(`Loaded provider from ${import.meta.url} (mcpTools=${config.mcpTools.length}, permissions=${config.permissions}, sandbox=${config.sandbox})`);

	let session: ExtensionContext | undefined;
	// The permission extension may announce during its session_start before ours runs.
	const readySessions = new Set<string>();
	pi.events.on("permissions:ready", (event) => {
		if (isRecord(event) && typeof event.sessionId === "string") readySessions.add(event.sessionId);
	});
	// The run's prompt options; handlers that run after this one still edit the same object.
	let promptOptions: BuildSystemPromptOptions | undefined;

	const activity = new ActivityWidget();

	const promptAgyPermission = async (
		request: AcpPermissionRequest,
		signal: AbortSignal | undefined,
	): Promise<boolean | string> => {
		const ctx = session;
		if (!ctx?.hasUI) return false;
		const title = request.title?.trim() || (request.kind ? `Agy permission: ${request.kind}` : "Agy permission request");
		if (request.options.length > 0) {
			const labels = request.options.map((option) => option.name);
			const chosen = await ctx.ui.select(title, labels, { signal });
			if (chosen === undefined) return false;
			const match = request.options.find((option) => option.name === chosen);
			return match?.optionId ?? false;
		}
		const detail = request.rawInput !== undefined ? JSON.stringify(request.rawInput) : title;
		return await ctx.ui.confirm(title, detail, { signal });
	};

	const getAvailableTools = () => {
		const active = new Set(pi.getActiveTools());
		return pi.getAllTools().filter((tool) => tool.exposure !== "hidden" && active.has(tool.name));
	};

	const handle = createAgyNativeProvider({
		cacheDir,
		geminiDir: join(getAgentDir(), "agy-native"),
		log,
		isBusy: () => activity.isBusy(),
		onActivityUpdate: (sessionId, raw) => activity.handleUpdate(sessionId, raw),
		onActivitySession: (sessionId) => activity.setSession(sessionId),
		onActivityClear: () => activity.clear(),
		onSessionTitle: (title) => {
			if (!session || !onAgy(session) || pi.getSessionName()?.trim()) return;
			pi.setSessionName(title);
		},
		notify: (message) => session?.ui.notify(message, "warning"),
		mcpToolPatterns: config.mcpTools,
		permissions: config.permissions,
		sandbox: config.sandbox,
		processPerSession: config.processPerSession,
		idleReleaseMinutes: config.idleReleaseMinutes,
		forwardSlashCommands: config.forwardSlashCommands,
		sideRequestModel: config.sideRequestModel,
		resolveModel: (provider, id) => {
			const model = session?.modelRegistry.find(provider, id);
			// Pi 1.10 dist/core/virtual-models.js uses this API tag; isVirtualModel isn't exported.
			return model && { model, isVirtual: model.api === "pi-virtual" };
		},
		streamDelegated: (model, context, options) => {
			if (!session) throw new Error("No active Pi session for side request.");
			return session.modelRegistry.streamSimple(model, context, options);
		},
		canRequestPiApproval: () => !!session && (session.hasUI || readySessions.has(session.sessionManager.getSessionId())),
		mcpPreDetachMs: config.mcpPreDetachMs,
		mcpProgressIntervalMs: config.mcpProgressIntervalMs,
		watchdogIdleMs: config.watchdogIdleMs,
		agyMode: config.agyMode,
		contextWindow: config.contextWindow,
		onPermissionRequest: promptAgyPermission,
		onElicitationRequest: (request, turnSignal) => {
			const ctx = session;
			const signal = ctx?.signal;
			return elicit(request, ctx && {
				hasUI: ctx.hasUI, ui: ctx.ui, signal: signal && AbortSignal.any([signal, turnSignal]),
			});
		},
		getAvailableTools,
		getSystemPromptAppend: () =>
			promptOptions ? agyRoleInstructions(promptOptions, config.systemPromptSections) : undefined,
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
			const messages = branchConversationMessages(branch);
			const view: SessionView = {
				branchMark: latestMark(branch),
				branchMessages: messages,
				sessionFile: manager.getSessionFile(),
				sessionName: pi.getSessionName(),
				latestTimestamp: (acpSessionId: string) => latest.get(acpSessionId),
				retired: retiredAgySessions(all),
			};
			return view;
		},
	});

	pi.registerProvider(handle.provider);
	registerAgyCommands(pi, {
		configPath: join(getAgentDir(), "agy-native.json"),
		config,
		configWarnings,
		geminiDir: join(getAgentDir(), "agy-native"),
		cacheDir,
		debugLogPath: join(cacheDir, "debug.log"),
		resolveBinary: () => resolveAgyBinary(),
		exec: (command, args, options) => pi.exec(command, args, options),
		handle,
		getProjectedMcpTools: () => selectMcpTools(getAvailableTools(), config.mcpTools).map((tool) => tool.name),
		appendEntry: (customType, data) => pi.appendEntry(customType, data),
	});

	const run = (toolCallId: string, signal: AbortSignal | undefined) =>
		handle.runApprovedTool(toolCallId, signal).then((output) => ({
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
				subagent,
			}),
			defaultActive: false,
			exposure,
			...approvalRenderers(AGY_COMMAND_TOOL),
			execute: (toolCallId, _params, signal) => run(toolCallId, signal),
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
			defaultActive: false,
			exposure,
			...approvalRenderers(AGY_EDIT_TOOL),
			execute: (toolCallId, _params, signal) => run(toolCallId, signal),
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
			defaultActive: false,
			exposure,
			...approvalRenderers(AGY_WRITE_TOOL),
			execute: (toolCallId, _params, signal) => run(toolCallId, signal),
		});
		pi.registerTool({
			name: AGY_SEARCH_TOOL,
			label: "Agy web search",
			description: "A web search Antigravity wants to run. Only the agy-native provider calls this tool.",
			parameters: Type.Object({ query: Type.String({ description: "Search query" }), subagent }),
			defaultActive: false,
			exposure,
			...approvalRenderers(AGY_SEARCH_TOOL),
			execute: (toolCallId, _params, signal) => run(toolCallId, signal),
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
			defaultActive: false,
			exposure,
			...approvalRenderers(AGY_SUBAGENT_TOOL),
			execute: (toolCallId, _params, signal) => run(toolCallId, signal),
		});
		pi.registerTool({
			name: AGY_MESSAGE_TOOL,
			label: "Agy message",
			description: "A message between Antigravity's agent and its subagents. Only the agy-native provider calls this tool.",
			parameters: Type.Object({ arguments: agyArguments, subagent }),
			defaultActive: false,
			exposure,
			...approvalRenderers(AGY_MESSAGE_TOOL),
			execute: (toolCallId, _params, signal) => run(toolCallId, signal),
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
			defaultActive: false,
			exposure,
			...approvalRenderers(AGY_TASK_TOOL),
			execute: (toolCallId, _params, signal) => run(toolCallId, signal),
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
			defaultActive: false,
			exposure,
			...approvalRenderers(AGY_OTHER_TOOL),
			execute: (toolCallId, _params, signal) => run(toolCallId, signal),
		});
	};
	registerApprovalTools("hidden");
	let exposed = false;
	const activatedMcpTools = new Set<string>();
	const consideredDeferredTools = new Set<string>();

	/** The approval tools (in Pi permission mode) and projected deferred MCP tools run only for Agy. */
	const syncTools = (onAgy: boolean): void => {
		const exposeApproval = onAgy && config.permissions === "pi";
		if (exposed !== exposeApproval) {
			exposed = exposeApproval;
			registerApprovalTools(exposeApproval ? "direct" : "hidden");
		}
		const active = new Set(pi.getActiveTools());
		const before = active.size;
		if (onAgy) {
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
			if (onAgy && activatedMcpTools.size > 0) {
				const applied = new Set(pi.getActiveTools());
				for (const name of [...activatedMcpTools]) {
					if (!applied.has(name)) activatedMcpTools.delete(name);
				}
			}
		}
	};
	const onAgy = (ctx: ExtensionContext): boolean => ctx.model?.provider === AGY_PROVIDER_ID;

	pi.on("session_start", (event, ctx) => {
		session = ctx;
		activity.attach(ctx);
		if (event.reason === "fork") {
			const ids = [...new Set(agyEntryMarks(ctx.sessionManager.getEntries()).map((mark) => mark.acpSessionId))];
			if (ids.length > 0) pi.appendEntry(RETIRED_SESSION_ENTRY_TYPE, { acpSessionIds: ids });
		}
		consideredDeferredTools.clear();
		handle.syncSession({ piSessionId: ctx.sessionManager.getSessionId(), cwd: ctx.cwd });
		syncTools(onAgy(ctx));
	});

	pi.on("session_tree", (_event, ctx) => {
		activity.clear();
		handle.syncSession({ piSessionId: ctx.sessionManager.getSessionId(), cwd: ctx.cwd });
	});

	pi.on("model_select", (event, ctx) => {
		syncTools(event.model.provider === AGY_PROVIDER_ID);
		if (event.model.provider !== AGY_PROVIDER_ID) return;
		if (event.previousModel?.provider === AGY_PROVIDER_ID) return;
		const handoff = describeAgyHandoff(branchConversationMessages(ctx.sessionManager.getBranch()));
		if (handoff) ctx.ui.notify(handoff.notice, "info");
	});

	// Agy keeps the full conversation, so it is not sent the fixed summary written below.
	pi.on("context", (event, ctx) => {
		if (!onAgy(ctx)) return undefined;
		const messages = event.messages.filter((message) => message.role !== "compactionSummary" && message.role !== "branchSummary");
		return messages.length === event.messages.length ? undefined : { messages };
	});

	pi.on("session_before_compact", async (event, ctx) => {
		if (!onAgy(ctx)) return undefined;
		let summary = COMPACTION_SUMMARY;
		if (event.reason === "manual") {
			try {
				const agySummary = await handle.compactSession({
					customInstructions: event.customInstructions,
					signal: event.signal,
				});
				if (event.signal.aborted) return { cancel: true };
				if (agySummary) summary = agySummary;
			} catch (error) {
				if (event.signal.aborted) return { cancel: true };
				const message = error instanceof Error ? error.message : String(error);
				log?.(`ACP /compact failed: ${message}`);
				ctx.ui.notify(`Antigravity /compact failed (${message}); compacted Pi transcript only.`, "warning");
			}
		}
		return {
			compaction: {
				summary,
				firstKeptEntryId: event.preparation.firstKeptEntryId,
				tokensBefore: event.preparation.tokensBefore,
			},
		};
	});

	pi.on("before_agent_start", (event, ctx) => {
		promptOptions = event.systemPromptOptions;
		syncTools(onAgy(ctx));
	});

	pi.on("context_with_system", (_event, ctx) => {
		handle.expectLiveRequest(ctx.signal);
	});

	pi.on("agent_end", () => {
		handle.abandonParkedTurn();
	});

	pi.on("agent_settled", (event) => {
		if (event.aborted) {
			handle.abandonParkedTurn("Pi cancelled the turn.");
			activity.cancel();
			return;
		}
		handle.abandonParkedTurn();
	});

	pi.on("session_shutdown", async () => {
		session = undefined;
		readySessions.clear();
		activity.dispose();
		await handle.dispose();
	});
}
