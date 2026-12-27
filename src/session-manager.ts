import type { Api, Message, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import type { AcpMcpServerHttp, AcpSessionStartOptions, AcpTransport } from "./acp-client.ts";
import {
	isRecord,
	type AcpAvailableCommand,
	type AcpPromptResult,
	type AcpSessionConfig,
	type AcpSessionSummary,
	type AcpSessionUpdate,
	type AcpTierInfo,
	type AcpUsage,
} from "./acp-wire.ts";
import type { AgyMode } from "./config.ts";
import { terminalAcpError, WarningLineFilter } from "./errors.ts";
import { supportsMidBranchForkVersion } from "./log-monitor.ts";
import { AGY_PROVIDER_ID, applySessionModelAndThinking } from "./models.ts";
import { errorMessage, newAssistantMessage } from "./stream-writer.ts";

/** `responseId` prefix naming the Agy session that produced a reply. */
export const SESSION_RESPONSE_PREFIX = "agy:";
/** Custom entry recording an Agy session loaded into a fresh Pi branch. */
export const LOADED_SESSION_ENTRY_TYPE = "agy-native-loaded";
/** Loaded-session markers sort before every real message timestamp (including 0 in tests). */
export const LOADED_SESSION_MARK_TIMESTAMP = -1;
/** Custom entry recording Agy sessions a forked Pi session must not continue. */
export const RETIRED_SESSION_ENTRY_TYPE = "agy-native-retired";
/** Custom entry recording an explicit Antigravity checkpoint compaction for durable TUI display. */
export const COMPACTED_SESSION_ENTRY_TYPE = "agy-native-compacted";

export type CompactSkipReason =
	| "turn_active"
	| "no_session"
	| "incompatible"
	| "rewound"
	| "retired"
	| "unrecoverable"
	| "unsupported";

export interface CompactContextUsage {
	used: number;
	size: number;
}

export type CompactSessionResult =
	| {
			status: "compacted";
			sessionId: string;
			summary?: string;
			contextUsage?: CompactContextUsage;
			turnUsage?: AcpUsage;
			durationMs: number;
	  }
	| { status: "skipped"; reason: CompactSkipReason; detail: string }
	| { status: "cancelled" }
	| { status: "error"; message: string };

/** An Agy reply on the Pi branch and its optional ACP fork point. */
export interface AgyTurnMark {
	acpSessionId: string;
	timestamp: number;
	messageId?: string;
}

export interface AgyEntryLike {
	type: string;
	message?: unknown;
	customType?: string;
	data?: unknown;
}

function canonicalDir(dirPath: string): string {
	const resolved = resolve(dirPath);
	try {
		return realpathSync(resolved);
	} catch {
		return resolved;
	}
}

export function agyTurnMark(message: Message): AgyTurnMark | undefined {
	if (message.role !== "assistant" || message.provider !== AGY_PROVIDER_ID) return undefined;
	if (message.stopReason === "error" || message.stopReason === "aborted") return undefined;
	const id = message.responseId;
	if (!id?.startsWith(SESSION_RESPONSE_PREFIX)) return undefined;
	const value = id.slice(SESSION_RESPONSE_PREFIX.length);
	const separator = value.indexOf("@");
	const acpSessionId = separator < 0 ? value : value.slice(0, separator);
	const messageId = separator < 0 ? undefined : value.slice(separator + 1);
	return { acpSessionId, timestamp: message.timestamp, ...(messageId ? { messageId } : {}) };
}

/** Agy replies and loaded-session markers on a Pi branch, in entry order. */
export function agyEntryMarks(entries: readonly AgyEntryLike[]): AgyTurnMark[] {
	const marks: AgyTurnMark[] = [];
	for (const entry of entries) {
		if (entry.type === "message" && isRecord(entry.message)) {
			const mark = agyTurnMark(entry.message as unknown as Message);
			if (mark) marks.push(mark);
		} else if (
			entry.type === "custom" &&
			entry.customType === LOADED_SESSION_ENTRY_TYPE &&
			isRecord(entry.data) &&
			typeof entry.data.acpSessionId === "string" &&
			entry.data.acpSessionId.length > 0
		) {
			const timestamp = typeof entry.data.timestamp === "number" && Number.isFinite(entry.data.timestamp)
				? entry.data.timestamp
				: LOADED_SESSION_MARK_TIMESTAMP;
			const messageId =
				typeof entry.data.messageId === "string" && entry.data.messageId.length > 0
					? entry.data.messageId
					: undefined;
			marks.push({ acpSessionId: entry.data.acpSessionId, timestamp, ...(messageId ? { messageId } : {}) });
		}
	}
	return marks;
}

/** Agy sessions a forked Pi session must not continue (they can still be forked from). */
export function retiredAgySessions(entries: readonly AgyEntryLike[]): Set<string> {
	const retired = new Set<string>();
	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== RETIRED_SESSION_ENTRY_TYPE || !isRecord(entry.data)) continue;
		const ids = entry.data.acpSessionIds;
		if (Array.isArray(ids)) for (const id of ids) if (typeof id === "string") retired.add(id);
	}
	return retired;
}

/** Agy sessions retired because they are dead/overflowed (cannot be resumed or forked; must start fresh with handoff). */
export function unrecoverableAgySessions(entries: readonly AgyEntryLike[]): Set<string> {
	const dead = new Set<string>();
	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== RETIRED_SESSION_ENTRY_TYPE || !isRecord(entry.data)) continue;
		if (entry.data.unrecoverable !== true) continue;
		const ids = entry.data.acpSessionIds;
		if (Array.isArray(ids)) for (const id of ids) if (typeof id === "string") dead.add(id);
	}
	return dead;
}

