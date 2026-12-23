/**
 * JSON-RPC 2.0 client for a stock `agy acp` subprocess. Agy runs with the
 * user's own configuration; the environment carries the Pi gate address.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants as fsConstants, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import {
	ACP_AUTH_REQUIRED,
	ACP_PROTOCOL_VERSION,
	RPC_METHOD_NOT_FOUND,
	isRecord,
	parseConfigOptionUpdate,
	parseElicitationRequest,
	parseForkSessionResult,
	parseInitializeResult,
	parseListSessionsPage,
	parseNewSessionResult,
	parsePermissionRequest,
	parsePromptResult,
	parseRpcMessage,
	parseSessionConfig,
	parseSessionUpdate,
	permissionOutcome,
	elicitationOutcome,
	type AcpAgentInfo,
	type AcpAvailableCommand,
	type AcpElicitationRequest,
	type AcpElicitationResponse,
	type AcpPermissionRequest,
	type AcpPromptBlock,
	type AcpPromptResult,
	type AcpSessionConfig,
	type AcpSessionSummary,
	type AcpSessionUpdate,
	type RpcId,
} from "./acp-wire.ts";
import { cleanupAgyLogFiles } from "./log-monitor.ts";
import { assertValidAgySpawnArgs } from "./tos-policy.ts";

export const CLIENT_NAME = "pi-agy-acp";
export const CLIENT_VERSION = "0.2.0";
const KILL_GRACE_MS = 3_000;
const CANCEL_GRACE_MS = 3_000;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 30_000;
const PARENT_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const IS_WINDOWS = process.platform === "win32";
const LOOPBACK_NO_PROXY = ["127.0.0.1", "localhost", "::1"] as const;
const MAX_STDERR_LINES = 10;
const MAX_NDJSON_FRAME_BYTES = 32 * 1024 * 1024;
const BROWSER_NOISE = "Opening in existing browser session.";
const STRIPPED_INHERITED_ENV_KEYS = [
	"GEMINI_API_KEY",
	"GOOGLE_API_KEY",
	"GEMINI_HOME",
	"ELECTRON_RUN_AS_NODE",
] as const;

function sanitizeJsonString(text: string): string {
	let out = "";
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code >= 0xd800 && code <= 0xdbff) {
			const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
			if (next >= 0xdc00 && next <= 0xdfff) {
				out += text[i]! + text[i + 1]!;
				i++;
			} else {
				out += "\uFFFD";
			}
		} else if (code >= 0xdc00 && code <= 0xdfff) {
			out += "\uFFFD";
		} else {
			out += text[i]!;
		}
	}
	return out;
}

function buildSubprocessEnv(explicitEnv: Record<string, string> | undefined): Record<string, string | undefined> {
	const base: Record<string, string | undefined> = { ...process.env };
	for (const key of STRIPPED_INHERITED_ENV_KEYS) {
		delete base[key];
	}
	return mergeLoopbackNoProxy({ ...base, ...explicitEnv });
}

function stripChromiumNoise(line: string): string {
	let cleaned = line;
	while (cleaned.startsWith(BROWSER_NOISE)) {
		cleaned = cleaned.slice(BROWSER_NOISE.length).trimStart();
	}
	return cleaned;
}

function mergeLoopbackNoProxy(env: NodeJS.ProcessEnv): Record<string, string | undefined> {
	const existing = [env.NO_PROXY, env.no_proxy]
		.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
		.flatMap((value) => value.split(",").map((item) => item.trim()).filter(Boolean));
	const merged = [...existing];
	const seen = new Set(existing.map((entry) => entry.toLowerCase()));
	for (const host of LOOPBACK_NO_PROXY) {
		if (!seen.has(host)) {
			merged.push(host);
			seen.add(host);
		}
	}
	const joined = merged.join(",");
	return { ...env, NO_PROXY: joined, no_proxy: joined };
}

function binarySignature(binaryPath: string): string | undefined {
	try {
		const st = statSync(binaryPath);
		return `${st.mtimeMs}:${st.size}`;
	} catch {
		return undefined;
	}
}

export interface AcpMcpServerHttp {
	type: "http";
	name: string;
	url: string;
	headers: Array<{ name: string; value: string }>;
}

export interface AcpSessionStartOptions {
	cwd: string;
	/** A session/resume that leaves it out clears the earlier append, so pass it on every call. */
	systemPromptAppend?: string;
	/** Optional HTTP MCP servers attached to this ACP session. */
	mcpServers?: AcpMcpServerHttp[];
	/** Additional workspace directories to grant this session when supported by ACP. */
	additionalDirectories?: readonly string[];
	signal?: AbortSignal;
}

function sessionAntigravityMeta(options: AcpSessionStartOptions): Record<string, unknown> | undefined {
	const antigravity: Record<string, unknown> = {};
	const append = options.systemPromptAppend?.trim();
	if (append) antigravity.systemPrompt = { append };
	const eagerServers = (options.mcpServers ?? []).map((server) => server.name).filter(Boolean);
	if (eagerServers.length > 0) antigravity.eagerMcpServers = eagerServers;
	return Object.keys(antigravity).length > 0 ? antigravity : undefined;
}

