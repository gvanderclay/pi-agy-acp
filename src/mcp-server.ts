/**
 * Ephemeral in-memory Streamable HTTP MCP server (`node:http`) that projects
 * configured Pi tools into `agy acp` with `antigravity/alwaysLoad: true`,
 * pushes live `notifications/tools/list_changed` updates over `GET /mcp` SSE,
 * and parks `tools/call` HTTP requests while Pi executes the real Pi tool.
 */

import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { isRecord } from "./acp-wire.ts";
import { fingerprintProjectedTools, type ProjectedTool } from "./tools.ts";

export const MCP_SERVER_NAME = "host";
export const MCP_TOKEN_HEADER = "x-pi-agy-token";
export const DEFAULT_PRE_DETACH_MS = 0;
export const DEFAULT_PROGRESS_INTERVAL_MS = 15_000;
const MCP_PATH = "/mcp";
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_JSON_DEPTH = 64;
const MAX_JSON_ELEMENTS = 10_000;
/** Empirically measured `agy 1.6.1` `McpToolConfig.MaxOutputBytes` hard ceiling is 10,240 bytes. */
export const MAX_MCP_TEXT_RESULT_BYTES = 10_162;
export const MAX_MCP_IMAGE_DECODED_BYTES = 10_240;
/** Keys injected by `agy` into MCP tool calls that break Pi tools with `additionalProperties: false`. */
const AGY_MCP_META_KEYS = ["toolSummary", "toolAction", "explanation", "waitForPreviousTools"] as const;
const MCP_PROTOCOL_VERSION = "2025-11-25";
const MAX_PRE_DETACH_MS = 175_000;
const MAX_PROGRESS_INTERVAL_MS = 60_000;
const LOOPBACK_HOST_PATTERN = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?$/i;

export interface McpBridgeServerOptions {
	/** Optional pre-detach window ahead of Agy's 180s MCP hard timeout (default 0 / disabled so synchronous tools like pi-session-mail never drop late replies; max 175_000). */
	preDetachMs?: number;
	/** SSE keepalive / progress notification interval while parks are open (default 15_000, max 60_000, or 0 to disable). */
	progressIntervalMs?: number;
	/** Directory for spilling MCP text results >10,162 bytes to `0o600` temp files (defaults to `os.tmpdir()/pi-agy-mcp-spill`). */
	spillDir?: string;
}

export interface McpToolResultPayload {
	content: (TextContent | ImageContent)[];
	isError: boolean;
}

export interface ParkedMcpCall {
	callId: string;
	mcpName: string;
	piName: string;
	args: Record<string, unknown>;
	resolve: (result: McpToolResultPayload) => void;
	reject: (message: string) => void;
}

export type ParkMcpCallHandler = (call: ParkedMcpCall) => boolean;
export type ParkMcpCancelReason = "pre-detach" | "disconnect";
export type ParkMcpCancelHandler = (callId: string, reason: ParkMcpCancelReason) => void;

interface OpenPark {
	callId: string;
	res: ServerResponse;
	rpcId: number | string;
	settled: boolean;
	progressTimer: ReturnType<typeof setInterval> | undefined;
	preDetachTimer: ReturnType<typeof setTimeout> | undefined;
}

/** True when a `PreToolUse` hook tool name targets our own projected MCP server. */
export function isOwnMcpToolName(toolName: string): boolean {
	return toolName.startsWith(`mcp_${MCP_SERVER_NAME}_`);
}

function constantTimeEquals(a: string, b: string): boolean {
	const bufA = Buffer.from(a);
	const bufB = Buffer.from(b);
	if (bufA.length !== bufB.length) return false;
	return timingSafeEqual(bufA, bufB);
}

function isLoopbackHost(host: string | undefined): boolean {
	if (typeof host !== "string") return false;
	const match = LOOPBACK_HOST_PATTERN.exec(host.trim());
	if (!match) return false;
	const port = match[1];
	return port === undefined || Number(port) <= 65_535;
}