/** What the Pi session file says about Agy sessions, beyond the messages in the request. */
export interface SessionView {
	/** Explicit refusal reason (if a caller wants to block ACP startup). */
	incompatibleReason?: string;
	/** The newest Agy reply on the current branch, even if compaction dropped it from the request. */
	branchMark: AgyTurnMark | undefined;
	/** Full branch conversation messages (including turns hidden by Pi compaction). */
	branchMessages?: readonly Message[];
	/** Branch summary text created by `/tree` after the latest Agy turn mark (delivered once). */
	branchSummaryAfterMark?: string;
	/** Path to the current Pi session file, if persisted on disk. */
	sessionFile?: string;
	/** Display name of the current Pi session, if set. */
	sessionName?: string;
	/** The newest Agy reply anywhere in the session file for this Agy session. */
	latestTimestamp(acpSessionId: string): number | undefined;
	/** Agy sessions this Pi session must not continue (they belong to the session it was forked from). */
	retired: ReadonlySet<string>;
	/** Agy sessions retired due to fatal overflow/404 (must start a fresh ACP session with handoff, not fork). */
	unrecoverable?: ReadonlySet<string>;
}

function viewFromMessages(messages: readonly Message[]): SessionView {
	const marks = messages.flatMap((message) => agyTurnMark(message) ?? []);
	return {
		branchMark: marks.at(-1),
		latestTimestamp: (acpSessionId) =>
			marks.filter((mark) => mark.acpSessionId === acpSessionId).at(-1)?.timestamp,
		retired: new Set(),
	};
}

interface BoundSession {
	acpSessionId: string;
	lastModelId?: string;
	lastThoughtLevel?: string;
	lastModel?: Model<Api>;
	lastReasoning?: SimpleStreamOptions["reasoning"];
	tier?: AcpTierInfo;
	systemPromptApplied?: boolean;
}

export interface SessionManagerOptions {
	/** Agy's config and conversation folder for the `agy acp` Pi starts, kept apart from `~/.gemini`. */
	geminiDir: string;
	agyMode?: AgyMode;
	/** Additional workspace directories passed on session open/resume/fork/load when supported. */
	additionalDirs?: readonly string[];
	/** Minutes before releasing the idle worker; defaults to 30, 0 disables. */
	idleReleaseMinutes?: number;
	idleReleaseMs?: number;
	isBusy?: () => boolean;
	getSessionView?: () => SessionView | undefined;
	/** Text appended to Agy's own system prompt for the conversation's session. */
	getSystemPromptAppend?: () => string | undefined;
	/** Receives Agy's server-side context window occupancy from ACP `usage_update` during internal commands. */
	onContextUsage?: (usage: { used: number; size: number; sessionId: string }) => void;
	log?: (message: string) => void;
}

export class AgySessionDivergedError extends Error {
	constructor(reason: string) {
		super(`Antigravity could not fork at this point: ${reason}. Start a new conversation with /new.`);
		this.name = "AgySessionDivergedError";
	}
}

export interface SessionAcquisition {
	kind: "ready";
	transport: AcpTransport;
	sessionId: string;
	continuedFrom?: AgyTurnMark;
	appliedModelId?: string;
	appliedThoughtLevel?: string;
}

export interface LoadedSessionReplay {
	sessionId: string;
	mode?: string;
	title?: string;
	replayUpdates?: AcpSessionUpdate[];
}

export class SessionManager {
	private readonly options: SessionManagerOptions;
	private readonly createTransport: () => Promise<AcpTransport>;
	private readonly temporarySessions = new Set<{ sessionId?: string }>();
	private readonly internalCommandSessions = new Set<string>();
	private internalCommandInFlight: Promise<unknown> | null = null;
	private boundSession: BoundSession | undefined;
	private transport: AcpTransport | undefined;
	private idleTimer: NodeJS.Timeout | undefined;
	private defaultMode: AgyMode | undefined;
	private sessionMode: AgyMode | undefined;
	private cachedCommands: readonly AcpAvailableCommand[] = [];
	cwd = process.cwd();

	constructor(options: SessionManagerOptions, createTransport: () => Promise<AcpTransport>) {
		this.options = options;
		this.defaultMode = options.agyMode;
		this.createTransport = createTransport;
	}

	private effectiveMode(): AgyMode | undefined {
		return this.sessionMode ?? this.defaultMode;
	}

	clearSessionMode(): void {
		this.sessionMode = undefined;
	}

	setDefaultMode(mode: AgyMode): void {
		this.defaultMode = mode;
	}

	async getTransport(): Promise<AcpTransport> {
		this.transport ??= await this.createTransport();
		return this.transport;
	}

	isTemporary(sessionId: string): boolean {
		for (const session of this.temporarySessions) if (session.sessionId === sessionId) return true;
		return false;
	}

	/** Drops stale `boundSession` when the underlying `agy acp` process crashed or disconnected. */
	private ensureBoundSessionAlive(): void {
		if (this.boundSession && this.transport?.isConnected?.() === false) {
			this.boundSession = undefined;
		}
	}

	/** Reconciles `boundSession` after a Pi session switch or `/tree` navigation. */
	reconcileBoundSession(): void {
		this.ensureBoundSessionAlive();
		if (!this.boundSession) return;
		const view = this.options.getSessionView?.();
		const mark = view?.branchMark;
		const matchesBranch =
			mark !== undefined &&
			mark.acpSessionId === this.boundSession.acpSessionId &&
			view !== undefined &&
			view.latestTimestamp(mark.acpSessionId) === mark.timestamp &&
			!view.retired.has(mark.acpSessionId) &&
			!view.unrecoverable?.has(mark.acpSessionId);
		if (!matchesBranch) {
			void this.closeBoundSession().catch(() => {});
		}
	}