function systemPromptMeta(options: AcpSessionStartOptions): { _meta?: unknown } {
	const antigravity = sessionAntigravityMeta(options);
	return antigravity ? { _meta: { antigravity } } : {};
}

export interface AcpSessionResumeOptions extends AcpSessionStartOptions {
	sessionId: string;
}

export interface AcpSessionForkOptions extends AcpSessionResumeOptions {
	/** Message from an earlier turn to fork after; branches after the turn containing it. */
	messageId?: string;
}

function forkSessionMeta(options: AcpSessionForkOptions): { _meta?: Record<string, unknown> } {
	const antigravity = sessionAntigravityMeta(options);
	const meta: Record<string, unknown> = {};
	if (antigravity) meta.antigravity = antigravity;
	if (options.messageId) meta.jetbrains = { air: { fork: { messageId: options.messageId } } };
	return Object.keys(meta).length > 0 ? { _meta: meta } : {};
}

export interface AcpPromptCall {
	sessionId: string;
	prompt: AcpPromptBlock[];
	signal?: AbortSignal;
	/** A steering prompt joins the running turn instead of waiting for it. */
	steer?: boolean;
}

export type AcpUpdateListener = (update: AcpSessionUpdate, raw: unknown) => void;

/** Observes every session update, including updates that arrive without an active turn listener. */
export type AcpUpdateObserver = (sessionId: string, update: AcpSessionUpdate | undefined, raw: unknown) => void;

/** Transport interface used by `provider.ts` (implemented by `AgyAcpClient` and test doubles). */
export interface AcpTransport {
	ensureReady(signal?: AbortSignal): Promise<AcpAgentInfo>;
	createSession(options: AcpSessionStartOptions): Promise<{ sessionId: string; config: AcpSessionConfig }>;
	resumeSession(options: AcpSessionResumeOptions): Promise<{ sessionId: string; config: AcpSessionConfig }>;
	forkSession?(options: AcpSessionForkOptions): Promise<{ sessionId: string; config: AcpSessionConfig }>;
	listSessions?(options?: { cwd?: string; signal?: AbortSignal }): Promise<AcpSessionSummary[]>;
	loadSession?(options: AcpSessionResumeOptions): Promise<{ sessionId: string; config: AcpSessionConfig }>;
	closeSession(sessionId: string): Promise<void>;
	sessionConfig(sessionId: string): AcpSessionConfig | undefined;
	availableCommands?(sessionId: string): readonly AcpAvailableCommand[] | undefined;
	setConfigOption(sessionId: string, configId: string, value: string, signal?: AbortSignal): Promise<AcpSessionConfig>;
	setModel?(sessionId: string, modelId: string, signal?: AbortSignal): Promise<AcpSessionConfig>;
	setMode?(sessionId: string, modeId: string, signal?: AbortSignal): Promise<AcpSessionConfig>;
	logout?(signal?: AbortSignal): Promise<void>;
	agentInfo?(): AcpAgentInfo | undefined;
	/** True when an active JSON-RPC subprocess connection is currently open. */
	isConnected?(): boolean;
	/** Path to the active `--log-file` passed to `agy acp`, if configured. */
	logFile?(): string | undefined;
	/** True when the `agy` executable on disk changed since this worker spawned. */
	isBinaryStale?(): boolean;
	/** Routes `session/update` notifications for one session; `undefined` removes the listener. */
	setUpdateListener(sessionId: string, listener: AcpUpdateListener | undefined): void;
	/** Observes all `session/update`s until unsubscribed or notified of disconnect, including on disposal. */
	observeSessionUpdates?(observer: AcpUpdateObserver, onDisconnect?: () => void): () => void;
	prompt(request: AcpPromptCall): Promise<AcpPromptResult>;
	cancel(sessionId: string): void;
	dispose(): void;
}

export class AcpRpcError extends Error {
	readonly code: number;

	constructor(message: string, code: number) {
		super(message);
		this.name = "AcpRpcError";
		this.code = code;
	}
}

/** The host supplies the authorized machine, working directory and cancellation context. */
export interface AcpProcessOptions {
	readonly argv: readonly string[];
	/** Only the explicit additions, never the Node launcher's inherited environment. */
	readonly env: Record<string, string>;
	readonly onStdout: (bytes: Uint8Array) => void;
	readonly onStderr?: (bytes: Uint8Array) => void;
}

/** Subset of a host's pipe process. `exited` settles after stdout drains, and may reject on close or loss. */
export interface AcpProcess {
	write(data: Uint8Array | string): void;
	close(): void;
	readonly exited: Promise<number>;
}