/** MCP 2025-11-25 transport security: absent Origin is allowed (CLI clients); any present Origin must be loopback. */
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

function resolveTimerMs(value: number | undefined, defaultMs: number, maxMs: number): number {
	if (value === undefined || Number.isNaN(value)) return defaultMs;
	if (value <= 0) return 0;
	return Math.min(Math.max(Math.round(value), 1), maxMs);
}

function normalizeArgs(value: unknown, inputSchema: Record<string, unknown>): Record<string, unknown> {
	if (!isRecord(value)) return {};
	const declaredProps = isRecord(inputSchema.properties) ? inputSchema.properties : undefined;
	const cleaned: Record<string, unknown> = {};
	for (const [key, entry] of Object.entries(value)) {
		if ((AGY_MCP_META_KEYS as readonly string[]).includes(key) && !(declaredProps && Object.hasOwn(declaredProps, key))) {
			continue;
		}
		cleaned[key] = entry;
	}
	return cleaned;
}

function validateJsonComplexity(value: unknown): boolean {
	let count = 0;
	const stack: Array<{ node: unknown; depth: number }> = [{ node: value, depth: 0 }];
	while (stack.length > 0) {
		const current = stack.pop()!;
		if (current.depth > MAX_JSON_DEPTH) return false;
		count += 1;
		if (count > MAX_JSON_ELEMENTS) return false;
		const { node, depth } = current;
		if (Array.isArray(node)) {
			for (let i = 0; i < node.length; i++) stack.push({ node: node[i], depth: depth + 1 });
		} else if (isRecord(node)) {
			for (const child of Object.values(node)) stack.push({ node: child, depth: depth + 1 });
		}
	}
	return true;
}

function sliceUtf8Head(text: string, maxBytes: number): string {
	let bytes = 0;
	let end = 0;
	for (const ch of text) {
		const len = Buffer.byteLength(ch, "utf8");
		if (bytes + len > maxBytes) break;
		bytes += len;
		end += ch.length;
	}
	return text.slice(0, end);
}

function sliceUtf8Tail(text: string, maxBytes: number): string {
	const chars = [...text];
	let bytes = 0;
	let startIndex = chars.length;
	for (let i = chars.length - 1; i >= 0; i--) {
		const len = Buffer.byteLength(chars[i]!, "utf8");
		if (bytes + len > maxBytes) break;
		bytes += len;
		startIndex = i;
	}
	return chars.slice(startIndex).join("");
}

function decodedBase64Bytes(data: string): number {
	const cleaned = data.replace(/\s+/g, "");
	const padding = cleaned.endsWith("==") ? 2 : cleaned.endsWith("=") ? 1 : 0;
	return Math.max(0, Math.floor((cleaned.length * 3) / 4) - padding);
}

function guardMcpText(text: string, spillDir: string, maxBytes = MAX_MCP_TEXT_RESULT_BYTES): string {
	const cap = Math.max(0, maxBytes);
	if (cap === 0) return "";
	const totalBytes = Buffer.byteLength(text, "utf8");
	if (totalBytes <= cap) return text;
	let spillNote = "";
	try {
		mkdirSync(spillDir, { recursive: true, mode: 0o700 });
		const spillPath = join(spillDir, `mcp-result-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}.txt`);
		writeFileSync(spillPath, text, { mode: 0o600 });
		spillNote = `\n[... truncated for Antigravity's 10,240-byte MCP output limit; full output (${totalBytes} bytes) saved to ${spillPath} — use read_file to inspect ...]\n`;
	} catch {
		spillNote = `\n[... truncated (${totalBytes} bytes exceeded Antigravity's 10,240-byte MCP output limit) ...]\n`;
	}
	const noteBytes = Buffer.byteLength(spillNote, "utf8");
	if (noteBytes >= cap) return sliceUtf8Head(spillNote.trim(), cap);
	const budget = cap - noteBytes;
	const headBudget = Math.floor(budget * 0.6);
	const tailBudget = Math.max(0, budget - headBudget);
	return `${sliceUtf8Head(text, headBudget)}${spillNote}${sliceUtf8Tail(text, tailBudget)}`;
}