	isInternalPromptActive(sessionId: string): boolean {
		return this.internalCommandSessions.has(sessionId);
	}

	private async awaitInternalCommands(signal?: AbortSignal): Promise<void> {
		while (this.internalCommandInFlight) {
			if (signal?.aborted) throw new Error("Request was aborted");
			const current = this.internalCommandInFlight;
			if (!signal) {
				await current;
				continue;
			}
			await new Promise<void>((resolvePromise, rejectPromise) => {
				const onAbort = () => rejectPromise(new Error("Request was aborted"));
				signal.addEventListener("abort", onAbort, { once: true });
				current.then(
					() => {
						signal.removeEventListener("abort", onAbort);
						resolvePromise();
					},
					() => {
						signal.removeEventListener("abort", onAbort);
						resolvePromise();
					},
				);
			});
		}
	}

	private async withInternalCommand<T>(
		sessionId: string,
		run: () => Promise<T>,
		signal?: AbortSignal,
	): Promise<T> {
		const previous = this.internalCommandInFlight ?? Promise.resolve();
		let releaseLock!: () => void;
		const myLock = new Promise<void>((resolvePromise) => {
			releaseLock = resolvePromise;
		});
		const tail = previous.then(() => myLock);
		this.internalCommandInFlight = tail;
		try {
			await previous;
			if (signal?.aborted) throw new Error("Request was aborted");
			this.internalCommandSessions.add(sessionId);
			try {
				return await run();
			} finally {
				this.internalCommandSessions.delete(sessionId);
			}
		} finally {
			releaseLock();
			if (this.internalCommandInFlight === tail) this.internalCommandInFlight = null;
		}
	}

	isBound(sessionId: string): boolean {
		this.ensureBoundSessionAlive();
		return this.boundSession?.acpSessionId === sessionId;
	}

	/** Side requests and model discovery never replace the conversation's bound session. */
	async withTemporarySession<T>(
		signal: AbortSignal | undefined,
		run: (session: { transport: AcpTransport; sessionId: string; config: AcpSessionConfig }) => T | Promise<T>,
	): Promise<T> {
		// Protect the worker from idle release during session/new and session/close too.
		const temporary: { sessionId?: string } = {};
		this.temporarySessions.add(temporary);
		try {
			const transport = await this.getTransport();
			const { sessionId, config } = await transport.createSession({ cwd: this.cwd, signal });
			temporary.sessionId = sessionId;
			try {
				await this.applyMode(transport, sessionId, signal);
				return await run({ transport, sessionId, config });
			} finally {
				transport.setUpdateListener(sessionId, undefined);
				await transport.closeSession(sessionId);
			}
		} finally {
			this.temporarySessions.delete(temporary);
		}
	}

	private async applyMode(transport: AcpTransport, sessionId: string, signal?: AbortSignal): Promise<void> {
		const mode = this.effectiveMode();
		if (!mode) return;
		if (!transport.setMode) throw new Error("agy acp does not support session modes.");
		await transport.setMode(sessionId, mode, signal);
	}

	getSessionStatus(): {
		sessionId?: string;
		mode?: string;
		configuredMode?: AgyMode;
		binaryUpdated?: boolean;
		tier?: AcpTierInfo;
	} {
		this.ensureBoundSessionAlive();
		const session = this.boundSession;
		const liveConfig = session ? this.transport?.sessionConfig(session.acpSessionId) : undefined;
		const liveMode = liveConfig?.mode?.currentValue;
		const mode = liveMode ?? this.effectiveMode();
		const tier = liveConfig?.tier ?? session?.tier;
		const binaryUpdated = this.transport?.isBinaryStale?.() === true;
		return {
			...(session ? { sessionId: session.acpSessionId } : {}),
			...(mode ? { mode } : {}),
			...(this.defaultMode ? { configuredMode: this.defaultMode } : {}),
			...(binaryUpdated ? { binaryUpdated: true } : {}),
			...(tier ? { tier } : {}),
		};
	}

	async retireBoundSession(sessionId: string): Promise<void> {
		if (this.boundSession?.acpSessionId === sessionId) {
			await this.closeBoundSession();
		}
	}

	noteAvailableCommands(commands: readonly AcpAvailableCommand[]): void {
		if (commands.length > 0) this.cachedCommands = commands;
	}

	getCachedAvailableCommands(): readonly AcpAvailableCommand[] {
		const live = this.boundSession ? this.transport?.availableCommands?.(this.boundSession.acpSessionId) : undefined;
		if (live && live.length > 0) {
			this.cachedCommands = live;
			return live;
		}
		return this.cachedCommands;
	}

	async getAvailableCommands(signal?: AbortSignal): Promise<readonly AcpAvailableCommand[]> {
		this.ensureBoundSessionAlive();
		if (this.boundSession && this.transport) {
			const cmds = (await this.waitForAvailableCommands(this.transport, this.boundSession.acpSessionId, 500, signal)) ?? [];
			this.noteAvailableCommands(cmds);
			return cmds;
		}
		return await this.withTemporarySession(signal, async ({ transport, sessionId }) => {
			const cmds = (await this.waitForAvailableCommands(transport, sessionId, 1_500, signal)) ?? [];
			this.noteAvailableCommands(cmds);
			return cmds;
		});
	}