export interface AgyAcpClientOptions {
	binaryPath?: string;
	/** Instead of Node spawn. Requires the host's explicit absolute binaryPath; no local discovery or fallback. */
	startProcess?: (options: AcpProcessOptions) => Promise<AcpProcess>;
	/** Passed as `--gemini-dir`: where Agy keeps its config and conversations instead of `~/.gemini`. */
	geminiDir?: string;
	/** Pass `--sandbox` to `agy acp` to run terminal commands inside Agy's OS sandbox. */
	sandbox?: boolean;
	/** Pass `--process-per-session` to `agy acp` so each session runs in its own worker process (default true). */
	processPerSession?: boolean;
	/** Additional workspace directories passed via `--add-dir` (from trusted global config only). */
	additionalDirs?: readonly string[];
	/** Optional `--log-file <path>` passed to `agy acp` for silent retry-storm detection. */
	logFile?: string;
	/** Added to the environment `agy acp` and its hooks inherit. */
	env?: Record<string, string>;
	/** Decides Agy's `session/request_permission` requests; returns an optionId or boolean (true to allow once). */
	onPermissionRequest?: (request: AcpPermissionRequest) => boolean | string | Promise<boolean | string>;
	/** Answers ACP elicitation requests; omitted or failing requests cancel cleanly. */
	onElicitationRequest?: (request: AcpElicitationRequest) => AcpElicitationResponse | Promise<AcpElicitationResponse>;
	handshakeTimeoutMs?: number;
	log?: (message: string) => void;
}

function isExecutable(filePath: string): boolean {
	try {
		accessSync(filePath, fsConstants.X_OK);
		return true;
	} catch {
		return false;
	}
}

/** Resolves the `agy` CLI binary path from explicit override, env var, PATH, or standard Homebrew locations. */
export function resolveAgyBinary(override?: string): string | undefined {
	const explicit = override?.trim() || process.env.PI_AGY_ACP_BIN?.trim();
	if (explicit) {
		return isExecutable(explicit) ? explicit : undefined;
	}

	const names = IS_WINDOWS ? ["agy.exe", "agy.cmd", "agy"] : ["agy"];
	const pathDirs = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
	const home = homedir();
	const extraDirs = IS_WINDOWS
		? [process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "agy", "bin") : ""].filter(Boolean)
		: [join(home, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"];
	const searchDirs = [...pathDirs, ...extraDirs];
	const seen = new Set<string>();

	for (const dir of searchDirs) {
		if (seen.has(dir)) continue;
		seen.add(dir);
		for (const name of names) {
			const candidate = join(dir, name);
			if (isExecutable(candidate)) return candidate;
		}
	}
	return undefined;
}

const abortError = (): Error => new Error("Request was aborted");

function abortable<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
	if (!signal) return promise;
	if (signal.aborted) {
		// Prevent an unhandled rejection if the underlying promise rejects after early abort.
		promise.catch(() => {});
		return Promise.reject(abortError());
	}
	return new Promise<T>((resolvePromise, rejectPromise) => {
		const onAbort = () => rejectPromise(abortError());
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(resolvePromise, rejectPromise).finally(() => signal.removeEventListener("abort", onAbort));
	});
}

function settleWithin(promise: Promise<unknown>, ms: number): Promise<void> {
	return new Promise((resolvePromise) => {
		const timer = setTimeout(resolvePromise, ms);
		timer.unref();
		const done = () => {
			clearTimeout(timer);
			resolvePromise();
		};
		promise.then(done, done);
	});
}

function signalTree(proc: ChildProcess, signal: NodeJS.Signals): void {
	if (proc.exitCode !== null || proc.signalCode !== null) return;
	try {
		if (proc.pid !== undefined && !IS_WINDOWS) process.kill(-proc.pid, signal);
		else proc.kill(signal);
	} catch {
		// Already gone.
	}
}

const running = new Set<ChildProcess>();

const killRunning = (): void => {
	for (const proc of running) signalTree(proc, "SIGTERM");
};

function onParentSignal(signal: NodeJS.Signals): void {
	killRunning();
	if (process.listenerCount(signal) === 1) {
		setParentHooks(false);
		process.kill(process.pid, signal);
	}
}

function setParentHooks(on: boolean): void {
	const method = on ? "on" : "off";
	process[method]("exit", killRunning);
	for (const signal of PARENT_SIGNALS) process[method](signal, onParentSignal);
}

function trackProcess(proc: ChildProcess): void {
	if (running.size === 0) setParentHooks(true);
	running.add(proc);
}

function terminateProcess(proc: ChildProcess): void {
	if (running.delete(proc) && running.size === 0) setParentHooks(false);
	signalTree(proc, "SIGTERM");
	setTimeout(() => signalTree(proc, "SIGKILL"), KILL_GRACE_MS).unref();
}

interface PendingRequest {
	resolve: (result: unknown) => void;
	reject: (error: Error) => void;
}

interface StdoutFrames {
	data(bytes: Uint8Array): void;
	end(): void;
}

interface Connection {
	starting?: Promise<void>;
	waiters: number;
	write?: (frame: string) => boolean;
	shutdown?: (reason: Error) => void;
	closed?: Error;
	binaryPath: string;
	binarySig?: string;
	sessions: Map<string, AcpSessionConfig>;
	availableCommands: Map<string, AcpAvailableCommand[]>;
	cancellingSessions: Set<string>;
	/** Signs in the Agy this connection runs, which keeps its own sign-in over SSH. */
	signInCommand: string;
}

export class AgyAcpClient implements AcpTransport {
	private readonly options: AgyAcpClientOptions;
	private readonly handshakeTimeoutMs: number;
	private readonly log: (message: string) => void;
	private conn: Connection | null = null;
	private ready: Promise<AcpAgentInfo> | null = null;
	private info: AcpAgentInfo | undefined;
	private disposed = false;
	private nextId = 1;
	private readonly pending = new Map<RpcId, PendingRequest>();
	private readonly listeners = new Map<string, AcpUpdateListener>();
	private readonly observers = new Set<{ observer: AcpUpdateObserver; onDisconnect?: () => void }>();
	private draining: Promise<void> = Promise.resolve();