function toMcpContent(parts: readonly (TextContent | ImageContent)[], spillDir: string): Array<Record<string, unknown>> {
	const out: Array<Record<string, unknown>> = [];
	const textParts = parts.filter((part): part is TextContent => part.type === "text");
	const totalTextBytes = textParts.reduce((sum, part) => sum + Buffer.byteLength(part.text, "utf8"), 0);
	const hasText = totalTextBytes > 0;
	// Reserve enough room for text (or a spill note) so keeping an image never pushes total output > MAX_MCP_TEXT_RESULT_BYTES.
	const reservedForText = hasText ? Math.min(totalTextBytes, 512) : 0;
	const imageBudget = Math.max(0, MAX_MCP_TEXT_RESULT_BYTES - reservedForText);

	const normalized: Array<{ kind: "text"; text: string } | { kind: "image"; item: Record<string, unknown> } | { kind: "omittedImage"; mimeType: string; bytes: number }> = [];
	let imageBytesUsed = 0;

	for (const part of parts) {
		if (part.type === "text") {
			normalized.push({ kind: "text", text: part.text });
		} else if (part.type === "image") {
			const decoded = decodedBase64Bytes(part.data);
			if (decoded > MAX_MCP_IMAGE_DECODED_BYTES || imageBytesUsed + decoded > imageBudget) {
				normalized.push({ kind: "omittedImage", mimeType: part.mimeType, bytes: decoded });
			} else {
				imageBytesUsed += decoded;
				normalized.push({ kind: "image", item: { type: "image", data: part.data, mimeType: part.mimeType } });
			}
		}
	}

	const omittedImages = normalized.filter(
		(entry): entry is { kind: "omittedImage"; mimeType: string; bytes: number } => entry.kind === "omittedImage",
	);
	let omittedNote = "";
	if (omittedImages.length === 1) {
		const only = omittedImages[0]!;
		omittedNote = `[Image (${only.mimeType}, ${only.bytes} bytes) omitted: exceeds Antigravity's ${MAX_MCP_IMAGE_DECODED_BYTES}-byte MCP tool result limit and would be silently dropped.]`;
	} else if (omittedImages.length > 1) {
		const totalOmitted = omittedImages.reduce((sum, item) => sum + item.bytes, 0);
		omittedNote = `[${omittedImages.length} images (${totalOmitted} bytes total) omitted: exceed Antigravity's ${MAX_MCP_IMAGE_DECODED_BYTES}-byte MCP tool result limit.]`;
	}
	const omittedBytes = omittedNote ? Buffer.byteLength(omittedNote, "utf8") : 0;
	const textBudget = Math.max(0, MAX_MCP_TEXT_RESULT_BYTES - imageBytesUsed - omittedBytes);

	if (totalTextBytes > textBudget) {
		const combinedText = textParts.map((part) => part.text).join("\n");
		const guarded = guardMcpText(combinedText, spillDir, textBudget);
		let emittedText = false;
		let emittedOmitted = false;
		for (const entry of normalized) {
			if (entry.kind === "text") {
				if (!emittedText && guarded) {
					out.push({ type: "text", text: guarded });
					emittedText = true;
				}
			} else if (entry.kind === "image") {
				out.push(entry.item);
			} else if (!emittedOmitted && omittedNote) {
				out.push({ type: "text", text: omittedNote });
				emittedOmitted = true;
			}
		}
	} else {
		let emittedOmitted = false;
		for (const entry of normalized) {
			if (entry.kind === "text") {
				out.push({ type: "text", text: entry.text });
			} else if (entry.kind === "image") {
				out.push(entry.item);
			} else if (!emittedOmitted && omittedNote) {
				out.push({ type: "text", text: omittedNote });
				emittedOmitted = true;
			}
		}
	}
	if (out.length === 0) out.push({ type: "text", text: "" });
	return out;
}