	async runSlashCommand(
		commandText: string,
		options: { ensureMcpServers?: () => Promise<AcpMcpServerHttp[]>; signal?: AbortSignal } = {},
	): Promise<{ text: string; sessionId: string }> {
		const trimmed = commandText.trim();
		const normalized = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
		const name = normalized.slice(1).split(/\s+/, 1)[0]?.trim();
		if (!name) throw new Error("Provide a slash command name, e.g. /agy run /usage.");

		this.clearIdleTimer();
		this.ensureBoundSessionAlive();
		try {
			const transport = await this.getTransport();
			let sessionId = this.boundSession?.acpSessionId;
			let opened = false;
			if (!sessionId) {
				const view = this.options.getSessionView?.();
				const mark = view?.branchMark;
				if (
					mark &&
					view &&
					view.latestTimestamp(mark.acpSessionId) === mark.timestamp &&
					!view.retired.has(mark.acpSessionId) &&
					!view.unrecoverable?.has(mark.acpSessionId)
				) {
					const mcpServers = await options.ensureMcpServers?.();
					const systemPromptAppend = this.options.getSystemPromptAppend?.();
					await transport.resumeSession({
						sessionId: mark.acpSessionId,
						cwd: this.cwd,
						systemPromptAppend,
						mcpServers,
						signal: options.signal,
					});
					await this.applyMode(transport, mark.acpSessionId, options.signal);
					const cfg = transport.sessionConfig(mark.acpSessionId);
					this.boundSession = {
						acpSessionId: mark.acpSessionId,
						tier: cfg?.tier,
						systemPromptApplied: Boolean(systemPromptAppend),
					};
					sessionId = mark.acpSessionId;
					opened = true;
				}
			}
			if (!sessionId) {
				throw new Error("No active Antigravity session yet. Send a message first or run /agy commands.");
			}
			const commands = await this.waitForAvailableCommands(transport, sessionId, opened ? 1_500 : 250, options.signal);
			if (!commands?.some((cmd) => cmd.name === name)) {
				const advertised = commands?.map((cmd) => `/${cmd.name}`).join(", ") || "none";
				throw new Error(`Antigravity did not advertise '/${name}'. Available: ${advertised}.`);
			}
			const isBareCompact = normalized === "/compact";
			const chunks: string[] = [];
			await this.withInternalCommand(
				sessionId,
				async () => {
					transport.setUpdateListener(sessionId, (update) => {
						if (update.type === "agent_message_chunk") chunks.push(update.text);
						else if (!isBareCompact && update.type === "usage_update" && update.size > 0) {
							this.options.onContextUsage?.({ used: Math.max(0, update.used), size: update.size, sessionId });
						}
					});
					try {
						await transport.prompt({ sessionId, prompt: [{ type: "text", text: normalized }], signal: options.signal });
					} finally {
						transport.setUpdateListener(sessionId, undefined);
					}
				},
				options.signal,
			);
			return { text: chunks.join("").trim(), sessionId };
		} finally {
			this.scheduleIdleRelease();
		}
	}

	/**
	 * Asks a quick side question in a throwaway `session/fork` of the current Agy conversation,
	 * leaving the main session history and prefix cache completely untouched.
	 */
	async askBtw(question: string, signal?: AbortSignal): Promise<{ text: string; sourceSessionId: string }> {
		const trimmed = question.trim();
		if (!trimmed) throw new Error("Provide a question, e.g. /agy btw what files did we edit?");
		this.ensureBoundSessionAlive();
		const view = this.options.getSessionView?.();
		const mark = view?.branchMark;
		const sourceSessionId = mark?.acpSessionId ?? this.boundSession?.acpSessionId;
		if (!sourceSessionId || view?.unrecoverable?.has(sourceSessionId)) {
			throw new Error("No Antigravity session to branch from yet. Start a conversation first.");
		}
		const atTip = !mark || !view || view.latestTimestamp(mark.acpSessionId) === mark.timestamp;
		const forkMessageId = !atTip && mark?.messageId ? mark.messageId : undefined;
		if (!atTip && !forkMessageId) {
			throw new Error("Cannot run /agy btw mid-branch without a messageId anchor (would leak later turns from the session tip).");
		}
		this.clearIdleTimer();
		const temporary: { sessionId?: string } = {};
		this.temporarySessions.add(temporary);
		try {
			const transport = await this.getTransport();
			const info = transport.agentInfo?.() ?? await transport.ensureReady(signal);
			if (info.supportsFork === false || !transport.forkSession) {
				throw new Error("agy acp does not support session/fork.");
			}
			if (forkMessageId && !supportsMidBranchForkVersion(info.name, info.version)) {
				throw new Error(`agy ${info.version} does not support mid-branch session/fork for /agy btw.`);
			}
			const { sessionId: forkId } = await transport.forkSession({
				sessionId: sourceSessionId,
				cwd: this.cwd,
				mcpServers: [],
				additionalDirectories: this.options.additionalDirs,
				...(forkMessageId ? { messageId: forkMessageId } : {}),
				signal,
			});
			temporary.sessionId = forkId;
			try {
				const chunks: string[] = [];
				transport.setUpdateListener(forkId, (update) => {
					if (update.type === "agent_message_chunk") chunks.push(update.text);
				});
				const result = await transport.prompt({
					sessionId: forkId,
					prompt: [{ type: "text", text: trimmed }],
					signal,
				});
				if (result.stopReason === "cancelled" || signal?.aborted) {
					throw new Error("Request was aborted");
				}
				return { text: chunks.join("").trim() || "(no response)", sourceSessionId };
			} finally {
				transport.setUpdateListener(forkId, undefined);
				await transport.closeSession(forkId);
			}
		} finally {
			this.temporarySessions.delete(temporary);
			this.scheduleIdleRelease();
		}
	}

	async logout(signal?: AbortSignal): Promise<void> {
		const transport = await this.getTransport();
		const info = transport.agentInfo?.() ?? await transport.ensureReady(signal);
		if (!transport.logout || info.supportsLogout === false) {
			throw new Error("agy acp does not advertise auth/logout.");
		}
		await transport.logout(signal);
		await this.dispose();
	}

