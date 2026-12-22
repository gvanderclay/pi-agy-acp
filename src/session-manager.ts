import type { Api, Message, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { resolve } from "node:path";
import type { AcpMcpServerHttp, AcpSessionStartOptions, AcpTransport } from "./acp-client.ts";
import { isRecord, type AcpAvailableCommand, type AcpSessionConfig, type AcpSessionSummary } from "./acp-wire.ts";
import type { AgyMode } from "./config.ts";
import { AGY_PROVIDER_ID, applySessionModelAndThinking } from "./models.ts";
import { errorMessage } from "./stream-writer.ts";

/** `responseId` prefix naming the Agy session that produced a reply. */
export const SESSION_RESPONSE_PREFIX = "agy:";
/** Custom entry recording an Agy session loaded into a fresh Pi branch. */
export const LOADED_SESSION_ENTRY_TYPE = "agy-native-loaded";
/** Loaded-session markers sort before every real message timestamp (including 0 in tests). */
export const LOADED_SESSION_MARK_TIMESTAMP = -1;
/** Custom entry recording Agy sessions a forked Pi session must not continue. */
export const RETIRED_SESSION_ENTRY_TYPE = "agy-native-retired";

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

export function agyTurnMark(message: Message): AgyTurnMark | undefined {
	if (message.role !== "assistant" || message.provider !== AGY_PROVIDER_ID) return undefined;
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
			marks.push({ acpSessionId: entry.data.acpSessionId, timestamp });
		}
	}
	return marks;
}

/** Agy sessions a forked Pi session must not continue. */
export function retiredAgySessions(entries: readonly AgyEntryLike[]): Set<string> {
	const retired = new Set<string>();
	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== RETIRED_SESSION_ENTRY_TYPE || !isRecord(entry.data)) continue;
		const ids = entry.data.acpSessionIds;
		if (Array.isArray(ids)) for (const id of ids) if (typeof id === "string") retired.add(id);
	}
	return retired;
}

/** What the Pi session file says about Agy sessions, beyond the messages in the request. */
export interface SessionView {
	/** Explicit refusal reason (if a caller wants to block ACP startup). */
	incompatibleReason?: string;
	/** The newest Agy reply on the current branch, even if compaction dropped it from the request. */
	branchMark: AgyTurnMark | undefined;
	/** Full branch conversation messages (including turns hidden by Pi compaction). */
	branchMessages?: readonly Message[];
	/** Path to the current Pi session file, if persisted on disk. */
	sessionFile?: string;
	/** Display name of the current Pi session, if set. */
	sessionName?: string;
	/** The newest Agy reply anywhere in the session file for this Agy session. */
	latestTimestamp(acpSessionId: string): number | undefined;
	/** Agy sessions this Pi session must not continue (they belong to the session it was forked from). */
	retired: ReadonlySet<string>;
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
}

export interface SessionManagerOptions {
	/** Agy's config and conversation folder for the `agy acp` Pi starts, kept apart from `~/.gemini`. */
	geminiDir: string;
	agyMode?: AgyMode;
	/** Minutes before releasing the idle worker; defaults to 30, 0 disables. */
	idleReleaseMinutes?: number;
	idleReleaseMs?: number;
	isBusy?: () => boolean;
	getSessionView?: () => SessionView | undefined;
	/** Text appended to Agy's own system prompt for the conversation's session. */
	getSystemPromptAppend?: () => string | undefined;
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
}

export class SessionManager {
	private readonly options: SessionManagerOptions;
	private readonly createTransport: () => Promise<AcpTransport>;
	private readonly temporarySessions = new Set<{ sessionId?: string }>();
	private boundSession: BoundSession | undefined;
	private transport: AcpTransport | undefined;
	private idleTimer: NodeJS.Timeout | undefined;
	private defaultMode: AgyMode | undefined;
	private sessionMode: AgyMode | undefined;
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

	async getTransport(): Promise<AcpTransport> {
		this.transport ??= await this.createTransport();
		return this.transport;
	}

	isTemporary(sessionId: string): boolean {
		for (const session of this.temporarySessions) if (session.sessionId === sessionId) return true;
		return false;
	}

