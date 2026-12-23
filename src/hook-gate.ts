/**
 * The Agy `PreToolUse` hook that routes every Agy tool call through Pi.
 *
 * Agy runs hooks from `<gemini dir>/config/hooks.json` under `agy acp`
 * (https://antigravity.google/docs/hooks.md). The `pi-gate` entry runs a small
 * script that posts the hook input to the address in `PI_AGY_GATE_URL`, which
 * the provider sets only for the `agy acp` it starts. Agy started outside Pi
 * gets `allow` and keeps its own permission flow.
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import { accessSync, constants as fsConstants, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { isRecord } from "./acp-wire.ts";

export const GATE_URL_ENV = "PI_AGY_GATE_URL";
export const HOOK_ENTRY_NAME = "pi-gate";
/** Agy waits this many seconds for the hook; the provider answers well before. */
export const HOOK_TIMEOUT_SECONDS = 3600;
/** Exit 0 with explicit deny slightly before `agy >= 1.5.25` times out and fails open. */
const HOOK_HTTP_TIMEOUT_MS = Math.max(30_000, (HOOK_TIMEOUT_SECONDS - 15) * 1000);
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const LOOPBACK_HOST = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i;

function hookScript(strict: boolean): string {
	return `// Installed by pi-agy-acp. Posts Agy's PreToolUse/PostToolUse input to the Pi session
// that started this agy acp process, and prints Pi's decision.
import { request } from "node:http";

const url = process.env.${GATE_URL_ENV};
const HTTP_TIMEOUT_MS = ${HOOK_HTTP_TIMEOUT_MS};
process.stdin.setEncoding("utf8");
let input = "";
for await (const chunk of process.stdin) input += chunk;
const print = (answer) => process.stdout.write(JSON.stringify(answer));

let isPostToolUse = false;
try {
	const parsed = JSON.parse(input);
	isPostToolUse = parsed?.hookEventName === "PostToolUse";
	if (isPostToolUse && parsed?.conversationId && parsed?.rootConversationId && parsed.conversationId === parsed.rootConversationId) {
		print({});
		process.exit(0);
	}
} catch {}

if (!url) {
	print(isPostToolUse ? {} : ${strict ? '{ decision: "deny", reason: "Missing permission gate." }' : '{ decision: "allow" }'});
} else {
	try {
		const body = await new Promise((resolve, reject) => {
			const req = request(url, { method: "POST", headers: { "content-type": "application/json" } }, (res) => {
				let out = "";
				res.setEncoding("utf8");
				res.on("data", (chunk) => (out += chunk));
				res.on("end", () => (res.statusCode === 200 ? resolve(out) : reject(new Error("gate answered " + res.statusCode))));
				res.on("error", reject);
			});
			req.setTimeout(HTTP_TIMEOUT_MS, () => {
				req.destroy(new Error("gate timed out after " + HTTP_TIMEOUT_MS + "ms"));
			});
			req.on("error", reject);
			req.end(input);
		});
		if (isPostToolUse) {
			print({});
		} else {
			const answer = JSON.parse(body);
			if (${strict ? 'answer?.decision !== "deny" && answer?.decision !== "auto_approve"' : 'typeof answer?.decision !== "string"'}) throw new Error("gate answer has no decision");
			print(answer);
		}
	} catch (error) {
		print(isPostToolUse ? {} : { decision: "deny", reason: "Pi permission gate failed: " + (error instanceof Error ? error.message : String(error)) });
	}
}
`;
}

export const HOOK_SCRIPT = hookScript(false);

export interface HookToolCall {
	toolName: string;
	args: Record<string, unknown>;
	toolCallId: string | undefined;
	conversationId: string | undefined;
	/** Root conversation ID passed by `agy >= 1.5.22`, even inside subagents. */
	rootConversationId?: string;
}

export interface PostToolUseEvent {
	toolName: string;
	args: Record<string, unknown>;
	toolCallId: string | undefined;
	conversationId: string | undefined;
	rootConversationId?: string;
	result?: unknown;
	error?: string;
}

export type HookDecision = { decision: "auto_approve" } | { decision: "deny"; reason: string };

export function parseHookInput(value: unknown): HookToolCall | null {
	if (!isRecord(value) || !isRecord(value.toolCall) || typeof value.toolCall.name !== "string") return null;
	const { toolCall } = value;
	const rootConversationId = typeof value.rootConversationId === "string" ? value.rootConversationId : undefined;
	return {
		toolName: toolCall.name as string,
		args: isRecord(toolCall.args) ? toolCall.args : {},
		toolCallId: typeof toolCall.id === "string" ? toolCall.id : undefined,
		conversationId: typeof value.conversationId === "string" ? value.conversationId : undefined,
		...(rootConversationId ? { rootConversationId } : {}),
	};
}