	/** Switches the bound session through ACP when present; updates defaultMode only when `persist` is true. */
	async changeMode(mode: AgyMode, signal?: AbortSignal, persist = false): Promise<{ sessionId?: string; mode: string }> {
		this.ensureBoundSessionAlive();
		const session = this.boundSession;
		const transport = this.transport;
		if (session && transport) {
			if (!transport.setMode) throw new Error("agy acp does not support session modes.");
			const config = await transport.setMode(session.acpSessionId, mode, signal);
			this.sessionMode = mode;
			if (persist) this.defaultMode = mode;
			return { sessionId: session.acpSessionId, mode: config?.mode?.currentValue ?? mode };
		}
		this.sessionMode = mode;
		if (persist) this.defaultMode = mode;
		return { mode };
	}

	async listSessions(cwd: string, signal?: AbortSignal): Promise<AcpSessionSummary[]> {
		const transport = await this.getTransport();
		const info = transport.agentInfo?.() ?? await transport.ensureReady(signal);
		if (info.supportsList === false || !transport.listSessions) {
			throw new Error("agy acp does not support session/list.");
		}
		const sessions = await transport.listSessions({ cwd, signal });
		const targetDir = canonicalDir(cwd);
		return sessions.filter(
			(session) =>
				session.cwd !== undefined &&
				(session.cwd === cwd || resolve(session.cwd) === resolve(cwd) || canonicalDir(session.cwd) === targetDir),
		);
	}