	isBound(sessionId: string): boolean {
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

	getSessionStatus(): { sessionId?: string; mode?: string; configuredMode?: AgyMode; binaryUpdated?: boolean } {
		const session = this.boundSession;
		const liveMode = session ? this.transport?.sessionConfig(session.acpSessionId)?.mode?.currentValue : undefined;
		const mode = liveMode ?? this.effectiveMode();
		const binaryUpdated = this.transport?.isBinaryStale?.() === true;
		return {
			...(session ? { sessionId: session.acpSessionId } : {}),
			...(mode ? { mode } : {}),
			...(this.defaultMode ? { configuredMode: this.defaultMode } : {}),
			...(binaryUpdated ? { binaryUpdated: true } : {}),
		};
	}

	/** Switches the bound session through ACP when present; updates defaultMode only when `persist` is true. */
	async changeMode(mode: AgyMode, signal?: AbortSignal, persist = false): Promise<{ sessionId?: string; mode: string }> {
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
		return sessions.filter(
			(session) => session.cwd !== undefined && (session.cwd === cwd || resolve(session.cwd) === resolve(cwd)),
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
		if (immediate !== undefined || waitMs <= 0) return immediate;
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

	/** Queries live quota/context via ACP `/usage` only when the server advertises `usage` in `available_commands_update`. */
	async queryUsage(signal?: AbortSignal): Promise<{ text: string; sessionId?: string } | undefined> {
		const runOnSession = async (
			transport: AcpTransport,
			sessionId: string,
			waitMs: number,
		): Promise<string | undefined> => {
			const commands = await this.waitForAvailableCommands(transport, sessionId, waitMs, signal);
			if (!commands?.some((command) => command.name === "usage")) return undefined;
			const chunks: string[] = [];
			transport.setUpdateListener(sessionId, (update) => {
				if (update.type === "agent_message_chunk") chunks.push(update.text);
			});
			try {
				await transport.prompt({ sessionId, prompt: [{ type: "text", text: "/usage" }], signal });
			} finally {
				transport.setUpdateListener(sessionId, undefined);
			}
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
			signal?: AbortSignal;
		} = {},
	): Promise<string | undefined> {
		if (options.signal?.aborted) return undefined;
		const view = this.options.getSessionView?.();
		if (view?.incompatibleReason) return undefined;

		let targetSessionId: string | undefined;
		if (view) {
			const mark = view.branchMark;
			if (!mark) return undefined;
			const atTip = view.latestTimestamp(mark.acpSessionId) === mark.timestamp;
			if (!atTip || view.retired.has(mark.acpSessionId)) return undefined;
			targetSessionId = mark.acpSessionId;
		} else {
			targetSessionId = this.boundSession?.acpSessionId;
		}
		if (!targetSessionId) return undefined;

		this.clearIdleTimer();
		try {
			const transport = await this.getTransport();
			let resumed = false;
			if (this.boundSession?.acpSessionId !== targetSessionId) {
				const mcpServers = await options.ensureMcpServers?.();
				await this.closeBoundSession();
				await transport.resumeSession({
					sessionId: targetSessionId,
					cwd: this.cwd,
					systemPromptAppend: this.options.getSystemPromptAppend?.(),
					mcpServers,
					signal: options.signal,
				});
				try {
					await this.applyMode(transport, targetSessionId, options.signal);
				} catch (error) {
					await transport.closeSession(targetSessionId);
					throw error;
				}
				this.boundSession = { acpSessionId: targetSessionId };
				resumed = true;
			}

			const commands = await this.waitForAvailableCommands(
				transport,
				targetSessionId,
				resumed ? 1_500 : 0,
				options.signal,
			);
			if (options.signal?.aborted || !commands?.some((command) => command.name === "compact")) return undefined;

			const instructions = options.customInstructions?.trim();
			const text = instructions ? `/compact ${instructions}` : "/compact";
			const chunks: string[] = [];
			transport.setUpdateListener(targetSessionId, (update) => {
				if (update.type === "agent_message_chunk") chunks.push(update.text);
			});
			try {
				const result = await transport.prompt({
					sessionId: targetSessionId,
					prompt: [{ type: "text", text }],
					signal: options.signal,
				});
				if (result.stopReason === "cancelled" || options.signal?.aborted) return undefined;
			} finally {
				transport.setUpdateListener(targetSessionId, undefined);
			}
			const summary = chunks.join("").trim();
			return summary || undefined;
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
	): Promise<{ sessionId: string; mode?: string }> {
		this.clearIdleTimer();
		try {
			const transport = await this.getTransport();
			const info = transport.agentInfo?.() ?? await transport.ensureReady(options.signal);
			if (info.supportsLoad === false || !transport.loadSession) {
				throw new Error("agy acp does not support session/load.");
			}
			await this.closeBoundSession();
			const loaded = await transport.loadSession({
				sessionId,
				cwd: options.cwd,
				systemPromptAppend: options.systemPromptAppend,
				mcpServers: options.mcpServers,
				signal: options.signal,
			});
			this.boundSession = { acpSessionId: loaded.sessionId };
			try {
				await this.applyMode(transport, loaded.sessionId, options.signal);
			} catch (error) {
				this.boundSession = undefined;
				await transport.closeSession(loaded.sessionId);
				throw error;
			}
			const mode = transport.sessionConfig(loaded.sessionId)?.mode?.currentValue ?? this.effectiveMode();
			const result = { sessionId: loaded.sessionId, ...(mode ? { mode } : {}) };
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
		const mark = view.branchMark;
		if (mark) {
			const sessionId = mark.acpSessionId;
			const atTip = view.latestTimestamp(sessionId) === mark.timestamp;
			if (!atTip || view.retired.has(sessionId)) return this.fork(transport, mark, atTip, start);
			if (this.boundSession?.acpSessionId === sessionId) {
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
		try {
			const transport = await this.getTransport();
			const mcpServers = await ensureMcpServers();
			const signal = streamOptions?.signal;
			const result = await this.openSession(transport, view ?? viewFromMessages(messages), {
				cwd: this.cwd, systemPromptAppend: this.options.getSystemPromptAppend?.(), mcpServers, signal,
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
				this.boundSession = { acpSessionId: sessionId };
			}

			// Agy resets the model on session/resume.
			const session = this.boundSession;
			const applied = await applySessionModelAndThinking(
				transport, sessionId, model, streamOptions?.reasoning, !alreadyBound,
				session.lastModelId, session.lastThoughtLevel, signal,
			);
			session.lastModelId = applied.modelId;
			session.lastThoughtLevel = applied.thoughtLevel;
			return result;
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