	constructor(options: AgyAcpClientOptions) {
		this.options = options;
		this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
		this.log = options.log ?? (() => {});
	}

	ensureReady(signal?: AbortSignal): Promise<AcpAgentInfo> {
		if (this.disposed) return Promise.reject(new Error("AgyAcpClient was disposed"));
		if (signal?.aborted) return Promise.reject(abortError());
		this.ready ??= this.handshake();
		const ready = abortable(this.ready, signal);
		const conn = this.conn;
		if (!conn?.starting || this.info) return ready;
		// One caller cancelling must not kill a shared start another caller still needs.
		conn.waiters++;
		return ready.finally(() => {
			if (--conn.waiters === 0 && signal?.aborted && !this.info) this.close(conn, abortError());
		});
	}

	agentInfo(): AcpAgentInfo | undefined {
		return this.info;
	}

	logFile(): string | undefined {
		return this.options.logFile;
	}

	isBinaryStale(): boolean {
		if (!this.conn || !this.conn.binarySig) return false;
		const current = binarySignature(this.conn.binaryPath);
		return current !== undefined && current !== this.conn.binarySig;
	}

	private additionalDirsParam(options: AcpSessionStartOptions): { additionalDirectories?: string[] } {
		if (!this.info?.supportsAdditionalDirectories) return {};
		const dirs = (options.additionalDirectories ?? this.options.additionalDirs ?? [])
			.map((dir) => dir.trim())
			.filter(Boolean);
		return dirs.length > 0 ? { additionalDirectories: dirs } : {};
	}

	async createSession(options: AcpSessionStartOptions): Promise<{ sessionId: string; config: AcpSessionConfig }> {
		await this.ensureReady(options.signal);
		if (options.signal?.aborted) throw abortError();
		const conn = this.requireConnection();
		const raw = await abortable(
			this.request(
				"session/new",
				{
					cwd: options.cwd,
					mcpServers: options.mcpServers ?? [],
					...this.additionalDirsParam(options),
					...systemPromptMeta(options),
				},
				this.handshakeTimeoutMs,
			),
			options.signal,
		);
		const parsed = parseNewSessionResult(raw);
		conn.sessions.set(parsed.sessionId, parsed.config);
		return parsed;
	}

	async resumeSession(options: AcpSessionResumeOptions): Promise<{ sessionId: string; config: AcpSessionConfig }> {
		await this.ensureReady(options.signal);
		if (options.signal?.aborted) throw abortError();
		const conn = this.requireConnection();
		const raw = await abortable(
			this.request(
				"session/resume",
				{
					sessionId: options.sessionId,
					cwd: options.cwd,
					mcpServers: options.mcpServers ?? [],
					...this.additionalDirsParam(options),
					...systemPromptMeta(options),
				},
				this.handshakeTimeoutMs,
			),
			options.signal,
		);
		const config = parseSessionConfig(raw);
		conn.sessions.set(options.sessionId, config);
		return { sessionId: options.sessionId, config };
	}

	async forkSession(options: AcpSessionForkOptions): Promise<{ sessionId: string; config: AcpSessionConfig }> {
		await this.ensureReady(options.signal);
		if (options.signal?.aborted) throw abortError();
		const conn = this.requireConnection();
		const raw = await abortable(
			this.request(
				"session/fork",
				{
					sessionId: options.sessionId,
					cwd: options.cwd,
					mcpServers: options.mcpServers ?? [],
					...this.additionalDirsParam(options),
					...forkSessionMeta(options),
				},
				this.handshakeTimeoutMs,
			),
			options.signal,
		);
		const parsed = parseForkSessionResult(raw);
		conn.sessions.set(parsed.sessionId, parsed.config);
		return parsed;
	}

	async listSessions(options: { cwd?: string; signal?: AbortSignal } = {}): Promise<AcpSessionSummary[]> {
		await this.ensureReady(options.signal);
		if (options.signal?.aborted) throw abortError();
		const all: AcpSessionSummary[] = [];
		const seenIds = new Set<string>();
		const seenCursors = new Set<string>();
		let cursor: string | undefined;
		for (let page = 0; page < 20; page++) {
			if (options.signal?.aborted) throw abortError();
			const params: Record<string, unknown> = {
				...(options.cwd ? { cwd: options.cwd } : {}),
				...(cursor ? { cursor } : {}),
			};
			const raw = await abortable(this.request("session/list", params, this.handshakeTimeoutMs), options.signal);
			const parsed = parseListSessionsPage(raw);
			for (const session of parsed.sessions) {
				if (seenIds.has(session.sessionId)) continue;
				seenIds.add(session.sessionId);
				all.push(session);
			}
			if (!parsed.nextCursor || seenCursors.has(parsed.nextCursor)) break;
			seenCursors.add(parsed.nextCursor);
			cursor = parsed.nextCursor;
		}
		return all;
	}