	private async waitForAvailableCommands(
		transport: AcpTransport,
		sessionId: string,
		waitMs: number,
		signal?: AbortSignal,
	): Promise<readonly AcpAvailableCommand[] | undefined> {
		if (!transport.availableCommands) return undefined;
		const immediate = transport.availableCommands(sessionId);
		if (immediate !== undefined || waitMs <= 0 || signal?.aborted) return immediate;
		// Prefer additive observers so calling `/agy commands` mid-turn never clobbers the active turn's listener.
		if (transport.observeSessionUpdates) {
			return await new Promise<readonly AcpAvailableCommand[] | undefined>((resolvePromise) => {
				let settled = false;
				let disposeObserver: (() => void) | undefined;
				const finish = (value: readonly AcpAvailableCommand[] | undefined) => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					signal?.removeEventListener("abort", onAbort);
					disposeObserver?.();
					resolvePromise(value);
				};
				const onAbort = () => finish(undefined);
				const timer = setTimeout(() => finish(transport.availableCommands?.(sessionId)), waitMs);
				timer.unref();
				signal?.addEventListener("abort", onAbort, { once: true });
				disposeObserver = transport.observeSessionUpdates!((sid, update) => {
					if (sid === sessionId && update?.type === "available_commands_update") finish(update.commands);
				});
				const afterRegister = transport.availableCommands?.(sessionId);
				if (afterRegister !== undefined) finish(afterRegister);
			});
		}
		// Never overwrite setUpdateListener on a bound session while a turn or internal command is running.
		if (this.boundSession?.acpSessionId === sessionId && (this.options.isBusy?.() || this.internalCommandSessions.has(sessionId))) {
			return transport.availableCommands?.(sessionId);
		}
		return await new Promise<readonly AcpAvailableCommand[] | undefined>((resolvePromise) => {
			let settled = false;
			const finish = (value: readonly AcpAvailableCommand[] | undefined) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				transport.setUpdateListener(sessionId, undefined);
				resolvePromise(value);
			};
			const onAbort = () => finish(undefined);
			const timer = setTimeout(() => finish(transport.availableCommands?.(sessionId)), waitMs);
			timer.unref();
			signal?.addEventListener("abort", onAbort, { once: true });
			transport.setUpdateListener(sessionId, (update) => {
				if (update.type === "available_commands_update") finish(update.commands);
			});
			const afterRegister = transport.availableCommands?.(sessionId);
			if (afterRegister !== undefined) finish(afterRegister);
		});
	}

	/** Queries live quota/context via ACP `/usage` only when a bound session is already open (never spawns a cold session). */
	async queryBoundUsage(signal?: AbortSignal): Promise<{ text: string; sessionId: string } | undefined> {
		this.ensureBoundSessionAlive();
		if (!this.boundSession || !this.transport || this.internalCommandInFlight) return undefined;
		const transport = this.transport;
		const sessionId = this.boundSession.acpSessionId;
		const commands = await this.waitForAvailableCommands(transport, sessionId, 0, signal);
		if (!commands?.some((command) => command.name === "usage")) return undefined;
		const chunks: string[] = [];
		await this.withInternalCommand(
			sessionId,
			async () => {
				transport.setUpdateListener(sessionId, (update) => {
					if (update.type === "agent_message_chunk") chunks.push(update.text);
				});
				try {
					await transport.prompt({ sessionId, prompt: [{ type: "text", text: "/usage" }], signal });
				} finally {
					transport.setUpdateListener(sessionId, undefined);
				}
			},
			signal,
		);
		const text = chunks.join("").trim();
		return text ? { text, sessionId } : undefined;
	}

	/** Queries live quota/context via ACP `/usage` only when the server advertises `usage` in `available_commands_update`. */
	async queryUsage(signal?: AbortSignal): Promise<{ text: string; sessionId?: string } | undefined> {
		this.ensureBoundSessionAlive();
		const runOnSession = async (
			transport: AcpTransport,
			sessionId: string,
			waitMs: number,
		): Promise<string | undefined> => {
			const commands = await this.waitForAvailableCommands(transport, sessionId, waitMs, signal);
			if (commands) this.noteAvailableCommands(commands);
			if (!commands?.some((command) => command.name === "usage")) return undefined;
			const chunks: string[] = [];
			await this.withInternalCommand(
				sessionId,
				async () => {
					transport.setUpdateListener(sessionId, (update) => {
						if (update.type === "agent_message_chunk") chunks.push(update.text);
					});
					try {
						await transport.prompt({ sessionId, prompt: [{ type: "text", text: "/usage" }], signal });
					} finally {
						transport.setUpdateListener(sessionId, undefined);
					}
				},
				signal,
			);
			const text = chunks.join("").trim();
			return text || undefined;
		};

		if (this.boundSession && this.transport) {
			const text = await runOnSession(this.transport, this.boundSession.acpSessionId, 0);
			return text ? { text, sessionId: this.boundSession.acpSessionId } : undefined;
		}
		const text = await this.withTemporarySession(signal, ({ transport, sessionId }) =>
			runOnSession(transport, sessionId, 1_500),
		);
		return text ? { text } : undefined;
	}

	/** Runs ACP `/compact` on the active branch's Agy session only when the server advertises `compact`. */
	async compactSession(
		options: {
			customInstructions?: string;
			ensureMcpServers?: () => Promise<AcpMcpServerHttp[]>;
			model?: Model<Api>;
			reasoning?: SimpleStreamOptions["reasoning"];
			signal?: AbortSignal;
			onPhase?: (phase: "resuming" | "compacting") => void;
		} = {},
	): Promise<CompactSessionResult> {
		if (options.signal?.aborted) return { status: "cancelled" };
		const view = this.options.getSessionView?.();
		if (view?.incompatibleReason) {
			return { status: "skipped", reason: "incompatible", detail: view.incompatibleReason };
		}

		let targetSessionId: string | undefined;
		if (view) {
			const mark = view.branchMark;
			if (!mark) {
				return {
					status: "skipped",
					reason: "no_session",
					detail: "Nothing to compact yet (no Antigravity response on this branch).",
				};
			}
			if (view.unrecoverable?.has(mark.acpSessionId)) {
				return {
					status: "skipped",
					reason: "unrecoverable",
					detail: "The previous Antigravity session can no longer be resumed; your next prompt will start a fresh session with a handoff.",
				};
			}
			if (view.retired.has(mark.acpSessionId)) {
				return {
					status: "skipped",
					reason: "retired",
					detail: "This branch was forked from an earlier Antigravity session; send a message first to open the forked session.",
				};
			}
			const atTip = view.latestTimestamp(mark.acpSessionId) === mark.timestamp;
			if (!atTip) {
				return {
					status: "skipped",
					reason: "rewound",
					detail: "Cannot compact a rewound branch; send a message first to fork from this point.",
				};
			}
			targetSessionId = mark.acpSessionId;
		} else {
			targetSessionId = this.boundSession?.acpSessionId;
		}
		if (!targetSessionId) {
			return {
				status: "skipped",
				reason: "no_session",
				detail: "Nothing to compact yet (no active Antigravity session).",
			};
		}

		const startedAt = Date.now();
		this.clearIdleTimer();
		this.ensureBoundSessionAlive();
		try {
			const transport = await this.getTransport();
			let resumed = false;
			if (this.boundSession?.acpSessionId !== targetSessionId) {
				options.onPhase?.("resuming");
				const previousModel = this.boundSession?.lastModel;
				const previousReasoning = this.boundSession?.lastReasoning;
				const mcpServers = await options.ensureMcpServers?.();
				const systemPromptAppend = this.options.getSystemPromptAppend?.();
				await this.closeBoundSession();
				await transport.resumeSession({
					sessionId: targetSessionId,
					cwd: this.cwd,
					systemPromptAppend,
					mcpServers,
					signal: options.signal,
				});
				try {
					await this.applyMode(transport, targetSessionId, options.signal);
				} catch (error) {
					await transport.closeSession(targetSessionId);
					throw error;
				}
				const cfg = transport.sessionConfig(targetSessionId);
				this.boundSession = {
					acpSessionId: targetSessionId,
					tier: cfg?.tier,
					lastModel: options.model ?? previousModel,
					lastReasoning: options.reasoning ?? previousReasoning,
					systemPromptApplied: Boolean(systemPromptAppend),
				};
				if (this.boundSession.lastModel) {
					const applied = await applySessionModelAndThinking(
						transport,
						targetSessionId,
						this.boundSession.lastModel,
						this.boundSession.lastReasoning,
						true,
						undefined,
						undefined,
						options.signal,
					);
					this.boundSession.lastModelId = applied.modelId;
					this.boundSession.lastThoughtLevel = applied.thoughtLevel;
				}
				resumed = true;
			}

			const commands = await this.waitForAvailableCommands(
				transport,
				targetSessionId,
				resumed ? 1_500 : 250,
				options.signal,
			);
			if (options.signal?.aborted) return { status: "cancelled" };
			if (commands) this.noteAvailableCommands(commands);
			if (!commands?.some((command) => command.name === "compact")) {
				return {
					status: "skipped",
					reason: "unsupported",
					detail: "Antigravity server did not advertise /compact for this session.",
				};
			}

			// Official Antigravity docs (https://antigravity.google/docs/cli/commands/compact.md):
			// bare `/compact` compacts and stops without running tools (creating a CHECKPOINT step
			// without streaming a planner response), while `/compact <text>` triggers compact-and-continue.
			options.onPhase?.("compacting");
			const text = "/compact";
			const chunks: string[] = [];
			const warningFilter = new WarningLineFilter();
			let filterError: string | undefined;
			let promptResult: AcpPromptResult | undefined;
			await this.withInternalCommand(
				targetSessionId,
				async () => {
					// Verified on live `agy acp`: during bare `/compact`, the server emits `usage_update`
					// for the CHECKPOINT summarizer LLM call itself (`input + cache_read + output`, which
					// exceeds pre-compaction context), not the post-compaction context window (which only
					// reports on the next prompt turn). Ignore `usage_update` here so we neither clobber
					// the statusline nor display `312k → 316k` on the checkpoint card.
					transport.setUpdateListener(targetSessionId, (update) => {
						if (update.type === "agent_message_chunk") {
							const err = warningFilter.push("text", update.text, (_kind, value) => chunks.push(value));
							if (err) filterError ??= err;
						}
					});
					try {
						promptResult = await transport.prompt({
							sessionId: targetSessionId,
							prompt: [{ type: "text", text }],
							signal: options.signal,
						});
					} finally {
						transport.setUpdateListener(targetSessionId, undefined);
					}
				},
				options.signal,
			);
			const resolvedResult = promptResult as AcpPromptResult | undefined;
			if (options.signal?.aborted || resolvedResult?.stopReason === "cancelled") {
				return { status: "cancelled" };
			}
			if (!resolvedResult) {
				return { status: "error", message: "Antigravity compaction did not return a result." };
			}
			if (resolvedResult.stopReason === "refusal") {
				return { status: "error", message: "Antigravity refused the /compact request." };
			}
			const tailError = warningFilter.finish((_kind, value) => chunks.push(value));
			const filteredErr = filterError ?? tailError;
			if (filteredErr) {
				return { status: "error", message: filteredErr };
			}
			const summary = chunks.join("").trim();
			if (summary) {
				const probeMessage = newAssistantMessage({
					id: "compact",
					name: "compact",
					api: "agy-native",
					provider: AGY_PROVIDER_ID,
					baseUrl: "acp://agy-native",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 512_000,
					maxTokens: 65_536,
				});
				probeMessage.content.push({ type: "text", text: summary });
				const terminalErr = terminalAcpError(probeMessage, resolvedResult);
				if (terminalErr) return { status: "error", message: terminalErr };
			}
			const turnUsage = resolvedResult.turnUsage ?? resolvedResult.usage;
			return {
				status: "compacted",
				sessionId: targetSessionId,
				...(summary ? { summary } : {}),
				...(turnUsage ? { turnUsage } : {}),
				durationMs: Math.max(0, Date.now() - startedAt),
			};
		} catch (error) {
			if (options.signal?.aborted) return { status: "cancelled" };
			throw error;
		} finally {
			this.scheduleIdleRelease();
		}
	}

	/** Creates and closes a temporary session to verify Pi's Agy sign-in without sending a prompt. */
	async probeSession(signal?: AbortSignal): Promise<void> {
		const temporary: { sessionId?: string } = {};
		this.temporarySessions.add(temporary);
		try {
			const transport = await this.getTransport();
			const { sessionId } = await transport.createSession({ cwd: this.cwd, signal });
			temporary.sessionId = sessionId;
			transport.setUpdateListener(sessionId, undefined);
			await transport.closeSession(sessionId);
		} finally {
			this.temporarySessions.delete(temporary);
		}
	}

	/** Opens an Agy conversation and binds it for the next Pi prompt without creating a new session. */
	async loadSession(
		sessionId: string,
		options: { cwd: string; systemPromptAppend?: string; mcpServers?: AcpMcpServerHttp[]; signal?: AbortSignal },
	): Promise<LoadedSessionReplay> {
		this.clearIdleTimer();
		try {
			const transport = await this.getTransport();
			const info = transport.agentInfo?.() ?? await transport.ensureReady(options.signal);
			if (info.supportsLoad === false || !transport.loadSession) {
				throw new Error("agy acp does not support session/load.");
			}
			await this.closeBoundSession();
			const replayUpdates: AcpSessionUpdate[] = [];
			let title: string | undefined;
			transport.setUpdateListener(sessionId, (update) => {
				if (
					update.type === "user_message_chunk" ||
					update.type === "agent_message_chunk" ||
					update.type === "agent_thought_chunk" ||
					update.type === "tool_call" ||
					update.type === "tool_call_update"
				) {
					replayUpdates.push(update);
				} else if (update.type === "session_info_update" && update.title?.trim()) {
					title = update.title.trim();
				}
			});
			let loaded;
			try {
				loaded = await transport.loadSession({
					sessionId,
					cwd: options.cwd,
					systemPromptAppend: options.systemPromptAppend,
					mcpServers: options.mcpServers,
					signal: options.signal,
				});
			} finally {
				transport.setUpdateListener(sessionId, undefined);
			}
			const liveCfg = transport.sessionConfig(loaded.sessionId);
			this.boundSession = {
				acpSessionId: loaded.sessionId,
				tier: liveCfg?.tier ?? loaded.config.tier,
				systemPromptApplied: Boolean(options.systemPromptAppend?.trim()),
			};
			try {
				await this.applyMode(transport, loaded.sessionId, options.signal);
			} catch (error) {
				this.boundSession = undefined;
				await transport.closeSession(loaded.sessionId);
				throw error;
			}
			const mode = transport.sessionConfig(loaded.sessionId)?.mode?.currentValue ?? this.effectiveMode();
			const result: LoadedSessionReplay = {
				sessionId: loaded.sessionId,
				...(mode ? { mode } : {}),
				...(title ? { title } : {}),
				...(replayUpdates.length > 0 ? { replayUpdates } : {}),
			};
			this.scheduleIdleRelease();
			return result;
		} catch (error) {
			this.scheduleIdleRelease();
			throw error;
		}
	}

	private async closeBoundSession(): Promise<void> {
		const session = this.boundSession;
		this.boundSession = undefined;
		if (session) await this.transport?.closeSession(session.acpSessionId);
	}

	private async fork(
		transport: AcpTransport,
		mark: AgyTurnMark,
		atTip: boolean,
		start: AcpSessionStartOptions,
	): Promise<SessionAcquisition> {
		try {
			const info = transport.agentInfo?.() ?? await transport.ensureReady(start.signal);
			if (info.supportsFork === false) throw new Error("the agent does not support session/fork");
			if (!transport.forkSession) throw new Error("session/fork is unavailable");
			if (!atTip && !mark.messageId) throw new Error("the kept reply has no message ID for a rewind");
			if (!atTip && mark.messageId && !supportsMidBranchForkVersion(info.name, info.version)) {
				throw new Error(`agy ${info.version} requires >= 1.5.28 for mid-branch session/fork`);
			}
			const { sessionId } = await transport.forkSession({
				...start, sessionId: mark.acpSessionId, ...(mark.messageId ? { messageId: mark.messageId } : {}),
			});
			await this.closeBoundSession();
			return { kind: "ready", transport, sessionId, continuedFrom: mark };
		} catch (error) {
			if (start.signal?.aborted) throw error;
			throw new AgySessionDivergedError(errorMessage(error));
		}
	}

	private async openSession(transport: AcpTransport, view: SessionView, start: AcpSessionStartOptions): Promise<SessionAcquisition> {
		this.ensureBoundSessionAlive();
		const mark = view.branchMark;
		if (mark && !view.unrecoverable?.has(mark.acpSessionId)) {
			const sessionId = mark.acpSessionId;
			const atTip = view.latestTimestamp(sessionId) === mark.timestamp;
			if (!atTip || view.retired.has(sessionId)) return this.fork(transport, mark, atTip, start);
			const needsSystemPromptReapply =
				Boolean(start.systemPromptAppend?.trim()) && this.boundSession?.systemPromptApplied === false;
			if (this.boundSession?.acpSessionId === sessionId && !needsSystemPromptReapply) {
				return { kind: "ready", transport, sessionId, continuedFrom: mark };
			}
			await this.closeBoundSession();
			try {
				await transport.resumeSession({ ...start, sessionId });
				return { kind: "ready", transport, sessionId, continuedFrom: mark };
			} catch (error) {
				if (start.signal?.aborted) throw error;
				throw new Error(`Antigravity could not resume this session: ${errorMessage(error)}. Start a new conversation with /new.`);
			}
		}
		await this.closeBoundSession();
		const { sessionId } = await transport.createSession(start);
		this.options.log?.(`session/new sid=${sessionId}`);
		return { kind: "ready", transport, sessionId };
	}

	async acquireSession(
		ensureMcpServers: () => Promise<AcpMcpServerHttp[]>,
		messages: readonly Message[],
		model: Model<Api>,
		streamOptions?: SimpleStreamOptions,
		view: SessionView | null = this.options.getSessionView?.() ?? null,
	): Promise<SessionAcquisition> {
		this.clearIdleTimer();
		const signal = streamOptions?.signal;
		await this.awaitInternalCommands(signal);
		try {
			const transport = await this.getTransport();
			const mcpServers = await ensureMcpServers();
			const systemPromptAppend = this.options.getSystemPromptAppend?.();
			const result = await this.openSession(transport, view ?? viewFromMessages(messages), {
				cwd: this.cwd,
				systemPromptAppend,
				mcpServers,
				...(this.options.additionalDirs?.length ? { additionalDirectories: this.options.additionalDirs } : {}),
				signal,
			});
			const { sessionId } = result;
			const alreadyBound = this.boundSession !== undefined;
			if (!this.boundSession) {
				try {
					await this.applyMode(transport, sessionId, signal);
				} catch (error) {
					await transport.closeSession(sessionId);
					throw error;
				}
				const liveCfg = transport.sessionConfig(sessionId);
				this.boundSession = {
					acpSessionId: sessionId,
					tier: liveCfg?.tier,
					systemPromptApplied: Boolean(systemPromptAppend?.trim()),
				};
			}

			// Agy resets the model on session/resume.
			const session = this.boundSession;
			const applied = await applySessionModelAndThinking(
				transport, sessionId, model, streamOptions?.reasoning, !alreadyBound,
				session.lastModelId, session.lastThoughtLevel, signal,
			);
			session.lastModelId = applied.modelId;
			session.lastThoughtLevel = applied.thoughtLevel;
			session.lastModel = model;
			session.lastReasoning = streamOptions?.reasoning;
			return {
				...result,
				...(applied.modelId ? { appliedModelId: applied.modelId } : {}),
				...(applied.thoughtLevel ? { appliedThoughtLevel: applied.thoughtLevel } : {}),
			};
		} catch (error) {
			this.scheduleIdleRelease();
			throw error;
		}
	}

	private clearIdleTimer(): void {
		clearTimeout(this.idleTimer);
		this.idleTimer = undefined;
	}

	scheduleIdleRelease(): void {
		this.clearIdleTimer();
		const delay = this.options.idleReleaseMs ?? (this.options.idleReleaseMinutes ?? 30) * 60_000;
		if (!this.transport || delay <= 0) return;
		this.idleTimer = setTimeout(() => {
			if (this.options.isBusy?.() || this.temporarySessions.size > 0) {
				this.scheduleIdleRelease();
				return;
			}
			void this.dispose().catch((error) => this.options.log?.(`idle release failed: ${errorMessage(error)}`));
		}, delay);
		this.idleTimer.unref();
	}

	async dispose(): Promise<void> {
		this.clearIdleTimer();
		const transport = this.transport;
		const closing = this.closeBoundSession();
		this.transport = undefined;
		try {
			await closing;
		} finally {
			transport?.dispose();
		}
	}
}
