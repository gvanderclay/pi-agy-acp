/**
 * Operational observability & safety helpers:
 * - Redacted daily rotating debug log (`0o600`)
 * - Opt-in raw ACP trace writer (`PI_AGY_TRACE=1`)
 * - `--log-file` silent 429/5xx retry-storm monitor (`agy >= 1.5.18`)
 * - Official `antigravity-cli/settings.json` `useG1Credits` inspection
 * - Untrusted workspace `.agents/{hooks,mcp_config}.json` detector
 * - Semver helper for official `agy` capability gating
 */

import {
	appendFileSync,
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	rmSync,
	statSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { isRecord } from "./acp-wire.ts";

const REDACT_PATTERNS: ReadonlyArray<[RegExp, string]> = [
	[/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[REDACTED]"],
	[/\bya29\.[A-Za-z0-9._-]{12,}/g, "ya29.[REDACTED]"],
	[/\bAIza[0-9A-Za-z_-]{20,}/g, "AIza[REDACTED]"],
	[/([?&](?:access_token|refresh_token|id_token|api_key|key|token|code)=)[^&\s"'<>]+/gi, "$1[REDACTED]"],
	[/("(?:access_token|refresh_token|id_token|api_key|apiKey|authorization|token|x-pi-agy-token)"\s*:\s*")[^"]+/gi, "$1[REDACTED]"],
];

/** Scrubs bearer tokens, Google OAuth/API keys, and OAuth query strings before writing to disk. */
export function redactLogText(text: string): string {
	let out = text;
	for (const [pattern, replacement] of REDACT_PATTERNS) {
		out = out.replace(pattern, replacement);
	}
	return out;
}

function dayStamp(date = new Date()): string {
	const year = date.getUTCFullYear();
	const month = String(date.getUTCMonth() + 1).padStart(2, "0");
	const day = String(date.getUTCDate()).padStart(2, "0");
	return `${year}-${month}-${day}`;
}

/** Daily rotating debug logger (`debug-YYYY-MM-DD.log`, mode `0o600`) with token redaction. */
export function createDebugLogger(cacheDir: string): { log: (message: string) => void; currentLogPath: () => string } {
	let dirReady = false;
	let fallbackStderr = false;
	const currentLogPath = (): string => join(cacheDir, `debug-${dayStamp()}.log`);
	const log = (message: string): void => {
		const sanitized = redactLogText(message);
		const line = `${new Date().toISOString()} [agy-native:${process.pid}] ${sanitized}\n`;
		if (!fallbackStderr) {
			const logPath = currentLogPath();
			try {
				if (!dirReady) {
					mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
					dirReady = true;
				}
				appendFileSync(logPath, line, { mode: 0o600 });
				return;
			} catch (error) {
				fallbackStderr = true;
				process.stderr.write(
					`[agy-native] Cannot write ${logPath}: ${error instanceof Error ? error.message : String(error)}\n`,
				);
			}
		}
		process.stderr.write(line);
	};
	return { log, currentLogPath };
}

/** Opt-in raw `session/update` JSONL recorder enabled via `PI_AGY_TRACE=1`. */
export function createTraceWriter(cacheDir: string): ((sessionId: string, raw: unknown) => void) | undefined {
	if (process.env.PI_AGY_TRACE !== "1") return undefined;
	let dirReady = false;
	const tracePath = join(cacheDir, `trace-${dayStamp()}.jsonl`);
	return (sessionId, raw) => {
		try {
			if (!dirReady) {
				mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
				dirReady = true;
			}
			const payload = redactLogText(JSON.stringify({ ts: new Date().toISOString(), sessionId, raw }));
			appendFileSync(tracePath, `${payload}\n`, { mode: 0o600 });
		} catch {
			// Best effort; tracing must never disrupt turns.
		}
	};
}

// --- Semver helpers ---------------------------------------------------------

export function parseSemver(version: string): [number, number, number] | undefined {
	const match = /(\d+)\.(\d+)\.(\d+)/.exec(version);
	if (!match) return undefined;
	return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function semverAtLeast(version: string, minVersion: string): boolean {
	const actual = parseSemver(version);
	const required = parseSemver(minVersion);
	if (!actual || !required) return true;
	for (let i = 0; i < 3; i++) {
		if (actual[i]! > required[i]!) return true;
		if (actual[i]! < required[i]!) return false;
	}
	return true;
}

/** True unless an official Antigravity binary older than 1.5.28 is detected. */
export function supportsMidBranchForkVersion(agentName: string, version: string): boolean {
	const lower = agentName.toLowerCase();
	if (!lower.includes("antigravity") && !lower.includes("agy")) return true;
	if (!parseSemver(version)) return true;
	return semverAtLeast(version, "1.5.28");
}

// --- Credits & Workspace Safety Inspection ----------------------------------

export interface AgyCreditsStatus {
	enabled: boolean;
	configured: boolean;
	settingsPath: string;
}

/**
 * Inspects official `agy` CLI `settings.json` under `geminiDir` for `useG1Credits` / `useAiCredits`.
 */
export function inspectAgyCreditsSetting(geminiDir: string): AgyCreditsStatus {
	const candidates = [
		join(geminiDir, "antigravity-cli", "settings.json"),
		join(geminiDir, "settings.json"),
		join(geminiDir, "config", "config.json"),
	];
	for (const settingsPath of candidates) {
		if (!existsSync(settingsPath)) continue;
		try {
			const parsed: unknown = JSON.parse(readFileSync(settingsPath, "utf8"));
			if (!isRecord(parsed)) continue;
			if (typeof parsed.useG1Credits === "boolean") {
				return { enabled: parsed.useG1Credits, configured: true, settingsPath };
			}
			if (typeof parsed.useAiCredits === "boolean") {
				return { enabled: parsed.useAiCredits, configured: true, settingsPath };
			}
		} catch {
			// Ignore malformed or unreadable settings file.
		}
	}
	return { enabled: false, configured: false, settingsPath: candidates[0]! };
}

/**
 * Detects repo-local `.agents/hooks.json` or `.agents/mcp_config.json` files
 * that `agy acp` loads automatically without a trust prompt.
 */
export function detectWorkspaceAgyConfig(cwd: string): string[] {
	const candidates = [
		join(cwd, ".agents", "hooks.json"),
		join(cwd, ".agents", "mcp_config.json"),
	];
	return candidates.filter((filePath) => existsSync(filePath));
}

// --- `--log-file` Silent 429/5xx Retry-Storm Monitor ------------------------

/** Matches glog lines from `agy >= 1.5.18` retrying silently on 429/5xx. */
const FAILED_ATTEMPT_LINE = /^[IWEF]\d{4} [\d:.]+\s+\d+ [^\]]*\] Run: attempt (\d+) failed \((.*)\), retrying in /;
const ERROR_REPORT_LINE = /^E\d{4} [\d:.]+\s+\d+ errorreport\.go:\d+\] (.*)$/;
const IGNORED_BOOT_ERROR_REPORT = /error getting token source: You are not logged into Antigravity/i;
const RETRYABLE_HTTP_OR_GRPC =
	/\b(?:429|500|502|503|504|RESOURCE_EXHAUSTED|UNAVAILABLE|INTERNAL|DEADLINE_EXCEEDED)\b|rate.?limit|too many requests/i;

function isPidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** Removes `baseLogFile` and any `<baseLogFile>.<workerPid>` sibling worker logs created by `--process-per-session`. */
export function cleanupAgyLogFiles(baseLogFile: string): void {
	const dir = dirname(baseLogFile);
	const base = basename(baseLogFile);
	try {
		rmSync(baseLogFile, { force: true });
	} catch {
		// Best effort.
	}
	try {
		for (const name of readdirSync(dir)) {
			if (name.startsWith(`${base}.`) && /^\d+$/.test(name.slice(base.length + 1))) {
				try {
					rmSync(join(dir, name), { force: true });
				} catch {
					// Best effort.
				}
			}
		}
	} catch {
		// Directory may not exist.
	}
}

/** Prunes orphaned `agy-acp-<deadPid>.log*` files left behind by crashed Pi processes. */
export function pruneDeadAgyLogFiles(cacheDir: string): void {
	try {
		for (const name of readdirSync(cacheDir)) {
			const match = /^agy-acp-(\d+)\.log(?:\.(\d+))?$/.exec(name);
			if (!match) continue;
			const piPid = Number(match[1]);
			const workerPid = match[2] ? Number(match[2]) : undefined;
			if (piPid === process.pid) continue;
			if (!isPidAlive(piPid) && (!workerPid || !isPidAlive(workerPid))) {
				try {
					rmSync(join(cacheDir, name), { force: true });
				} catch {
					// Best effort.
				}
			}
		}
	} catch {
		// Cache dir may not exist yet.
	}
}

interface TailState {
	offset: number;
	rest: string;
	decoder: StringDecoder;
}

export interface LogStormEvent {
	kind: "retry_storm" | "error_report";
	detail: string;
	attempts: number;
	elapsedMs: number;
}

export interface LogRetryEvent {
	attempts: number;
	detail: string;
}

export interface AgyLogMonitorOptions {
	logFile: string;
	retryStormLimitMs: number;
	pollIntervalMs?: number;
	onStorm: (event: LogStormEvent) => void;
	onRetry?: (event: LogRetryEvent) => void;
}

/**
 * Tails `agy acp --log-file <path>` and any sibling `--process-per-session`
 * worker logs (`<path>.<workerPid>`) ONLY while a prompt is in flight.
 * Detects sustained silent 429/5xx retry loops so Pi fails fast instead of
 * waiting 3–5 minutes for `agy`'s internal backoff to exhaust.
 */
export class AgyLogMonitor {
	private readonly logFile: string;
	private readonly retryStormLimitMs: number;
	private readonly pollIntervalMs: number;
	private readonly onStorm: (event: LogStormEvent) => void;
	private readonly onRetry?: (event: LogRetryEvent) => void;
	private readonly tails = new Map<string, TailState>();
	private timer: NodeJS.Timeout | undefined;
	private firstRetryAt: number | undefined;
	private attempts = 0;
	private lastDetail = "";
	private lastErrorReport: string | undefined;
	private fired = false;

	constructor(options: AgyLogMonitorOptions) {
		this.logFile = options.logFile;
		this.retryStormLimitMs = options.retryStormLimitMs;
		this.pollIntervalMs = options.pollIntervalMs ?? 2_000;
		this.onStorm = options.onStorm;
		this.onRetry = options.onRetry;
	}

	private discoverLogFiles(): string[] {
		const files = new Set<string>([this.logFile]);
		const dir = dirname(this.logFile);
		const base = basename(this.logFile);
		try {
			for (const name of readdirSync(dir)) {
				if (name.startsWith(`${base}.`) && /^\d+$/.test(name.slice(base.length + 1))) {
					files.add(join(dir, name));
				}
			}
		} catch {
			// Directory may not exist yet.
		}
		return [...files];
	}

	/** Starts tailing from the current end of the log file (and any existing worker logs) for one in-flight turn. */
	start(): void {
		this.stop();
		if (this.retryStormLimitMs <= 0) return;
		this.firstRetryAt = undefined;
		this.attempts = 0;
		this.lastDetail = "";
		this.lastErrorReport = undefined;
		this.fired = false;
		this.tails.clear();
		for (const filePath of this.discoverLogFiles()) {
			let offset = 0;
			try {
				offset = statSync(filePath).size;
			} catch {
				offset = 0;
			}
			this.tails.set(filePath, { offset, rest: "", decoder: new StringDecoder("utf8") });
		}
		this.timer = setInterval(() => this.poll(), this.pollIntervalMs);
		this.timer.unref();
	}

	/** Resets retry-storm tracking when genuine model output arrives. */
	noteProgress(): void {
		this.firstRetryAt = undefined;
		this.attempts = 0;
		this.lastDetail = "";
	}

	/** Last `errorreport.go` message observed during this turn (polls files without triggering `onStorm`). */
	latestErrorReport(): string | undefined {
		this.pollFiles();
		return this.lastErrorReport;
	}

	stop(): void {
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = undefined;
		}
	}

	private pollFile(filePath: string): void {
		let state = this.tails.get(filePath);
		if (!state) {
			state = { offset: 0, rest: "", decoder: new StringDecoder("utf8") };
			this.tails.set(filePath, state);
		}
		let size: number;
		try {
			size = statSync(filePath).size;
		} catch {
			return;
		}
		if (size < state.offset) {
			state.offset = 0;
			state.rest = "";
		}
		if (size === state.offset) return;
		const toRead = Math.min(size - state.offset, 256 * 1024);
		let fd: number | undefined;
		try {
			fd = openSync(filePath, "r");
			const buf = Buffer.allocUnsafe(toRead);
			const bytesRead = readSync(fd, buf, 0, toRead, state.offset);
			state.offset += bytesRead;
			const text = state.rest + state.decoder.write(buf.subarray(0, bytesRead));
			const lines = text.split(/\r?\n/);
			state.rest = lines.pop() ?? "";
			for (const line of lines) this.consumeLine(line);
		} catch {
			// Best effort; file may be rotating or removed.
		} finally {
			if (fd !== undefined) {
				try {
					closeSync(fd);
				} catch {
					// Ignore close error.
				}
			}
		}
	}

	private pollFiles(): void {
		for (const filePath of this.discoverLogFiles()) {
			this.pollFile(filePath);
		}
	}

	poll(): void {
		if (this.fired) return;
		this.pollFiles();
		this.checkElapsed();
	}

	private consumeLine(line: string): void {
		const attemptMatch = FAILED_ATTEMPT_LINE.exec(line);
		if (attemptMatch) {
			const attemptNum = Number(attemptMatch[1]);
			const detail = (attemptMatch[2] ?? "").trim();
			if (detail && RETRYABLE_HTTP_OR_GRPC.test(detail)) {
				this.firstRetryAt ??= Date.now();
				this.attempts = Math.max(this.attempts + 1, Number.isFinite(attemptNum) ? attemptNum : 1);
				this.lastDetail = detail;
				this.onRetry?.({ attempts: this.attempts, detail });
			}
			return;
		}
		const reportMatch = ERROR_REPORT_LINE.exec(line);
		if (reportMatch) {
			const detail = (reportMatch[1] ?? "").trim();
			if (detail && !IGNORED_BOOT_ERROR_REPORT.test(detail)) this.lastErrorReport = detail;
		}
	}

	private checkElapsed(): void {
		if (this.fired || this.firstRetryAt === undefined) return;
		const elapsedMs = Date.now() - this.firstRetryAt;
		if (elapsedMs >= this.retryStormLimitMs) {
			this.fired = true;
			this.stop();
			this.onStorm({
				kind: "retry_storm",
				detail: this.lastDetail || "repeated upstream retries",
				attempts: this.attempts,
				elapsedMs,
			});
		}
	}
}