	async loadSession(options: AcpSessionResumeOptions): Promise<{ sessionId: string; config: AcpSessionConfig }> {
		await this.ensureReady(options.signal);
		if (options.signal?.aborted) throw abortError();
		const conn = this.requireConnection();
		const raw = await abortable(
			this.request(
				"session/load",
				{
					sessionId: options.sessionId,
					cwd: options.cwd,
					mcpServers: options.mcpServers ?? [],
					...this.additionalDirsParam(options),
					...systemPromptMeta(options),
				},
				this.handshakeTimeoutMs,
			),
			options.signal,
		);
		const config = parseSessionConfig(raw);
		const sessionId = isRecord(raw) && typeof raw.sessionId === "string" && raw.sessionId.length > 0
			? raw.sessionId
			: options.sessionId;
		conn.sessions.set(sessionId, config);
		return { sessionId, config };
	}

	async closeSession(sessionId: string): Promise<void> {
		this.listeners.delete(sessionId);
		const conn = this.conn;
		if (!conn) return;
		conn.sessions.delete(sessionId);
		conn.availableCommands.delete(sessionId);
		conn.cancellingSessions.delete(sessionId);
		try {
			await this.request("session/close", { sessionId }, 5_000);
		} catch {
			// Best effort: session may already be closed or server shutting down.
		}
	}

	sessionConfig(sessionId: string): AcpSessionConfig | undefined {
		return this.conn?.sessions.get(sessionId);
	}

	availableCommands(sessionId: string): readonly AcpAvailableCommand[] | undefined {
		return this.conn?.availableCommands.get(sessionId);
	}

	isConnected(): boolean {
		return this.conn?.write !== undefined;
	}

	async setConfigOption(
		sessionId: string,
		configId: string,
		value: string,
		signal?: AbortSignal,
	): Promise<AcpSessionConfig> {
		await this.ensureReady(signal);
		if (signal?.aborted) throw abortError();
		const conn = this.conn;
		const raw = await abortable(
			this.request("session/set_config_option", { sessionId, configId, value }, this.handshakeTimeoutMs),
			signal,
		);
		const existing = conn?.sessions.get(sessionId);
		const nextConfig = parseSessionConfig(raw, existing);
		conn?.sessions.set(sessionId, nextConfig);
		return nextConfig;
	}

	async setModel(sessionId: string, modelId: string, signal?: AbortSignal): Promise<AcpSessionConfig> {
		await this.ensureReady(signal);
		if (signal?.aborted) throw abortError();
		const conn = this.conn;
		const raw = await abortable(
			this.request("session/set_model", { sessionId, modelId }, this.handshakeTimeoutMs),
			signal,
		);
		const existing = conn?.sessions.get(sessionId);
		const parsed = parseSessionConfig(raw, existing);
		const model = parsed.model ?? existing?.model ?? { configId: null, currentValue: undefined, choices: [] };
		const nextConfig: AcpSessionConfig = { ...parsed, model: { ...model, currentValue: modelId } };
		conn?.sessions.set(sessionId, nextConfig);
		return nextConfig;
	}

	async setMode(sessionId: string, modeId: string, signal?: AbortSignal): Promise<AcpSessionConfig> {
		await this.ensureReady(signal);
		if (signal?.aborted) throw abortError();
		const conn = this.conn;
		const modeConfigId = conn?.sessions.get(sessionId)?.mode?.configId;
		if (modeConfigId) return await this.setConfigOption(sessionId, modeConfigId, modeId, signal);
		const raw = await abortable(
			this.request("session/set_mode", { sessionId, modeId }, this.handshakeTimeoutMs),
			signal,
		);
		const existing = conn?.sessions.get(sessionId);
		const parsed = parseSessionConfig(raw, existing);
		const mode = parsed.mode ?? existing?.mode ?? { configId: null, currentValue: undefined, choices: [] };
		const nextConfig: AcpSessionConfig = { ...parsed, mode: { ...mode, currentValue: modeId } };
		conn?.sessions.set(sessionId, nextConfig);
		return nextConfig;
	}

	async logout(signal?: AbortSignal): Promise<void> {
		await this.ensureReady(signal);
		if (signal?.aborted) throw abortError();
		await abortable(this.request("auth/logout", {}, this.handshakeTimeoutMs), signal);
	}

	setUpdateListener(sessionId: string, listener: AcpUpdateListener | undefined): void {
		if (listener) this.listeners.set(sessionId, listener);
		else this.listeners.delete(sessionId);
	}

	observeSessionUpdates(observer: AcpUpdateObserver, onDisconnect?: () => void): () => void {
		if (this.disposed) return () => {};
		const subscription = { observer, onDisconnect };
		this.observers.add(subscription);
		return () => {
			this.observers.delete(subscription);
		};
	}