export class McpBridgeServer {
	private readonly token = randomBytes(32).toString("hex");
	private readonly sessionId = randomUUID();
	private readonly server: Server;
	private port: number | null = null;
	private tools: ProjectedTool[] = [];
	private byMcpName = new Map<string, ProjectedTool>();
	private toolsFingerprint = fingerprintProjectedTools([]);
	private readonly sseStreams = new Set<ServerResponse>();
	private readonly toolsListWaiters = new Set<() => void>();
	private readonly openParks = new Map<string, OpenPark>();
	private parkHandler: ParkMcpCallHandler | undefined;
	private parkCancelHandler: ParkMcpCancelHandler | undefined;
	private callSeq = 0;
	private readonly preDetachMs: number;
	private readonly progressIntervalMs: number;
	private readonly spillDir: string;

	constructor(options: McpBridgeServerOptions = {}) {
		this.preDetachMs = resolveTimerMs(options.preDetachMs, DEFAULT_PRE_DETACH_MS, MAX_PRE_DETACH_MS);
		this.progressIntervalMs = resolveTimerMs(options.progressIntervalMs, DEFAULT_PROGRESS_INTERVAL_MS, MAX_PROGRESS_INTERVAL_MS);
		this.spillDir = options.spillDir ?? join(tmpdir(), "pi-agy-mcp-spill");
		this.server = createServer((req, res) => {
			void this.handleRequest(req, res);
		});
		this.server.keepAliveTimeout = 0;
		this.server.headersTimeout = 0;
		this.server.requestTimeout = 0;
	}

	get url(): string {
		if (this.port === null) throw new Error("McpBridgeServer is not listening");
		return `http://127.0.0.1:${this.port}${MCP_PATH}`;
	}

	get authToken(): string {
		return this.token;
	}

	get openParkCount(): number {
		return this.openParks.size;
	}

	/** True only when `toolName` matches a tool currently projected by this MCP server. */
	hasProjectedTool(toolName: string): boolean {
		const prefix = `mcp_${MCP_SERVER_NAME}_`;
		if (!toolName.startsWith(prefix)) return false;
		return this.byMcpName.has(toolName.slice(prefix.length));
	}

	async start(): Promise<string> {
		if (this.port !== null) return this.url;
		await new Promise<void>((resolve, reject) => {
			const onError = (error: Error) => {
				this.server.off("listening", onListening);
				reject(error);
			};
			const onListening = () => {
				this.server.off("error", onError);
				const addr = this.server.address();
				if (!addr || typeof addr === "string") {
					reject(new Error("McpBridgeServer bound to unexpected address"));
					return;
				}
				this.port = addr.port;
				this.server.unref();
				resolve();
			};
			this.server.once("error", onError);
			this.server.once("listening", onListening);
			this.server.listen(0, "127.0.0.1");
		});
		this.pruneStaleSpillFiles();
		return this.url;
	}

	setParkHandler(handler: ParkMcpCallHandler | undefined, onCancelled?: ParkMcpCancelHandler): void {
		this.parkHandler = handler;
		this.parkCancelHandler = onCancelled;
	}

	async updateTools(nextTools: ProjectedTool[], waitTimeoutMs = 1_500): Promise<boolean> {
		const nextFingerprint = fingerprintProjectedTools(nextTools);
		if (nextFingerprint === this.toolsFingerprint) return false;

		this.tools = [...nextTools];
		this.byMcpName = new Map(this.tools.map((tool) => [tool.mcpName, tool]));
		this.toolsFingerprint = nextFingerprint;

		if (this.sseStreams.size === 0) return true;

		const waitPromise = new Promise<void>((resolve) => {
			let settled = false;
			const finish = () => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				this.toolsListWaiters.delete(finish);
				resolve();
			};
			const timer = setTimeout(finish, waitTimeoutMs);
			timer.unref();
			this.toolsListWaiters.add(finish);
		});

