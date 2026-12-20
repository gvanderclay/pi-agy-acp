import type { Api, Message, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { AcpMcpServerHttp, AcpSessionStartOptions, AcpTransport } from "./acp-client.ts";
import type { AcpSessionConfig } from "./acp-wire.ts";
import type { AgyMode } from "./config.ts";
import { defaultConversationStore, type ConversationStore } from "./conversation-store.ts";
import { AGY_PROVIDER_ID, applySessionModelAndThinking } from "./models.ts";
import { errorMessage } from "./stream-writer.ts";

/** `responseId` prefix naming the Agy session that produced a reply. */
export const SESSION_RESPONSE_PREFIX = "agy:";

/** An Agy reply on the Pi branch: which Agy session wrote it, and when. */
export interface AgyTurnMark {
	acpSessionId: string;
	timestamp: number;
}

export function agyTurnMark(message: Message): AgyTurnMark | undefined {
	if (message.role !== "assistant" || message.provider !== AGY_PROVIDER_ID) return undefined;
	const id = message.responseId;
	if (!id?.startsWith(SESSION_RESPONSE_PREFIX)) return undefined;
	return { acpSessionId: id.slice(SESSION_RESPONSE_PREFIX.length), timestamp: message.timestamp };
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
	conversationStore?: ConversationStore;
	getSessionView?: () => SessionView | undefined;
	/** Text appended to Agy's own system prompt for the conversation's session. */
	getSystemPromptAppend?: () => string | undefined;
	log?: (message: string) => void;
}

export class SessionManager {
	private readonly options: SessionManagerOptions;
	private readonly store: ConversationStore;
	private readonly createTransport: () => Promise<AcpTransport>;
	private readonly temporarySessions = new Set<string>();
	private boundSession: BoundSession | undefined;
	private transport: AcpTransport | undefined;
	cwd = process.cwd();

	constructor(options: SessionManagerOptions, createTransport: () => Promise<AcpTransport>) {
		this.options = options;
		this.store = options.conversationStore ?? defaultConversationStore;
		this.createTransport = createTransport;
	}

	async getTransport(): Promise<AcpTransport> {
		if (this.transport) return this.transport;
		try {
			const swept = this.store.sweepStaleForks?.(this.options.geminiDir) ?? 0;
			if (swept > 0) this.options.log?.(`swept ${swept} stale fork/checkpoint artifact(s)`);
		} catch (error) {
			this.options.log?.(`fork sweep skipped: ${errorMessage(error)}`);
		}
		this.transport = await this.createTransport();
		return this.transport;
	}

	isTemporary(sessionId: string): boolean {
		return this.temporarySessions.has(sessionId);
	}

	/** Side requests and model discovery never replace the conversation's bound session. */
	async withTemporarySession<T>(
		signal: AbortSignal | undefined,
		run: (session: { transport: AcpTransport; sessionId: string; config: AcpSessionConfig }) => T | Promise<T>,
	): Promise<T> {
		const transport = await this.getTransport();
		const { sessionId, config } = await transport.createSession({ cwd: this.cwd, signal });
		this.temporarySessions.add(sessionId);
		try {
			await this.setMode(transport, sessionId, signal);
			return await run({ transport, sessionId, config });
		} finally {
			transport.setUpdateListener(sessionId, undefined);
			this.temporarySessions.delete(sessionId);
			await transport.closeSession(sessionId);
		}
	}

	private async setMode(transport: AcpTransport, sessionId: string, signal?: AbortSignal): Promise<void> {
		if (this.options.agyMode) await transport.setMode?.(sessionId, this.options.agyMode, signal);
	}

	private async closeBoundSession(): Promise<void> {
		if (this.boundSession) await this.transport?.closeSession(this.boundSession.acpSessionId);
		this.boundSession = undefined;
	}

	private async resume(
		transport: AcpTransport,
		mark: AgyTurnMark,
		fork: boolean,
		start: AcpSessionStartOptions,
	): Promise<BoundSession | undefined> {
		const { geminiDir, log } = this.options;
		let sessionId = mark.acpSessionId;
		if (fork) {
			try {
				const forkId = this.store.forkConversation(geminiDir, sessionId, mark.timestamp);
				if (!forkId) return undefined;
				sessionId = forkId;
			} catch (error) {
				log?.(`native fork unavailable sid=${sessionId}: ${errorMessage(error)}`);
				return undefined;
			}
			await this.closeBoundSession();
		}
		try {
			await transport.resumeSession({ ...start, sessionId });
			if (fork) log?.(`session/fork-resume source=${mark.acpSessionId} fork=${sessionId}`);
			return { acpSessionId: sessionId };
		} catch (error) {
			if (fork) this.store.deleteConversation(geminiDir, sessionId);
			if (start.signal?.aborted) throw error;
			log?.(`session/${fork ? "fork-resume" : "resume"} failed sid=${sessionId}: ${errorMessage(error)}`);
			return undefined;
		}
	}

	async acquireSession(
		ensureMcpServers: () => Promise<AcpMcpServerHttp[]>,
		messages: readonly Message[],
		model: Model<Api>,
		streamOptions?: SimpleStreamOptions,
	): Promise<{ transport: AcpTransport; sessionId: string; continuedFrom?: AgyTurnMark }> {
		const transport = await this.getTransport();
		const mcpServers = await ensureMcpServers();
		const view = this.options.getSessionView?.() ?? viewFromMessages(messages);
		const mark = view.branchMark;
		const continuable = mark && !view.retired.has(mark.acpSessionId) &&
			view.latestTimestamp(mark.acpSessionId) === mark.timestamp;
		const signal = streamOptions?.signal;
		let session = continuable && this.boundSession?.acpSessionId === mark.acpSessionId ? this.boundSession : undefined;
		const alreadyBound = !!session;
		let continuedFrom = mark;
		if (!session) {
			const start = { cwd: this.cwd, systemPromptAppend: this.options.getSystemPromptAppend?.(), mcpServers, signal };
			if (mark) session = await this.resume(transport, mark, !continuable, start);
			if (!session) {
				await this.closeBoundSession();
				const { sessionId } = await transport.createSession(start);
				this.options.log?.(`session/new sid=${sessionId}`);
				session = { acpSessionId: sessionId };
				continuedFrom = undefined;
			}
			try {
				await this.setMode(transport, session.acpSessionId, signal);
			} catch (error) {
				await transport.closeSession(session.acpSessionId);
				throw error;
			}
			this.boundSession = session;
		}

		// Agy resets the model on session/resume.
		const applied = await applySessionModelAndThinking(
			transport, session.acpSessionId, model, streamOptions?.reasoning, !alreadyBound,
			session.lastModelId, session.lastThoughtLevel, signal,
		);
		session.lastModelId = applied.modelId;
		session.lastThoughtLevel = applied.thoughtLevel;
		return { transport, sessionId: session.acpSessionId, continuedFrom };
	}

	recordCheckpoint(sessionId: string, timestamp: number): void {
		try {
			this.store.recordCheckpoint(this.options.geminiDir, sessionId, timestamp);
		} catch (error) {
			this.options.log?.(`checkpoint skipped sid=${sessionId}: ${errorMessage(error)}`);
		}
	}

	async dispose(): Promise<void> {
		await this.closeBoundSession();
		this.transport?.dispose();
		this.transport = undefined;
	}
}