	private disconnectObservers(): void {
		const subscriptions = [...this.observers];
		this.observers.clear();
		for (const { onDisconnect } of subscriptions) {
			try {
				onDisconnect?.();
			} catch (error) {
				this.log(`disconnect observer failed: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
	}

	async prompt(request: AcpPromptCall): Promise<AcpPromptResult> {
		if (!request.steer) await this.draining;
		if (request.signal?.aborted) return { stopReason: "cancelled", usage: undefined };
		const conn = this.conn;
		conn?.cancellingSessions.delete(request.sessionId);
		const response = this.request("session/prompt", { sessionId: request.sessionId, prompt: request.prompt });
		const finished = response.then((raw) => parsePromptResult(raw));
		const signal = request.signal;
		if (!signal) return await finished;
		return await new Promise<AcpPromptResult>((resolvePromise, rejectPromise) => {
			let settled = false;
			const onAbort = () => {
				if (settled) return;
				settled = true;
				if (!conn?.cancellingSessions.has(request.sessionId)) {
					this.cancel(request.sessionId);
				}
				this.draining = settleWithin(response, CANCEL_GRACE_MS);
				resolvePromise({ stopReason: "cancelled", usage: undefined });
			};
			signal.addEventListener("abort", onAbort, { once: true });
			finished.then(
				(value) => {
					if (settled) return;
					settled = true;
					resolvePromise(value);
				},
				(error) => {
					if (settled) return;
					settled = true;
					rejectPromise(error);
				},
			).finally(() => signal.removeEventListener("abort", onAbort));
		});
	}

	cancel(sessionId: string): void {
		this.conn?.cancellingSessions.add(sessionId);
		this.notify("session/cancel", { sessionId });
	}

	dispose(): void {
		this.disposed = true;
		if (this.conn) this.close(this.conn, new Error("AgyAcpClient was disposed"));
		else this.disconnectObservers();
		if (!this.options.startProcess && this.options.logFile && process.env.PI_AGY_ACP_DEBUG !== "1") {
			cleanupAgyLogFiles(this.options.logFile);
		}
	}

	private requireConnection(): Connection {
		if (!this.conn) throw new Error("agy acp is not running");
		return this.conn;
	}

	private async handshake(): Promise<AcpAgentInfo> {
		const conn = this.connect();
		try {
			if (conn.starting) await conn.starting;
			if (conn.closed) throw conn.closed;
			const raw = await this.request(
				"initialize",
				{
					protocolVersion: ACP_PROTOCOL_VERSION,
					clientCapabilities: {
						fs: { readTextFile: false, writeTextFile: false },
						terminal: false,
						...(this.options.onElicitationRequest ? { elicitation: { form: {} } } : {}),
					},
					clientInfo: { name: CLIENT_NAME, version: CLIENT_VERSION },
				},
				this.handshakeTimeoutMs,
			);
			if (conn.closed) throw conn.closed;
			const info = parseInitializeResult(raw);
			if (info.protocolVersion !== ACP_PROTOCOL_VERSION) {
				throw new Error(
					`agy acp speaks ACP v${info.protocolVersion}; ${CLIENT_NAME} supports v${ACP_PROTOCOL_VERSION}.`,
				);
			}
			this.info = info;
			return info;
		} catch (error) {
			this.close(conn, error instanceof Error ? error : new Error(String(error)));
			throw error;
		}
	}

	private connect(): Connection {
		const { startProcess, binaryPath } = this.options;
		const binary = startProcess ? binaryPath : resolveAgyBinary(binaryPath);
		if (startProcess && (!binary || !isAbsolute(binary) || binary.includes("\0"))) {
			throw new Error("Starting agy acp through the host requires an absolute binaryPath.");
		}
		if (!binary) {
			throw new Error(
				"Antigravity CLI ('agy') was not found on PATH. Install it or set PI_AGY_ACP_BIN to its path.",
			);
		}
		const args = ["acp"];
		if (this.options.processPerSession !== false) args.push("--process-per-session");
		if (this.options.geminiDir) args.push("--gemini-dir", this.options.geminiDir);
		if (this.options.sandbox) args.push("--sandbox");
		if (this.options.logFile) args.push("--log-file", this.options.logFile);
		for (const dir of this.options.additionalDirs ?? []) {
			if (dir.trim()) args.push("--add-dir", dir.trim());
		}
		assertValidAgySpawnArgs(args);

		const signInArgs = this.options.geminiDir ? ["acp", "--gemini-dir", this.options.geminiDir, "--login"] : ["acp", "--login"];
		const conn: Connection = {
			waiters: 0,
			binaryPath: binary,
			sessions: new Map(),
			availableCommands: new Map(),
			cancellingSessions: new Set(),
			signInCommand: [binary, ...signInArgs].join(" "),
		};
		const stdout = this.stdoutFrames(conn);
		if (startProcess) {
			this.conn = conn;
			// Stop waiting immediately on disposal. A host start already in flight can still
			// return a handle; startHostProcess is responsible for closing it in that case.
			const stopped = Promise.withResolvers<never>();
			conn.shutdown = stopped.reject;
			const ms = this.handshakeTimeoutMs;
			const timer = setTimeout(() => stopped.reject(new Error(`agy acp start timed out after ${ms}ms`)), ms).unref();
			const started = this.startHostProcess(conn, startProcess, args, stdout);
			conn.starting = Promise.race([started, stopped.promise]).finally(() => clearTimeout(timer));
		} else {
			this.startNodeProcess(conn, args, stdout);
			this.conn = conn;
		}
		return conn;
	}

	private startNodeProcess(conn: Connection, args: string[], stdout: StdoutFrames): void {
		const proc = spawn(conn.binaryPath, args, {
			env: buildSubprocessEnv(this.options.env),
			detached: !IS_WINDOWS,
			stdio: ["pipe", "pipe", "pipe"],
		});
		conn.binarySig = binarySignature(conn.binaryPath);
		conn.write = (frame) => {
			if (!proc.stdin.writable) return false;
			proc.stdin.write(frame);
			return true;
		};
		conn.shutdown = () => terminateProcess(proc);
		trackProcess(proc);

		const stderrTail: string[] = [];
		proc.stdin.on("error", (error) => this.log(`stdin error: ${error.message}`));
		proc.stderr.on("data", (chunk: Buffer) => {
			const text = chunk.toString();
			this.log(`stderr: ${text.trimEnd()}`);
			for (const line of text.split(/\r?\n/)) {
				const trimmed = line.trim();
				if (!trimmed) continue;
				stderrTail.push(trimmed);
				if (stderrTail.length > MAX_STDERR_LINES) stderrTail.shift();
			}
		});
		proc.stdout.on("data", stdout.data);
		proc.stdout.on("end", stdout.end);
		proc.on("error", (error: NodeJS.ErrnoException) => {
			this.close(conn, new Error(`Failed to start agy acp ('${conn.binaryPath}'): ${error.message}`));
		});
		// Use `close` (after stdout drains) rather than `exit` so a final JSON-RPC
		// error response emitted right before process exit is still delivered.
		proc.on("close", (code, signal) => {
			const tail = stderrTail.length > 0 ? `\nLast stderr:\n${stderrTail.join("\n")}` : "";
			this.close(conn, new Error(`agy acp exited unexpectedly (code ${code}, signal ${signal})${tail}`));
		});
	}

	private async startHostProcess(
		conn: Connection,
		start: NonNullable<AgyAcpClientOptions["startProcess"]>,
		args: string[],
		stdout: StdoutFrames,
	): Promise<void> {
		const proc = await start({ argv: [conn.binaryPath, ...args], env: { ...this.options.env }, onStdout: stdout.data });
		const shutdown = () => {
			try {
				proc.close();
			} catch {
				// The machine may already be gone.
			}
		};
		const exited = (reason: Error) => {
			stdout.end();
			this.close(conn, reason);
		};
		// Observe even a late handle before closing it: close() can reject exited.
		proc.exited.then(
			(code) => exited(new Error(`agy acp exited unexpectedly (code ${code})`)),
			() => exited(new Error("agy acp exited unexpectedly (process lost)")),
		);
		if (conn.closed) {
			shutdown();
			return;
		}
		conn.shutdown = shutdown;
		conn.write = (frame) => {
			try {
				proc.write(frame);
				return true;
			} catch {
				this.close(conn, new Error("Failed to write to agy acp"));
				return false;
			}
		};
	}

	private stdoutFrames(conn: Connection): StdoutFrames {
		let stdoutBuf: Buffer = Buffer.alloc(0);
		let discardingOversized = false;
		const consumeLine = (rawLine: string) => {
			if (this.conn !== conn) return;
			try {
				this.handleLine(stripChromiumNoise(rawLine));
			} catch (error) {
				this.log(`line handler failed: ${String(error)}`);
			}
		};
		const data = (bytes: Uint8Array) => {
			if (this.conn !== conn) return;
			let chunk = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
			if (discardingOversized) {
				const nl = chunk.indexOf(0x0a);
				if (nl < 0) return;
				discardingOversized = false;
				chunk = chunk.subarray(nl + 1);
				if (chunk.length === 0) return;
			}
			stdoutBuf = stdoutBuf.length === 0 ? chunk : Buffer.concat([stdoutBuf, chunk]);
			while (true) {
				const nl = stdoutBuf.indexOf(0x0a);
				if (nl < 0) {
					if (stdoutBuf.length > MAX_NDJSON_FRAME_BYTES) {
						this.log(`discarded oversized ACP NDJSON frame (>${MAX_NDJSON_FRAME_BYTES} bytes)`);
						stdoutBuf = Buffer.alloc(0);
						discardingOversized = true;
					}
					break;
				}
				const frame = stdoutBuf.subarray(0, nl);
				stdoutBuf = stdoutBuf.subarray(nl + 1);
				if (frame.length > MAX_NDJSON_FRAME_BYTES) {
					this.log(`discarded oversized ACP NDJSON frame (${frame.length} bytes)`);
					continue;
				}
				consumeLine(frame.toString("utf8").replace(/\r$/, ""));
			}
		};
		const end = () => {
			if (this.conn === conn && !discardingOversized && stdoutBuf.length > 0 && stdoutBuf.length <= MAX_NDJSON_FRAME_BYTES) {
				consumeLine(stdoutBuf.toString("utf8").replace(/\r$/, ""));
			}
			stdoutBuf = Buffer.alloc(0);
		};
		return { data, end };
	}

	private close(conn: Connection, reason: Error): void {
		if (this.conn !== conn) return;
		this.log(`closing connection: ${reason.message}`);
		conn.closed = reason;
		this.conn = null;
		this.ready = null;
		this.info = undefined;
		this.draining = Promise.resolve();
		for (const entry of [...this.pending.values()]) entry.reject(reason);
		this.pending.clear();
		if (this.options.startProcess) this.listeners.clear();
		conn.shutdown?.(reason);
		this.disconnectObservers();
	}

	private write(message: object): boolean {
		const write = this.conn?.write;
		if (!write) return false;
		const serialized = JSON.stringify(message, (_key, value: unknown) =>
			typeof value === "string" ? sanitizeJsonString(value) : value,
		);
		return write(`${serialized}\n`);
	}

	private notify(method: string, params: unknown): void {
		this.write({ jsonrpc: "2.0", method, params });
	}

	private request(method: string, params: unknown, timeoutMs?: number): Promise<unknown> {
		const id = this.nextId++;
		return new Promise<unknown>((resolvePromise, rejectPromise) => {
			let timer: NodeJS.Timeout | undefined;
			const settle = () => {
				this.pending.delete(id);
				if (timer) clearTimeout(timer);
			};
			const entry: PendingRequest = {
				resolve: (result) => {
					settle();
					resolvePromise(result);
				},
				reject: (error) => {
					settle();
					rejectPromise(error);
				},
			};
			this.pending.set(id, entry);
			if (timeoutMs !== undefined) {
				timer = setTimeout(() => entry.reject(new Error(`${method} timed out after ${timeoutMs}ms`)), timeoutMs);
				timer.unref();
			}
			if (!this.write({ jsonrpc: "2.0", id, method, params })) {
				entry.reject(new Error(`Cannot send ${method}: agy acp is not running`));
			}
		});
	}

	private handleLine(line: string): void {
		if (!line.trim()) return;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			this.log("discarded malformed NDJSON line");
			return;
		}
		const message = parseRpcMessage(parsed);
		if (!message) return;

		if (message.kind === "request") {
			if (message.method === "session/request_permission") {
				const request = parsePermissionRequest(message.params);
				const conn = this.conn;
				if (conn && request.sessionId && conn.cancellingSessions.has(request.sessionId)) {
					this.log(`permission request ${request.toolCallId ?? "?"} withheld while cancelling ${request.sessionId}`);
					return;
				}
				void Promise.resolve()
					.then(() => this.options.onPermissionRequest?.(request) ?? false)
					.catch(() => false)
					.then((decision) => {
						if (this.conn !== conn) return;
						if (conn && request.sessionId && conn.cancellingSessions.has(request.sessionId)) {
							this.log(`permission reply ${request.toolCallId ?? "?"} withheld while cancelling ${request.sessionId}`);
							return;
						}
						const label = typeof decision === "string" ? decision : decision ? "allow" : "reject";
						this.log(`permission request ${request.toolCallId ?? "?"} (${request.title ?? "?"}) -> ${label}`);
						this.write({ jsonrpc: "2.0", id: message.id, result: permissionOutcome(message.params, decision) });
					});
				return;
			}
			if (message.method === "elicitation/create" || message.method === "session/elicit") {
				const request = parseElicitationRequest(message.params);
				const conn = this.conn;
				void Promise.resolve()
					.then(() => this.options.onElicitationRequest?.(request))
					.catch(() => undefined)
					.then((response) => {
						if (this.conn !== conn) return;
						const outcome = elicitationOutcome(response);
						this.log(`elicitation request ${request.sessionId ?? request.requestId ?? "?"} -> ${outcome.action}`);
						this.write({ jsonrpc: "2.0", id: message.id, result: outcome });
					});
				return;
			}
			this.write({
				jsonrpc: "2.0",
				id: message.id,
				error: {
					code: RPC_METHOD_NOT_FOUND,
					message: `pi-agy-acp does not handle server request '${message.method}'`,
				},
			});
			return;
		}

		if (message.kind === "notification") {
			if (message.method === "session/update") this.dispatchUpdate(message.params);
			return;
		}

		const entry = this.pending.get(message.id);
		if (!entry) return;
		if (message.outcome.ok) entry.resolve(message.outcome.result);
		else {
			const { code } = message.outcome.error;
			const text = code === ACP_AUTH_REQUIRED && this.conn
				? this.options.startProcess
					? "Antigravity is not signed in. Use the manual login command in the provider settings."
					: `Antigravity is not signed in for Pi. Run: ${this.conn.signInCommand}`
				: message.outcome.error.message;
			entry.reject(new AcpRpcError(text, code));
		}
	}

	private dispatchUpdate(params: unknown): void {
		if (!isRecord(params) || typeof params.sessionId !== "string") return;
		const { sessionId } = params;
		const conn = this.conn;
		if (conn) {
			const existing = conn.sessions.get(sessionId);
			const nextConfig = existing && parseConfigOptionUpdate(params, existing);
			if (existing && nextConfig) conn.sessions.set(sessionId, nextConfig);
		}
		const update = parseSessionUpdate(params) ?? undefined;
		if (conn && update?.type === "available_commands_update") {
			conn.availableCommands.set(sessionId, update.commands);
		}
		const listener = this.listeners.get(sessionId);
		if (listener && update) listener(update, params);
		for (const { observer } of [...this.observers]) {
			try {
				observer(sessionId, update, params);
			} catch (error) {
				this.log(`update observer failed: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
	}
}
