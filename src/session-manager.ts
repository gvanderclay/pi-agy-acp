import type { Api, Message, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { AcpMcpServerHttp, AcpSessionStartOptions, AcpTransport } from "./acp-client.ts";
import type { AcpSessionConfig } from "./acp-wire.ts";
import type { AgyMode } from "./config.ts";
import { AGY_PROVIDER_ID, applySessionModelAndThinking } from "./models.ts";
import { errorMessage } from "./stream-writer.ts";

/** `responseId` prefix naming the Agy session that produced a reply. */
export const SESSION_RESPONSE_PREFIX = "agy:";

/** An Agy reply on the Pi branch and its optional ACP fork point. */
export interface AgyTurnMark {
	acpSessionId: string;
	timestamp: number;
	messageId?: string;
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

/** What the Pi session file says about Agy sessions, beyond the messages in the request. */
export interface SessionView {
	/** The newest Agy reply on the current branch, even if compaction dropped it from the request. */
	branchMark: AgyTurnMark | undefined;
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

export type SessionAcquisition = { transport: AcpTransport; sessionId: string } & (
	| { kind: "ready"; continuedFrom?: AgyTurnMark }
	| { kind: "diverged"; reason: string; continuedFrom?: undefined }
);

export class SessionManager {
	private readonly options: SessionManagerOptions;
	private readonly createTransport: () => Promise<AcpTransport>;
	private readonly temporarySessions = new Set<{ sessionId?: string }>();
	private boundSession: BoundSession | undefined;
	private transport: AcpTransport | undefined;
	private idleTimer: NodeJS.Timeout | undefined;
	cwd = process.cwd();

	constructor(options: SessionManagerOptions, createTransport: () => Promise<AcpTransport>) {
		this.options = options;
		this.createTransport = createTransport;
	}

	async getTransport(): Promise<AcpTransport> {
		this.transport ??= await this.createTransport();
		return this.transport;
	}

	isTemporary(sessionId: string): boolean {
		for (const session of this.temporarySessions) if (session.sessionId === sessionId) return true;
		return false;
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
				await this.setMode(transport, sessionId, signal);
				return await run({ transport, sessionId, config });
			} finally {
				transport.setUpdateListener(sessionId, undefined);
				await transport.closeSession(sessionId);
			}
		} finally {
			this.temporarySessions.delete(temporary);
		}
	}

	private async setMode(transport: AcpTransport, sessionId: string, signal?: AbortSignal): Promise<void> {
		if (this.options.agyMode) await transport.setMode?.(sessionId, this.options.agyMode, signal);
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
			if (!transport.forkSession) {
				if (info.supportsFork || mark.messageId) throw new Error("session/fork is unavailable");
				// Pre-fork transports rely on provider.ts to replay Pi's kept history until T4d.
				await this.closeBoundSession();
				const { sessionId } = await transport.createSession(start);
				const reason = new AgySessionDivergedError("session/fork is unavailable").message;
				return { kind: "diverged", reason, transport, sessionId };
			}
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
				this.options.log?.(`session/resume failed sid=${sessionId}: ${errorMessage(error)}`);
			}
		} else {
			await this.closeBoundSession();
		}
		const { sessionId } = await transport.createSession(start);
		this.options.log?.(`session/new sid=${sessionId}`);
		return { kind: "ready", transport, sessionId };
	}

	async acquireSession(
		ensureMcpServers: () => Promise<AcpMcpServerHttp[]>,
		messages: readonly Message[],
		model: Model<Api>,
		streamOptions?: SimpleStreamOptions,
	): Promise<SessionAcquisition> {
		this.clearIdleTimer();
		try {
			const transport = await this.getTransport();
			const mcpServers = await ensureMcpServers();
			const view = this.options.getSessionView?.() ?? viewFromMessages(messages);
			const signal = streamOptions?.signal;
			const result = await this.openSession(transport, view, {
				cwd: this.cwd, systemPromptAppend: this.options.getSystemPromptAppend?.(), mcpServers, signal,
			});
			const { sessionId } = result;
			const alreadyBound = this.boundSession !== undefined;
			if (!this.boundSession) {
				try {
					await this.setMode(transport, sessionId, signal);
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