		this.sendSseNotification(
			`event: message\ndata: ${JSON.stringify({
				jsonrpc: "2.0",
				method: "notifications/tools/list_changed",
			})}\n\n`,
		);

		await waitPromise;
		return true;
	}

	failAllParks(message: string): void {
		for (const park of [...this.openParks.values()]) {
			this.finishPark(park, {
				content: [{ type: "text", text: message }],
				isError: true,
			});
		}
	}

	async stop(): Promise<void> {
		this.failAllParks("Pi ACP MCP bridge stopped.");
		for (const stream of [...this.sseStreams]) {
			try {
				stream.end();
			} catch {
				// Best effort.
			}
		}
		this.sseStreams.clear();
		for (const waiter of [...this.toolsListWaiters]) waiter();
		this.toolsListWaiters.clear();
		this.pruneStaleSpillFiles();
		if (this.port === null) return;
		this.port = null;
		this.server.closeAllConnections();
		await new Promise<void>((resolve) => this.server.close(() => resolve()));
	}

	private pruneStaleSpillFiles(): void {
		const cutoff = Date.now() - 24 * 60 * 60_000;
		try {
			for (const name of readdirSync(this.spillDir)) {
				if (!name.startsWith("mcp-result-")) continue;
				const fullPath = join(this.spillDir, name);
				try {
					if (statSync(fullPath).mtimeMs < cutoff) rmSync(fullPath, { force: true });
				} catch {
					// Ignore individual file errors.
				}
			}
		} catch {
			// Spill directory may not exist.
		}
	}

	private isAuthorized(req: IncomingMessage): boolean {
		const header = req.headers[MCP_TOKEN_HEADER];
		if (typeof header !== "string") return false;
		return constantTimeEquals(header, this.token);
	}

	private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
		let pathname: string;
		try {
			pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
		} catch {
			res.writeHead(400, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: "Invalid request URL" }));
			return;
		}

		// `agy` probes OAuth discovery paths without custom headers; 404 is expected.
		if (pathname.startsWith("/.well-known/")) {
			res.writeHead(404).end();
			return;
		}

		if (!isLoopbackHost(req.headers.host) || !isAllowedOrigin(req.headers.origin)) {
			res.writeHead(403, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: "Forbidden: Host and Origin headers must be loopback" }));
			return;
		}

		if (!this.isAuthorized(req)) {
			res.writeHead(401, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: "Unauthorized" }));
			return;
		}

		if (pathname !== MCP_PATH) {
			res.writeHead(404).end();
			return;
		}

		if (req.method === "GET") {
			req.setTimeout(0);
			res.setTimeout(0);
			res.writeHead(200, {
				"content-type": "text/event-stream",
				"cache-control": "no-cache",
				connection: "keep-alive",
				"mcp-session-id": this.sessionId,
			});
			res.flushHeaders();
			this.sseStreams.add(res);
			res.on("close", () => this.sseStreams.delete(res));
			return;
		}

		if (req.method === "DELETE") {
			res.writeHead(200, { "content-length": "0", "mcp-session-id": this.sessionId }).end();
			return;
		}

		if (req.method !== "POST") {
			res.writeHead(405).end();
			return;
		}

		let raw: string;
		try {
			raw = await this.readBody(req);
		} catch (error) {
			res.writeHead(413, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
			return;
		}

		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch {
			res.writeHead(400, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: "Invalid JSON" }));
			return;
		}

		if (!isRecord(parsed) || typeof parsed.method !== "string" || !validateJsonComplexity(parsed)) {
			res.writeHead(400, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: "Invalid JSON-RPC request" }));
			return;
		}

		const id = parsed.id;
		const isNotification = typeof id !== "number" && typeof id !== "string";
		if (isNotification) {
			res.writeHead(202, { "content-length": "0", "mcp-session-id": this.sessionId }).end();
			return;
		}

		const method = parsed.method;
		if (method === "initialize") {
			this.replyResult(res, id, {
				protocolVersion: MCP_PROTOCOL_VERSION,
				capabilities: { tools: { listChanged: true } },
				serverInfo: { name: MCP_SERVER_NAME, version: "0.2.0" },
			});
			return;
		}

		if (method === "tools/list") {
			this.replyResult(res, id, {
				tools: this.tools.map((tool) => ({
					name: tool.mcpName,
					description: tool.description,
					inputSchema: tool.inputSchema,
					_meta: { "antigravity/alwaysLoad": true },
				})),
			});
			for (const waiter of [...this.toolsListWaiters]) waiter();
			this.toolsListWaiters.clear();
			return;
		}

		if (method === "tools/call") {
			this.handleToolCall(req, res, id, parsed.params);
			return;
		}

		this.replyError(res, id, -32601, `Method not found: ${method}`);
	}

	private handleToolCall(req: IncomingMessage, res: ServerResponse, rpcId: number | string, params: unknown): void {
		const record = isRecord(params) ? params : {};
		const mcpName = typeof record.name === "string" ? record.name : "";
		const projected = this.byMcpName.get(mcpName);
		if (!projected) {
			this.replyResult(res, rpcId, {
				isError: true,
				content: [{ type: "text", text: `Unknown Pi tool: ${mcpName || "(empty)"}` }],
			});
			return;
		}

		const handler = this.parkHandler;
		if (!handler) {
			this.replyResult(res, rpcId, {
				isError: true,
				content: [{ type: "text", text: "No active Pi turn is accepting tool calls." }],
			});
			return;
		}

		req.setTimeout(0);
		res.setTimeout(0);

		const callId = `agy_mcp_${++this.callSeq}_${randomUUID().slice(0, 8)}`;
		const open: OpenPark = {
			callId,
			res,
			rpcId,
			settled: false,
			progressTimer: undefined,
			preDetachTimer: undefined,
		};
		this.openParks.set(callId, open);

		const rawMeta = isRecord(record._meta) ? record._meta : undefined;
		const rawToken = rawMeta?.progressToken;
		const progressToken =
			typeof rawToken === "string" || (typeof rawToken === "number" && Number.isFinite(rawToken))
				? rawToken
				: undefined;

		this.armParkTimers(open, projected.piName, progressToken);

		res.on("close", () => {
			if (open.settled) return;
			open.settled = true;
			this.clearParkTimers(open);
			this.openParks.delete(callId);
			this.parkCancelHandler?.(callId, "disconnect");
		});

		const parked: ParkedMcpCall = {
			callId,
			mcpName: projected.mcpName,
			piName: projected.piName,
			args: normalizeArgs(record.arguments, projected.inputSchema),
			resolve: (result) => this.finishPark(open, result),
			reject: (message) =>
				this.finishPark(open, {
					content: [{ type: "text", text: message }],
					isError: true,
				}),
		};

		let accepted = false;
		try {
			accepted = handler(parked);
		} catch (error) {
			this.finishPark(open, {
				content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
				isError: true,
			});
			return;
		}

		if (!accepted && !open.settled) {
			this.finishPark(open, {
				content: [{ type: "text", text: "Pi declined to execute this tool call." }],
				isError: true,
			});
		}
	}

	private armParkTimers(park: OpenPark, piName: string, progressToken: string | number | undefined): void {
		if (this.progressIntervalMs > 0) {
			let tickCount = 0;
			const timer = setInterval(() => {
				if (park.settled) {
					this.clearParkTimers(park);
					return;
				}
				tickCount += 1;
				if (progressToken !== undefined) {
					this.sendSseNotification(
						`event: message\ndata: ${JSON.stringify({
							jsonrpc: "2.0",
							method: "notifications/progress",
							params: {
								progressToken,
								progress: tickCount,
								message: "Pi tool still running...",
							},
						})}\n\n`,
					);
				} else {
					this.broadcastSseComment(": keepalive\n\n");
				}
			}, this.progressIntervalMs);
			timer.unref();
			park.progressTimer = timer;
		}

		if (this.preDetachMs > 0) {
			const timer = setTimeout(() => {
				if (park.settled) return;
				this.finishPark(park, {
					content: [
						{
							type: "text",
							text:
								`Pi tool ${piName} exceeded the synchronous MCP window (${this.preDetachMs}ms) and is still running. ` +
								"Detached before Antigravity's 180s MCP timeout; its final result will arrive in a follow-up message once it finishes — do not re-invoke it blindly.",
						},
					],
					isError: false,
				});
				this.parkCancelHandler?.(park.callId, "pre-detach");
			}, this.preDetachMs);
			timer.unref();
			park.preDetachTimer = timer;
		}
	}

	private clearParkTimers(park: OpenPark): void {
		if (park.progressTimer !== undefined) {
			clearInterval(park.progressTimer);
			park.progressTimer = undefined;
		}
		if (park.preDetachTimer !== undefined) {
			clearTimeout(park.preDetachTimer);
			park.preDetachTimer = undefined;
		}
	}

	/**
	 * MCP 2025-11-25 Streamable HTTP forbids broadcasting the same JSON-RPC
	 * message across multiple SSE streams; deliver to one live stream only.
	 */
	private sendSseNotification(frame: string): void {
		const live = [...this.sseStreams].reverse();
		for (const stream of live) {
			if (stream.writableEnded || stream.destroyed) {
				this.sseStreams.delete(stream);
				continue;
			}
			try {
				stream.write(frame);
				return;
			} catch {
				this.sseStreams.delete(stream);
			}
		}
	}

	private broadcastSseComment(comment: string): void {
		for (const stream of [...this.sseStreams]) {
			if (stream.writableEnded || stream.destroyed) {
				this.sseStreams.delete(stream);
				continue;
			}
			try {
				stream.write(comment);
			} catch {
				this.sseStreams.delete(stream);
			}
		}
	}

	private finishPark(park: OpenPark, result: McpToolResultPayload): void {
		if (park.settled) return;
		park.settled = true;
		this.clearParkTimers(park);
		this.openParks.delete(park.callId);
		if (park.res.writableEnded || park.res.destroyed) return;
		this.replyResult(park.res, park.rpcId, {
			content: toMcpContent(result.content, this.spillDir),
			...(result.isError ? { isError: true } : {}),
		});
	}

	private replyResult(res: ServerResponse, id: number | string, result: unknown): void {
		if (res.writableEnded || res.destroyed) return;
		res.writeHead(200, {
			"content-type": "application/json",
			"mcp-session-id": this.sessionId,
		});
		res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
	}

	private replyError(res: ServerResponse, id: number | string, code: number, message: string): void {
		if (res.writableEnded || res.destroyed) return;
		res.writeHead(200, {
			"content-type": "application/json",
			"mcp-session-id": this.sessionId,
		});
		res.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }));
	}

	private readBody(req: IncomingMessage): Promise<string> {
		return new Promise<string>((resolve, reject) => {
			const chunks: Buffer[] = [];
			let total = 0;
			let exceeded = false;
			req.on("data", (chunk: Buffer) => {
				if (exceeded) return;
				total += chunk.length;
				if (total > MAX_BODY_BYTES) {
					exceeded = true;
					chunks.length = 0;
					reject(new Error("Request body exceeded limit"));
					return;
				}
				chunks.push(chunk);
			});
			req.on("end", () => {
				if (!exceeded) resolve(Buffer.concat(chunks).toString("utf8"));
			});
			req.on("error", (error) => {
				if (!exceeded) reject(error);
			});
		});
	}
}