export function parsePostToolUseInput(value: unknown): PostToolUseEvent | null {
	if (!isRecord(value) || value.hookEventName !== "PostToolUse") return null;
	const call = parseHookInput(value);
	if (!call) return null;
	const error = typeof value.error === "string" ? value.error : undefined;
	return {
		...call,
		...("result" in value ? { result: value.result } : {}),
		...(error ? { error } : {}),
	};
}

function expandHomePrefix(value: string): string {
	const home = homedir();
	if (value === "~") return home;
	if (value.startsWith("~/")) return resolve(home, value.slice(2));
	if (value === "$HOME" || value === "${HOME}") return home;
	if (value.startsWith("$HOME/")) return resolve(home, value.slice(6));
	if (value.startsWith("${HOME}/")) return resolve(home, value.slice(8));
	return value;
}

function canonicalizePath(targetPath: string, baseDir?: string): string {
	const expanded = expandHomePrefix(targetPath);
	const resolved = baseDir ? resolve(expandHomePrefix(baseDir), expanded) : resolve(expanded);
	try {
		return realpathSync(resolved);
	} catch {
		try {
			return resolve(realpathSync(dirname(resolved)), basename(resolved));
		} catch {
			return resolved;
		}
	}
}

const PATH_ARG_KEYS = [
	"Path",
	"AbsolutePath",
	"TargetFile",
	"SearchPath",
	"DirectoryPath",
	"SearchDirectory",
	"TargetPath",
	"File",
	"path",
	"file_path",
	"directory",
	"search_path",
] as const;

/**
 * Self-protection check: returns the matched protected path if an Agy tool call
 * attempts to inspect or modify Pi's `pi-gate` hook script or `hooks.json`.
 */
export function touchesProtectedGatePath(
	call: HookToolCall,
	protectedPaths: readonly string[],
	cwd?: string,
): string | undefined {
	if (protectedPaths.length === 0) return undefined;
	const canonicalTargets = protectedPaths.map((entry) => canonicalizePath(entry));
	const matchesPath = (candidate: string): string | undefined => {
		const canonical = canonicalizePath(candidate, cwd);
		for (const protectedPath of canonicalTargets) {
			if (canonical === protectedPath || canonical.startsWith(`${protectedPath}/`)) {
				return protectedPath;
			}
		}
		return undefined;
	};
	for (const key of PATH_ARG_KEYS) {
		const value = call.args[key];
		if (typeof value === "string" && value.trim()) {
			const hit = matchesPath(value.trim());
			if (hit) return hit;
		}
	}
	if (call.toolName === "run_command") {
		const command = typeof call.args.CommandLine === "string"
			? call.args.CommandLine
			: typeof call.args.command === "string"
				? call.args.command
				: "";
		const cmdCwd = typeof call.args.Cwd === "string"
			? call.args.Cwd
			: typeof call.args.cwd === "string"
				? call.args.cwd
				: cwd;
		if (command) {
			const home = homedir();
			const expandedCommand = command
				.replaceAll("$HOME/", `${home}/`)
				.replaceAll("${HOME}/", `${home}/`)
				.replace(/(^|[\s"'=:(])~\//g, `$1${home}/`);
			for (let i = 0; i < protectedPaths.length; i++) {
				const protectedPath = protectedPaths[i]!;
				const canonical = canonicalTargets[i]!;
				const base = basename(canonical);
				const protectedDir = dirname(protectedPath);
				const canonicalDir = dirname(canonical);
				if (
					expandedCommand.includes(protectedPath) ||
					expandedCommand.includes(canonical) ||
					expandedCommand.includes("pi-gate-hook.mjs") ||
					expandedCommand.includes(protectedDir) ||
					expandedCommand.includes(canonicalDir)
				) {
					return canonical;
				}
				// Catch relative command references (e.g. `cat hooks.json` or `rm config/hooks.json`) against cmdCwd.
				if (cmdCwd && expandedCommand.includes(base)) {
					const canonicalCmdCwd = canonicalizePath(cmdCwd);
					if (canonicalCmdCwd === canonicalDir) return canonical;
					for (const token of expandedCommand.split(/[\s"'`|&;<>()]+/)) {
						if (!token || !token.includes(base)) continue;
						if (canonicalizePath(token, cmdCwd) === canonical) return canonical;
					}
				}
			}
		}
	}
	return undefined;
}

function writeFileAtomic(filePath: string, content: string, mode?: number): void {
	const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
	try {
		writeFileSync(tmpPath, content, mode !== undefined ? { mode } : undefined);
		renameSync(tmpPath, filePath);
	} catch (error) {
		try {
			unlinkSync(tmpPath);
		} catch {
			// Best effort cleanup.
		}
		throw error;
	}
}

function constantTimeEquals(a: string, b: string): boolean {
	const bufA = Buffer.from(a);
	const bufB = Buffer.from(b);
	if (bufA.length !== bufB.length) return false;
	return timingSafeEqual(bufA, bufB);
}

function isLoopbackHost(host: string | undefined): boolean {
	return typeof host === "string" && LOOPBACK_HOST.test(host);
}

function isAllowedOrigin(origin: string | undefined): boolean {
	if (origin === undefined) return true;
	try {
		const url = new URL(origin);
		if (url.protocol !== "http:" && url.protocol !== "https:") return false;
		return isLoopbackHost(url.host);
	} catch {
		return false;
	}
}

function hookCommand(nodePath: string, scriptPath: string): string {
	const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;
	return `${quote(nodePath)} ${quote(scriptPath)}`;
}

export interface HookInstallOptions {
	hooksPath: string;
	scriptPath: string;
	nodePath?: string;
	/** An isolated host profile: no other hooks or fallback to native permissions. */
	managed?: boolean;
	/** Register `PostToolUse` to capture native subagent tool outputs (default false to avoid per-tool spawns). */
	installPostToolUse?: boolean;
}

/**
 * Resolves a stable `node` launcher path so Homebrew Cellar upgrades do not break
 * `hooks.json` (which would cause `agy >= 1.5.25` PreToolUse hooks to fail open).
 */
export function resolveStableNodePath(execPath = process.execPath): string {
	if (process.platform === "win32") return execPath;
	let realExec: string;
	try {
		realExec = realpathSync(execPath);
	} catch {
		return execPath;
	}
	const candidates = [
		...(process.env.PATH ?? "")
			.split(delimiter)
			.filter(Boolean)
			.map((dir) => join(dir, "node")),
		"/opt/homebrew/bin/node",
		"/usr/local/bin/node",
	];
	const seen = new Set<string>();
	for (const candidate of candidates) {
		if (seen.has(candidate)) continue;
		seen.add(candidate);
		try {
			accessSync(candidate, fsConstants.X_OK);
			if (realpathSync(candidate) === realExec) return candidate;
		} catch {
			// Skip missing or non-matching candidates.
		}
	}
	return execPath;
}

/** Writes the hook script and the `pi-gate` entry, keeping every other entry in hooks.json. */
export function installHook(options: HookInstallOptions): void {
	const { hooksPath } = options;
	mkdirSync(dirname(options.scriptPath), { recursive: true, mode: 0o700 });
	let currentScript: string | undefined;
	try {
		currentScript = readFileSync(options.scriptPath, "utf8");
	} catch {
		currentScript = undefined;
	}
	const script = options.managed ? hookScript(true) : HOOK_SCRIPT;
	if (currentScript !== script) writeFileAtomic(options.scriptPath, script, 0o600);

	let raw: string | undefined;
	try {
		raw = readFileSync(hooksPath, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	const config: unknown = raw === undefined || raw.trim() === "" ? {} : JSON.parse(raw);
	if (!isRecord(config)) throw new Error(`${hooksPath} does not hold a JSON object`);
	if (options.managed && Object.keys(config).some((key) => key !== HOOK_ENTRY_NAME)) {
		throw new Error("The managed Antigravity profile cannot contain additional hooks.");
	}
	const run = hookCommand(options.nodePath ?? resolveStableNodePath(), options.scriptPath);
	// Agy can fail open on command errors. Return an explicit denial even if Node won't start.
	const command = options.managed ? `${run} || printf '%s' '{"decision":"deny","reason":"Permission gate failed."}'` : run;
	const entry: Record<string, unknown> = {
		PreToolUse: [{
			matcher: "*",
			hooks: [{
				type: "command",
				command,
				timeout: HOOK_TIMEOUT_SECONDS,
			}],
		}],
		...(options.installPostToolUse
			? {
					PostToolUse: [{
						matcher: "*",
						hooks: [{
							type: "command",
							command,
							timeout: 10,
						}],
					}],
				}
			: {}),
	};
	if (JSON.stringify(config[HOOK_ENTRY_NAME]) === JSON.stringify(entry)) return;
	mkdirSync(dirname(hooksPath), { recursive: true });
	writeFileAtomic(hooksPath, `${JSON.stringify({ ...config, [HOOK_ENTRY_NAME]: entry }, null, 2)}\n`);
}

/** Removes the `pi-gate` entry from hooks.json while preserving every other entry. */
export function uninstallHook(hooksPath: string): void {
	let raw: string;
	try {
		raw = readFileSync(hooksPath, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	if (raw.trim() === "") return;
	const config: unknown = JSON.parse(raw);
	if (!isRecord(config) || !(HOOK_ENTRY_NAME in config)) return;
	const { [HOOK_ENTRY_NAME]: _removed, ...rest } = config;
	writeFileAtomic(hooksPath, `${JSON.stringify(rest, null, 2)}\n`);
}

export interface GateRequest {
	call: HookToolCall;
	/** Settles when Agy stops waiting (hook killed or connection closed) before an answer. */
	closed: Promise<void>;
}

export type GateHandler = (request: GateRequest) => Promise<HookDecision>;
export type PostToolUseHandler = (event: PostToolUseEvent) => void;

/** Local HTTP endpoint the hook script posts to. */
export class GateServer {
	private server: Server | null = null;
	private readonly token = randomBytes(18).toString("base64url");
	private handler: GateHandler;
	private postHandler: PostToolUseHandler | undefined;
	url = "";

	constructor(handler: GateHandler, onPostToolUse?: PostToolUseHandler) {
		this.handler = handler;
		this.postHandler = onPostToolUse;
	}

	async start(): Promise<string> {
		if (this.server) return this.url;
		const server = createServer((req, res) => this.handle(req, res));
		await new Promise<void>((resolvePromise, rejectPromise) => {
			server.once("error", rejectPromise);
			server.listen(0, "127.0.0.1", () => resolvePromise());
		});
		server.unref();
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("gate server has no port");
		this.server = server;
		this.url = `http://127.0.0.1:${address.port}/${this.token}`;
		return this.url;
	}

	async stop(): Promise<void> {
		const server = this.server;
		this.server = null;
		if (!server) return;
		server.closeAllConnections();
		await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
	}

	private handle(req: IncomingMessage, res: ServerResponse): void {
		if (
			req.method !== "POST" ||
			!isLoopbackHost(req.headers.host) ||
			!isAllowedOrigin(req.headers.origin) ||
			!this.hasValidToken(req.url)
		) {
			res.writeHead(403).end();
			return;
		}
		const chunks: Buffer[] = [];
		let total = 0;
		let exceeded = false;
		req.on("data", (chunk: Buffer) => {
			if (exceeded) return;
			total += chunk.length;
			if (total > MAX_BODY_BYTES) {
				exceeded = true;
				res.writeHead(413, { "content-type": "application/json", connection: "close" });
				res.end(JSON.stringify({ error: "Request body exceeded limit" }), () => req.destroy());
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => {
			if (exceeded) return;
			const body = Buffer.concat(chunks).toString("utf8");
			let input: unknown;
			try {
				input = JSON.parse(body);
			} catch {
				input = undefined;
			}
			const postEvent = parsePostToolUseInput(input);
			if (postEvent) {
				try {
					this.postHandler?.(postEvent);
				} catch {
					// PostToolUse observers are best-effort and never block Agy.
				}
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({}));
				return;
			}
			const call = parseHookInput(input);
			if (!call) {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ decision: "deny", reason: "Pi could not read this hook input." }));
				return;
			}
			const closed = new Promise<void>((resolvePromise) => res.once("close", () => resolvePromise()));
			this.handler({ call, closed }).then(
				(decision) => {
					if (res.writableEnded || res.destroyed) return;
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify(decision));
				},
				(error: unknown) => {
					if (res.writableEnded || res.destroyed) return;
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify({ decision: "deny", reason: `Pi permission gate failed: ${String(error)}` }));
				},
			);
		});
	}

	private hasValidToken(rawUrl: string | undefined): boolean {
		let pathname: string;
		try {
			pathname = new URL(rawUrl ?? "/", "http://127.0.0.1").pathname;
		} catch {
			return false;
		}
		if (!pathname.startsWith("/")) return false;
		return constantTimeEquals(pathname.slice(1), this.token);
	}
}
