/**
 * `/agy` slash commands: status, doctor, usage, mode, sessions, and login.
 * Diagnostics never send a model prompt; login is only printed, never run.
 */

import { accessSync, constants as fsConstants, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExecOptions, ExecResult, ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
	isRecord,
	type AcpAgentInfo,
	type AcpAvailableCommand,
	type AcpSessionSummary,
	type AcpTierInfo,
} from "./acp-wire.ts";
import { isReservedPiTool, type AgyMode, type AgyNativeConfig } from "./config.ts";
import { detectWorkspaceAgyConfig, inspectAgyCreditsSetting } from "./log-monitor.ts";
import {
	formatCompactDuration,
	formatCompactTokens,
	replayUpdatesToPiMessages,
	truncateAnsiLine,
	visibleText,
	type CompactedEntryData,
} from "./permissions-ui.ts";
import {
	COMPACTED_SESSION_ENTRY_TYPE,
	LOADED_SESSION_ENTRY_TYPE,
	LOADED_SESSION_MARK_TIMESTAMP,
	type CompactContextUsage,
	type CompactSessionResult,
	type LoadedSessionReplay,
} from "./session-manager.ts";
import { resolveSideRequestModel } from "./side-requests.ts";
import type { ActivityItemSnapshot, ActivitySnapshot } from "./activity-widget.ts";
import { stableId } from "./task-observation.ts";

export const AGY_COMMAND_MODES: readonly AgyMode[] = ["default", "accept-edits", "auto", "plan"];

export interface AgyCommandHandle {
	getSessionStatus(): {
		sessionId?: string;
		mode?: string;
		configuredMode?: AgyMode;
		binaryUpdated?: boolean;
		tier?: AcpTierInfo;
	};
	setMode(mode: AgyMode, signal?: AbortSignal, persist?: boolean): Promise<{ sessionId?: string; mode: string }>;
	setDefaultMode?(mode: AgyMode): void;
	restart?(): Promise<void>;
	listSessions(options: { cwd: string; signal?: AbortSignal }): Promise<AcpSessionSummary[]>;
	loadSession(sessionId: string, options: { cwd: string; signal?: AbortSignal }): Promise<LoadedSessionReplay>;
	probeAgentInfo(signal?: AbortSignal): Promise<AcpAgentInfo>;
	probeAuth(signal?: AbortSignal): Promise<void>;
	queryUsage?(signal?: AbortSignal): Promise<{ text: string; sessionId?: string } | undefined>;
	availableCommands?(signal?: AbortSignal): Promise<readonly AcpAvailableCommand[]>;
	getCachedAvailableCommands?(): readonly AcpAvailableCommand[];
	runAgyCommand?(commandText: string, signal?: AbortSignal): Promise<{ text: string; sessionId: string }>;
	askBtw?(question: string, signal?: AbortSignal): Promise<{ text: string; sourceSessionId: string }>;
	compactSession?(options?: {
		signal?: AbortSignal;
		onPhase?: (phase: "resuming" | "compacting") => void;
	}): Promise<CompactSessionResult>;
	reconcileBoundSession?(): void;
	logout?(signal?: AbortSignal): Promise<void>;
	probeMcpServers(): Promise<{ configured: boolean; tools: string[]; ok: boolean; detail?: string }>;
	isTurnActive(): boolean;
}

export interface AgyUsageEvent {
	source: "acp" | "cli";
	text: string;
	sessionId?: string;
	report?: ParsedUsageReport;
	updatedAt: number;
}

export interface AgyCompactedEvent {
	sessionId: string;
	contextUsage?: CompactContextUsage;
	durationMs: number;
}

export interface AgyCachedContextUsage {
	sessionId: string;
	used?: number;
	size?: number;
	compactedAwaitingUsage?: boolean;
}

export interface AgyCommandDeps {
	configPath: string;
	config: AgyNativeConfig;
	configWarnings?: readonly string[];
	geminiDir: string;
	cacheDir: string;
	debugLogPath: string;
	resolveBinary: () => string | undefined;
	exec: (command: string, args: string[], options?: ExecOptions) => Promise<ExecResult>;
	handle: AgyCommandHandle;
	getProjectedMcpTools: () => string[];
	getPiSessionState?: (ctx: ExtensionCommandContext) => {
		modelRegistry: Pick<ExtensionCommandContext["modelRegistry"], "find" | "hasConfiguredAuth">;
		permission: "ui" | "handler" | "unavailable";
	} | undefined;
	appendEntry: (customType: string, data?: unknown) => void;
	onUsageReport?: (event: AgyUsageEvent) => void;
	onCompacted?: (event: AgyCompactedEvent) => void;
	getLastContextUsed?: () => number | undefined;
	getCachedContextUsage?: () => AgyCachedContextUsage | undefined;
	/** True when `registerAgyEntryRenderers` registered a TUI renderer for compaction cards. */
	rendersCompactionCard?: boolean;
	onCommandContext?: (ctx: ExtensionCommandContext) => void;
	isDebugEnabled?: () => boolean;
	getActivitySnapshot?: () => ActivitySnapshot;
	dispatchTaskPrompt?: (prompt: string) => Promise<void> | void;
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function notify(ctx: ExtensionCommandContext, message: string, type: "info" | "warning" | "error" = "info"): void {
	if (ctx.hasUI) ctx.ui.notify(message, type);
	else process.stderr.write(`${message}\n`);
}

function shellQuote(value: string): string {
	if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value;
	return `'${value.replaceAll("'", `'\\''`)}'`;
}

export function parseAgyCommand(args: string): { subcommand: string; rest: string[] } {
	const tokens = args.trim().split(/\s+/).filter(Boolean);
	return { subcommand: (tokens[0] ?? "").toLowerCase(), rest: tokens.slice(1) };
}

/** Persists `agyMode` in the user's `agy-native.json`, keeping every other configured key. */
export function persistAgyMode(configPath: string, mode: AgyMode): void {
	let current: Record<string, unknown> = {};
	try {
		const raw = readFileSync(configPath, "utf8");
		if (raw.trim()) {
			const parsed: unknown = JSON.parse(raw);
			if (!isRecord(parsed)) throw new Error(`${configPath} does not hold a JSON object.`);
			current = parsed;
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	mkdirSync(dirname(configPath), { recursive: true, mode: 0o700 });
	writeFileSync(configPath, `${JSON.stringify({ ...current, agyMode: mode }, null, 2)}\n`, { mode: 0o600 });
}

export interface ParsedUsageBucket {
	label: string;
	kind: "five-hour" | "weekly" | "other";
	remainingFraction?: number;
	remainingAmount?: number;
	resetTime?: string;
	disabled?: boolean;
}

export interface ParsedUsageGroup {
	name?: string;
	buckets: ParsedUsageBucket[];
}

export interface ParsedUsageReport {
	groups: ParsedUsageGroup[];
}

const stringField = (record: Record<string, unknown>, ...keys: string[]): string | undefined => {
	for (const key of keys) {
		const value = record[key];
		if (typeof value === "string" && value.trim()) return value.trim();
	}
	return undefined;
};

const numberField = (record: Record<string, unknown>, ...keys: string[]): number | undefined => {
	for (const key of keys) {
		const value = record[key];
		if (typeof value === "number" && Number.isFinite(value)) return value;
	}
	return undefined;
};

function normalizeFraction(value: number | undefined): number | undefined {
	if (value === undefined || !Number.isFinite(value)) return undefined;
	let fraction = value;
	if (fraction > 1 && fraction <= 100) fraction /= 100;
	return Math.min(1, Math.max(0, fraction));
}

function bucketKind(label: string, windowSeconds: number | undefined): ParsedUsageBucket["kind"] {
	if (windowSeconds === 5 * 3600) return "five-hour";
	if (windowSeconds === 7 * 24 * 3600) return "weekly";
	if (/5[\s_-]?hour|five[\s_-]?hour|\b5h\b/i.test(label)) return "five-hour";
	if (/week|7[\s_-]?day|\b7d\b/i.test(label)) return "weekly";
	return "other";
}

function parseUsageBucket(value: unknown): ParsedUsageBucket | undefined {
	if (!isRecord(value)) return undefined;
	const windowRecord = isRecord(value.window) ? value.window : undefined;
	const windowLabel = typeof value.window === "string" ? value.window : undefined;
	const windowSeconds = numberField(value, "window_seconds", "windowSeconds") ??
		(windowRecord ? numberField(windowRecord, "window_seconds", "windowSeconds", "seconds") : undefined);
	const nestedLabel = windowRecord
		? stringField(windowRecord, "display_name", "displayName", "refresh_window_label", "refreshWindowLabel", "label")
		: undefined;
	const label = stringField(
		value,
		"display_name",
		"displayName",
		"refresh_window_label",
		"refreshWindowLabel",
		"bucket_id",
		"bucketId",
		"name",
		"description",
	) ?? nestedLabel ?? windowLabel ?? (windowSeconds === 5 * 3600 ? "5-hour" : windowSeconds === 7 * 24 * 3600 ? "Weekly" : "Quota");
	const kind = bucketKind(label, windowSeconds);
	const remainingFraction = normalizeFraction(numberField(value, "remaining_fraction", "remainingFraction"));
	const remainingAmount = numberField(value, "remaining_amount", "remainingAmount");
	const resetTime = stringField(value, "reset_time", "resetTime");
	const disabled = value.disabled === true ? true : undefined;
	return {
		label,
		kind,
		...(remainingFraction !== undefined ? { remainingFraction } : {}),
		...(remainingAmount !== undefined ? { remainingAmount } : {}),
		...(resetTime !== undefined ? { resetTime } : {}),
		...(disabled ? { disabled } : {}),
	};
}

function findUsageContainers(value: unknown, depth = 0): { groups: unknown[] } | undefined {
	if (depth > 5) return undefined;
	if (Array.isArray(value)) {
		if (value.some((item) => isRecord(item) && Array.isArray(item.buckets))) return { groups: value };
		return { groups: [{ buckets: value }] };
	}
	if (!isRecord(value)) return undefined;
	if (Array.isArray(value.groups)) return { groups: value.groups };
	if (Array.isArray(value.buckets)) return { groups: [value] };
	for (const key of ["command", "quotaSummary", "quota_summary", "quota", "result", "data"]) {
		if (key in value) {
			const found = findUsageContainers(value[key], depth + 1);
			if (found) return found;
		}
	}
	return undefined;
}

/** Parses `agy usage --json` output without retaining unrelated fields. */
export function parseUsageJson(input: string | unknown): ParsedUsageReport {
	let parsed: unknown = input;
	if (typeof input === "string") {
		try {
			parsed = JSON.parse(input);
		} catch {
			throw new Error("agy usage --json returned invalid JSON.");
		}
	}
	const containers = findUsageContainers(parsed);
	if (!containers) throw new Error("agy usage --json did not contain quota groups or buckets.");
	const groups: ParsedUsageGroup[] = [];
	for (const rawGroup of containers.groups) {
		if (!isRecord(rawGroup)) continue;
		const name = stringField(rawGroup, "display_name", "displayName", "name");
		const rawBuckets = Array.isArray(rawGroup.buckets) ? rawGroup.buckets : [];
		const buckets = rawBuckets.flatMap((item) => {
			const bucket = parseUsageBucket(item);
			return bucket ? [bucket] : [];
		});
		if (buckets.length > 0) groups.push({ ...(name ? { name } : {}), buckets });
	}
	return { groups };
}

function formatBucket(bucket: ParsedUsageBucket): string {
	const label = bucket.kind === "five-hour" ? "5-hour" : bucket.kind === "weekly" ? "Weekly" : bucket.label;
	if (bucket.disabled) return `${label}: disabled`;
	let status: string;
	if (bucket.remainingFraction !== undefined) {
		const filled = Math.round(bucket.remainingFraction * 20);
		const pct = bucket.remainingFraction * 100;
		const pctText = pct > 0 && pct < 1 ? pct.toFixed(3).replace(/0+$/, "").replace(/\.$/, "") : String(Math.round(pct));
		status = `[${"#".repeat(filled)}${"-".repeat(20 - filled)}] ${pctText}%`;
	} else if (bucket.remainingAmount !== undefined) {
		status = `${bucket.remainingAmount} remaining`;
	} else {
		status = "quota info unavailable";
	}
	const reset = bucket.resetTime ? ` (resets ${bucket.resetTime})` : "";
	return `${label}: ${status}${reset}`;
}

export function formatUsageReport(report: ParsedUsageReport): string {
	const lines: string[] = [];
	for (const group of report.groups) {
		for (const bucket of group.buckets) {
			const line = formatBucket(bucket);
			lines.push(report.groups.length > 1 && group.name ? `${group.name} / ${line}` : line);
		}
	}
	return lines.length > 0 ? lines.join("\n") : "No quota buckets returned by agy usage --json.";
}

export function loginInvocation(binary: string | undefined, geminiDir: string): string {
	return `${shellQuote(binary ?? "agy")} acp --gemini-dir ${shellQuote(geminiDir)} --login`;
}

async function readVersion(deps: AgyCommandDeps, binary: string | undefined): Promise<string | undefined> {
	if (!binary) return undefined;
	try {
		const result = await deps.exec(binary, ["--version"], { timeout: 5_000 });
		if (result.code !== 0 || result.killed || result.truncated) return undefined;
		const line = result.stdout.trim().split(/\r?\n/)[0]?.trim();
		return line || undefined;
	} catch {
		return undefined;
	}
}

function inspectGateHook(geminiDir: string, cacheDir: string): { ok: boolean; detail: string } {
	const hooksPath = join(geminiDir, "config", "hooks.json");
	const scriptPath = join(cacheDir, "pi-gate-hook.mjs");
	let raw: string;
	try {
		raw = readFileSync(hooksPath, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return { ok: false, detail: `not installed yet (${hooksPath} not found; installs on the next Agy session)` };
		}
		return { ok: false, detail: `could not read ${hooksPath}: ${errorText(error)}` };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		return { ok: false, detail: `${hooksPath} is not valid JSON: ${errorText(error)}` };
	}
	if (!isRecord(parsed) || !isRecord(parsed["pi-gate"])) {
		return { ok: false, detail: `${hooksPath} has no pi-gate entry (installs on the next Agy session)` };
	}
	if (!JSON.stringify(parsed["pi-gate"]).includes(scriptPath)) {
		return { ok: false, detail: `${hooksPath} has a pi-gate entry that does not reference ${scriptPath}` };
	}
	if (!existsSync(scriptPath)) {
		return { ok: false, detail: `hook entry exists but ${scriptPath} is missing` };
	}
	const entry = parsed["pi-gate"];
	const pre = Array.isArray(entry.PreToolUse) ? entry.PreToolUse[0] : undefined;
	const firstHook = isRecord(pre) && Array.isArray(pre.hooks) ? pre.hooks[0] : undefined;
	const cmd = isRecord(firstHook) && typeof firstHook.command === "string" ? firstHook.command : undefined;
	const nodeMatch = cmd ? /^'([^']+)'/.exec(cmd) : undefined;
	if (nodeMatch?.[1]) {
		try {
			accessSync(nodeMatch[1], fsConstants.X_OK);
		} catch {
			return {
				ok: false,
				detail: `pi-gate node binary '${nodeMatch[1]}' is missing or not executable (will refresh on next Agy session)`,
			};
		}
	}
	return { ok: true, detail: `configured in ${hooksPath}` };
}

function isFreshEmptyBranch(ctx: ExtensionCommandContext): boolean {
	const entries = ctx.sessionManager.getBranch();
	return !entries.some((entry) =>
		entry.type === "message" ||
		entry.type === "custom_message" ||
		entry.type === "compaction" ||
		entry.type === "branch_summary" ||
		(entry.type === "custom" && entry.customType === LOADED_SESSION_ENTRY_TYPE));
}

function canMutate(ctx: ExtensionCommandContext, deps: AgyCommandDeps): boolean {
	return ctx.isIdle() && !ctx.hasPendingMessages() && !ctx.signal && !deps.handle.isTurnActive();
}

function formatAntigravityContextLine(
	acpSessionId: string | undefined,
	cached: AgyCachedContextUsage | undefined,
): string {
	if (!acpSessionId || !cached || cached.sessionId !== acpSessionId) return "Antigravity: unknown";
	if (
		cached.used !== undefined &&
		cached.size !== undefined &&
		Number.isFinite(cached.used) &&
		cached.used >= 0 &&
		Number.isFinite(cached.size) &&
		cached.size > 0
	) {
		const pct = Math.round((cached.used / cached.size) * 100);
		return `Antigravity: ${formatCompactTokens(cached.used)} / ${formatCompactTokens(cached.size)} (${pct}%)`;
	}
	if (cached.compactedAwaitingUsage) return "Antigravity: compacted · awaiting next update";
	return "Antigravity: unknown";
}

function formatPiTranscriptLine(ctx: ExtensionCommandContext): string {
	const usage = typeof ctx.getContextUsage === "function" ? ctx.getContextUsage() : undefined;
	const tokens = usage?.tokens;
	const value = typeof tokens === "number" && Number.isFinite(tokens) ? formatCompactTokens(tokens) : "unknown";
	return `Pi transcript: ${value} (local estimate)`;
}

async function runStatus(ctx: ExtensionCommandContext, deps: AgyCommandDeps): Promise<void> {
	const binary = deps.resolveBinary();
	const version = await readVersion(deps, binary);
	const status = deps.handle.getSessionStatus();
	const projected = deps.getProjectedMcpTools();
	const credits = inspectAgyCreditsSetting(deps.geminiDir);
	const tierLabel = status.tier?.name ?? status.tier?.id;
	const lines = [
		`Antigravity CLI: ${binary ?? "not found (install agy or set PI_AGY_ACP_BIN)"}${version ? ` (version ${version})` : ""}`,
		...(tierLabel ? [`Account tier: ${tierLabel}`] : []),
		`Permissions: ${deps.config.permissions === "agy" ? "agy (Agy's native permission engine)" : "pi (Agy tool calls routed through Pi's pi-gate)"}`,
		`ACP mode: ${status.mode ?? "default (not configured)"}${status.configuredMode ? ` (default: ${status.configuredMode})` : ""}`,
		`ACP session: ${status.sessionId ?? "none"}`,
		formatAntigravityContextLine(status.sessionId, deps.getCachedContextUsage?.()),
		formatPiTranscriptLine(ctx),
		`Sandbox: ${deps.config.sandbox ? "on" : "off"}`,
		...(deps.config.additionalDirs.length > 0 ? [`Additional dirs (--add-dir): ${deps.config.additionalDirs.join(", ")}`] : []),
		`Projected MCP tools: ${projected.length > 0 ? projected.join(", ") : "none"}`,
		`sideRequestModel: ${deps.config.sideRequestModel ?? "not configured (side requests refused)"}`,
		...(credits.enabled ? [`AI credits (useG1Credits): ENABLED in ${credits.settingsPath} (paid credits may be spent on quota exhaustion)`] : []),
		...(status.binaryUpdated ? ["Worker notice: agy binary was updated on disk; run /agy restart when ready."] : []),
	];
	notify(ctx, lines.join("\n"));
}

async function runDoctor(ctx: ExtensionCommandContext, deps: AgyCommandDeps): Promise<void> {
	const lines = ["Antigravity doctor (zero model tokens; no prompt sent)"];
	let failures = 0;
	const add = (level: "ok" | "warn" | "fail" | "skip" | "info", message: string): void => {
		if (level === "fail") failures += 1;
		lines.push(`${level.padEnd(4)}  ${message}`);
	};

	const binary = deps.resolveBinary();
	add(binary ? "ok" : "fail", binary ? `Binary: ${binary}` : "Binary: agy not found (install it or set PI_AGY_ACP_BIN)");
	if (binary) {
		const version = await readVersion(deps, binary);
		add(version ? "ok" : "warn", version ? `Version: ${version}` : "Version: could not read agy --version");
	}

	let agentInfo: AcpAgentInfo | undefined;
	try {
		agentInfo = await deps.handle.probeAgentInfo();
		const authMethods = agentInfo.authMethods.map((method) => method.id).join(", ") || "none advertised";
		add(
			"ok",
			`ACP initialize: ${agentInfo.name} ${agentInfo.version}; resume=${agentInfo.supportsResume ? "yes" : "no"}, fork=${agentInfo.supportsFork === true ? "yes" : "no"}, list=${agentInfo.supportsList === true ? "yes" : "no"}, load=${agentInfo.supportsLoad === true ? "yes" : "no"}, systemPrompt.append=${agentInfo.supportsSystemPromptAppend ? "yes" : "no"}; auth methods: ${authMethods}`,
		);
	} catch (error) {
		add("fail", `ACP initialize: ${errorText(error)}`);
	}

	if (deps.handle.isTurnActive()) {
		add("skip", "Auth: skipped because an Antigravity turn is active (no session/new sent)");
	} else {
		try {
			await deps.handle.probeAuth();
			add("ok", `Auth: temporary session/new succeeded for ${deps.geminiDir} (no prompt sent; session closed)`);
		} catch (error) {
			add("fail", `Auth: temporary session/new failed for ${deps.geminiDir}: ${errorText(error)}`);
		}
	}

	if (deps.config.permissions === "agy") {
		add("skip", "pi-gate hook: not used when permissions is \"agy\"");
	} else {
		const hook = inspectGateHook(deps.geminiDir, deps.cacheDir);
		add(hook.ok ? "ok" : "warn", `pi-gate hook: ${hook.detail}`);
	}

	if (deps.config.mcpTools.length === 0) {
		add("skip", "MCP self-test: no mcpTools configured");
	} else if (deps.handle.isTurnActive()) {
		add("skip", "MCP self-test: skipped because an Antigravity turn is active");
	} else {
		try {
			const mcp = await deps.handle.probeMcpServers();
			if (!mcp.configured) {
				add("skip", "MCP self-test: no mcpTools configured");
			} else if (mcp.ok) {
				add("ok", `MCP self-test: ${mcp.tools.length > 0 ? `tools/list returned ${mcp.tools.join(", ")}` : mcp.detail ?? "no matching Pi tools available to project"}`);
			} else {
				add("fail", `MCP self-test: ${mcp.detail ?? "failed"}`);
			}
		} catch (error) {
			add("fail", `MCP self-test: ${errorText(error)}`);
		}
	}

	const projected = deps.getProjectedMcpTools();
	const reserved = projected.filter(isReservedPiTool);
	const session = deps.getPiSessionState?.(ctx);
	if (deps.getPiSessionState) {
		add(session ? "ok" : "fail", session
			? "Pi session: Antigravity adapter initialized for this session"
			: "Pi session: Antigravity adapter not initialized for this session");
		if (deps.config.permissions === "agy") {
			add("ok", "Permissions: agy (native engine; no Pi handler needed)");
		} else if (!session) {
			add("skip", "Permissions: Pi readiness unavailable before session initialization");
		} else if (session.permission === "ui") {
			add("ok", "Permissions: Pi UI available for approvals");
		} else if (session.permission === "handler") {
			add("ok", "Permissions: headless Pi handler ready for this session");
		} else {
			add("warn", "Permissions: headless Pi handler not ready for this session; native Agy tool calls requiring Pi approval will be denied");
		}
	}

	const sideRequestModel = deps.config.sideRequestModel?.trim();
	// The config loader drops rejected values; its warnings distinguish them from an unset option.
	const ignoredSideModel = sideRequestModel ? undefined : deps.configWarnings?.find((warning) => warning.startsWith("Ignoring sideRequestModel"));
	let sideOnAgy = ignoredSideModel?.endsWith("side requests cannot use agy-native.") === true ||
		sideRequestModel?.toLowerCase().startsWith("agy-native/") === true;
	if (ignoredSideModel) {
		add("fail", sideOnAgy
			? "sideRequestModel: agy-native is prohibited; configure a direct non-Antigravity model"
			: 'sideRequestModel: invalid configuration; expected "<provider>/<modelId>"');
	} else if (!sideRequestModel) {
		add("info", "sideRequestModel: not configured (optional; stateless side requests are refused)");
	} else if (!session) {
		add("skip", "sideRequestModel: model registry unavailable before Pi session initialization");
	} else {
		const registry = session.modelRegistry;
		const resolved = resolveSideRequestModel(sideRequestModel, (provider, id) => {
			const model = registry.find(provider, id);
			return model && { model };
		});
		if ("reason" in resolved) {
			sideOnAgy ||= resolved.reason === "agy";
			add("fail", resolved.message);
		} else {
			try {
				const configured = registry.hasConfiguredAuth(resolved.model);
				add(configured ? "ok" : "warn", `sideRequestModel "${sideRequestModel}": ${configured ? "provider auth configured" : "provider auth unavailable"} (Pi registry snapshot; credentials not tested)`);
			} catch {
				add("warn", `sideRequestModel "${sideRequestModel}": could not check provider auth in the Pi registry snapshot`);
			}
		}
	}
	if (reserved.length > 0 || sideOnAgy) {
		add("fail", `ToS policy configuration: ${reserved.length > 0 ? `reserved Pi tools projected (${reserved.join(", ")})` : "sideRequestModel points at agy-native"}`);
	} else {
		add("ok", "ToS policy configuration: no reserved Pi tools projected; side requests never run on Agy (configuration check only, not binary provenance)");
	}

	for (const warning of deps.configWarnings ?? []) {
		add("warn", `Config: ${warning}`);
	}
	const status = deps.handle.getSessionStatus();
	if (status.tier?.name || status.tier?.id) {
		add("info", `Account tier: ${status.tier.name ?? status.tier.id}`);
	}
	const credits = inspectAgyCreditsSetting(deps.geminiDir);
	if (credits.enabled) {
		add("warn", `AI credits: useG1Credits is enabled in ${credits.settingsPath} (quota exhaustion may spend paid credits)`);
	}
	const repoConfigs = detectWorkspaceAgyConfig(ctx.cwd);
	if (repoConfigs.length > 0) {
		add(
			"warn",
			`Workspace config: ${repoConfigs.join(", ")} found in cwd — agy acp loads repo .agents/ hooks/MCP without a trust prompt`,
		);
	}
	if (status.binaryUpdated) {
		add("warn", "Worker: agy binary was updated on disk; run /agy restart when ready.");
	}
	const debugEnabled = deps.isDebugEnabled?.() ?? process.env.PI_AGY_ACP_DEBUG === "1";
	add("info", `Debug log: ${deps.debugLogPath} (${debugEnabled ? "enabled" : "disabled; set PI_AGY_ACP_DEBUG=1 to enable"})`);

	notify(ctx, lines.join("\n"), failures > 0 ? "warning" : "info");
}

async function runUsage(ctx: ExtensionCommandContext, deps: AgyCommandDeps): Promise<void> {
	if (!deps.handle.isTurnActive() && deps.handle.queryUsage) {
		try {
			const acpUsage = await deps.handle.queryUsage(ctx.signal);
			if (acpUsage?.text) {
				deps.onUsageReport?.({
					source: "acp",
					text: acpUsage.text,
					sessionId: acpUsage.sessionId,
					updatedAt: Date.now(),
				});
				const scope = acpUsage.sessionId ? `Pi's ACP profile, session ${acpUsage.sessionId}` : "Pi's ACP profile";
				notify(ctx, `Antigravity quota (${scope}):\n${acpUsage.text}`);
				return;
			}
		} catch {
			// Fall back to `agy usage --json` below when ACP /usage is unavailable.
		}
	}
	const report = (message: string, type: "info" | "error" = "info"): void =>
		notify(ctx, `Antigravity quota (default CLI account, not Pi's isolated ACP profile):\n${message}`, type);
	const binary = deps.resolveBinary();
	if (!binary) {
		report("agy usage unavailable: agy was not found (install it or set PI_AGY_ACP_BIN).", "error");
		return;
	}
	let result: ExecResult;
	try {
		result = await deps.exec(binary, ["usage", "--json"], { timeout: 20_000 });
	} catch (error) {
		report(`agy usage failed to start: ${errorText(error)}`, "error");
		return;
	}
	if (result.code !== 0 || result.killed || result.truncated) {
		report(
			`agy usage failed (exit code ${result.code}${result.killed ? ", stopped" : ""}${result.truncated ? ", output truncated" : ""}). If sign-in is needed, run ${shellQuote(binary)} login in a terminal.`,
			"error",
		);
		return;
	}
	try {
		const parsed = parseUsageJson(result.stdout);
		const formatted = formatUsageReport(parsed);
		deps.onUsageReport?.({
			source: "cli",
			text: formatted,
			report: parsed,
			updatedAt: Date.now(),
		});
		report(formatted);
	} catch (error) {
		report(errorText(error), "error");
	}
}

async function runMode(ctx: ExtensionCommandContext, deps: AgyCommandDeps, rest: string[]): Promise<void> {
	const requested = rest[0]?.toLowerCase();
	const status = deps.handle.getSessionStatus();
	if (!requested) {
		notify(
			ctx,
			`Current Agy mode: ${status.mode ?? "default (not configured)"}\nAvailable modes: ${AGY_COMMAND_MODES.join(", ")}`,
		);
		return;
	}
	const extras = rest.slice(1);
	const saveDefault = extras.length === 1 && extras[0] === "--save";
	if (!AGY_COMMAND_MODES.includes(requested as AgyMode) || (extras.length > 0 && !saveDefault)) {
		notify(ctx, `Invalid /agy mode arguments "${rest.join(" ")}". Usage: /agy mode [${AGY_COMMAND_MODES.join("|")}] [--save]`, "error");
		return;
	}
	if (!canMutate(ctx, deps)) {
		notify(ctx, "Cannot change Agy mode while a turn is active or messages are pending.", "error");
		return;
	}
	const mode = requested as AgyMode;
	let changed: { sessionId?: string; mode: string };
	try {
		changed = await deps.handle.setMode(mode, ctx.signal, saveDefault && !deps.handle.setDefaultMode);
	} catch (error) {
		notify(ctx, `Failed to set Agy mode: ${errorText(error)}`, "error");
		return;
	}
	if (!saveDefault) {
		notify(
			ctx,
			changed.sessionId
				? `Agy mode set to ${changed.mode} for session ${changed.sessionId} (this session only; add --save to make it your default).`
				: `Agy mode set to ${changed.mode} (this session only; add --save to make it your default).`,
		);
		return;
	}
	try {
		persistAgyMode(deps.configPath, mode);
	} catch (error) {
		notify(
			ctx,
			`Agy mode is ${changed.mode} for ${changed.sessionId ? `session ${changed.sessionId}` : "this session"}, but saving the default failed: ${errorText(error)}`,
			"error",
		);
		return;
	}
	deps.config.agyMode = mode;
	deps.handle.setDefaultMode?.(mode);
	notify(
		ctx,
		changed.sessionId
			? `Agy mode set to ${changed.mode} for session ${changed.sessionId} (saved as default).`
			: `Agy mode set to ${changed.mode} (applies to new and resumed sessions; saved as default).`,
	);
}

function formatSession(session: AcpSessionSummary): string {
	const title = session.title?.trim() || session.sessionId;
	const updated = session.updatedAt ? ` — ${session.updatedAt}` : "";
	return `${title} [${session.sessionId}]${updated}`;
}

async function runSessions(ctx: ExtensionCommandContext, deps: AgyCommandDeps): Promise<void> {
	let sessions: AcpSessionSummary[];
	try {
		sessions = await deps.handle.listSessions({ cwd: ctx.cwd, signal: ctx.signal });
	} catch (error) {
		notify(ctx, `Could not list Antigravity sessions: ${errorText(error)}`, "error");
		return;
	}
	if (sessions.length === 0) {
		notify(ctx, `No Antigravity sessions found for ${ctx.cwd}.`);
		return;
	}
	const listText = sessions.map(formatSession).join("\n");
	if (!ctx.hasUI) {
		notify(ctx, `Antigravity sessions for ${ctx.cwd}:\n${listText}\nRun /agy sessions in interactive mode to load one.`);
		return;
	}
	if (!canMutate(ctx, deps)) {
		notify(ctx, `Antigravity sessions for ${ctx.cwd}:\n${listText}\nCannot load a session while a turn is active or messages are pending.`, "warning");
		return;
	}
	if (!isFreshEmptyBranch(ctx)) {
		notify(
			ctx,
			`Antigravity sessions for ${ctx.cwd}:\n${listText}\nLoading requires a fresh empty Pi branch. Start a new Pi session with /new first.`,
			"warning",
		);
		return;
	}
	const labels = sessions.map(formatSession);
	const chosen = await ctx.ui.select(`Load Antigravity session for ${ctx.cwd}`, labels, { signal: ctx.signal });
	if (chosen === undefined) return;
	const index = labels.indexOf(chosen);
	const selected = index >= 0 ? sessions[index] : undefined;
	if (!selected) {
		notify(ctx, "That Antigravity session is no longer in the list.", "warning");
		return;
	}
	if (!canMutate(ctx, deps) || !isFreshEmptyBranch(ctx)) {
		notify(ctx, "Cannot load an Antigravity session while a turn is active or the Pi branch is no longer empty.", "error");
		return;
	}
	try {
		const loaded = await deps.handle.loadSession(selected.sessionId, { cwd: ctx.cwd, signal: ctx.signal });
		const replayMessages = loaded.replayUpdates?.length
			? replayUpdatesToPiMessages(loaded.sessionId, loaded.replayUpdates, ctx.model?.id)
			: [];
		const replayNote = replayMessages.length > 0 ? ` (${replayMessages.length} replayed messages)` : "";
		const successMessage = `Loaded Antigravity session ${loaded.sessionId}${loaded.mode ? ` (mode ${loaded.mode})` : ""}${replayNote}. Your next prompt will continue it.`;
		if (replayMessages.length > 0 && typeof ctx.newSession === "function") {
			const maxReplayTs = replayMessages.reduce((max, msg) => Math.max(max, msg.timestamp), LOADED_SESSION_MARK_TIMESTAMP);
			const lastMessage = replayMessages.at(-1);
			const lastMessageId =
				lastMessage && lastMessage.role === "assistant" && typeof lastMessage.responseId === "string"
					? lastMessage.responseId.split("@")[1]
					: undefined;
			const created = await ctx.newSession({
				setup: async (sessionManager) => {
					const title = loaded.title ?? selected.title?.trim();
					if (title) sessionManager.appendSessionInfo(title);
					for (const message of replayMessages) {
						sessionManager.appendMessage(message);
					}
					// Place the loaded-session mark AFTER replayed history with timestamp >= all replayed
					// messages so trailing replayed user turns are never mistaken for new unseen prompts,
					// while preserving the last assistant messageId for mid-branch /tree forks.
					sessionManager.appendCustomEntry(LOADED_SESSION_ENTRY_TYPE, {
						acpSessionId: loaded.sessionId,
						timestamp: maxReplayTs,
						...(lastMessageId ? { messageId: lastMessageId } : {}),
					});
				},
				withSession: async (nextCtx) => {
					notify(nextCtx, successMessage);
				},
			});
			if (created.cancelled) {
				deps.handle.reconcileBoundSession?.();
				notify(ctx, "Session load was cancelled.", "warning");
			}
			return;
		}
		deps.appendEntry(LOADED_SESSION_ENTRY_TYPE, {
			acpSessionId: loaded.sessionId,
			timestamp: LOADED_SESSION_MARK_TIMESTAMP,
		});
		notify(ctx, successMessage);
	} catch (error) {
		notify(ctx, `Could not load Antigravity session ${selected.sessionId}: ${errorText(error)}`, "error");
	}
}

async function runRestart(ctx: ExtensionCommandContext, deps: AgyCommandDeps): Promise<void> {
	if (!canMutate(ctx, deps)) {
		notify(ctx, "Cannot restart Antigravity worker while a turn is active or messages are pending.", "error");
		return;
	}
	if (!deps.handle.restart) {
		notify(ctx, "Worker restart is unavailable.", "error");
		return;
	}
	try {
		await deps.handle.restart();
		notify(ctx, "Antigravity worker restarted. Your next prompt will start a fresh process and resume the conversation.");
	} catch (error) {
		notify(ctx, `Failed to restart Antigravity worker: ${errorText(error)}`, "error");
	}
}

async function runCommands(ctx: ExtensionCommandContext, deps: AgyCommandDeps): Promise<void> {
	if (!deps.handle.availableCommands) {
		notify(ctx, "Antigravity command discovery is unavailable.", "error");
		return;
	}
	try {
		const commands = await deps.handle.availableCommands(ctx.signal);
		if (commands.length === 0) {
			notify(ctx, "Antigravity did not advertise any slash commands for this session.");
			return;
		}
		const lines = [
			`Antigravity advertised commands (${commands.length}):`,
			...commands.map((cmd) => `  /${cmd.name}${cmd.description ? ` — ${cmd.description}` : ""}`),
			"Run any advertised command on the active session with: /agy run /<command> [args]",
		];
		notify(ctx, lines.join("\n"));
	} catch (error) {
		notify(ctx, `Could not list Antigravity commands: ${errorText(error)}`, "error");
	}
}

const LOADER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
const LOADER_TICK_MS = 100;

type LoaderOutcome<T> =
	| { ok: true; value: T }
	| { ok: false; cancelled: true }
	| { ok: false; cancelled: false; error: unknown };

function cancelKeyLabel(keybindings: unknown): string {
	const getter = (keybindings as { getKeys?: (id: string) => readonly string[] } | undefined)?.getKeys;
	if (typeof getter === "function") {
		try {
			const keys = getter.call(keybindings, "tui.select.cancel");
			if (Array.isArray(keys) && keys.length > 0 && typeof keys[0] === "string" && keys[0].trim()) {
				return keys[0].trim();
			}
		} catch {
			// Fall back to standard Esc hint.
		}
	}
	return "esc";
}

function matchesCancelKey(keybindings: unknown, data: string): boolean {
	const matcher = (keybindings as { matches?: (input: string, id: string) => boolean } | undefined)?.matches;
	if (typeof matcher === "function") {
		try {
			return matcher.call(keybindings, data, "tui.select.cancel");
		} catch {
			// Fall back to direct Escape/Ctrl+C detection.
		}
	}
	return data === "\x1b" || data === "\x03";
}

/**
 * Runs an async ACP operation with live UI feedback:
 * - In Pi TUI (`ctx.mode === "tui"`), mounts a non-blocking bordered spinner via `ctx.ui.custom()`
 *   with live phase text, elapsed seconds, and Esc-to-cancel wired through injected `keybindings`.
 * - In RPC / non-TUI interactive mode, sets a transient `setStatus` entry and emits a progress notice.
 * - In headless print/JSON mode (`!ctx.hasUI`), runs quietly without extra stderr noise.
 */
async function runWithLoader<T>(
	ctx: ExtensionCommandContext,
	statusKey: string,
	initialMessage: string,
	run: (signal: AbortSignal | undefined, setLabel: (label: string) => void) => Promise<T>,
): Promise<LoaderOutcome<T>> {
	if (ctx.hasUI && ctx.mode === "tui" && typeof ctx.ui.custom === "function") {
		const outcome = await ctx.ui.custom<LoaderOutcome<T>>((tui, theme, keybindings, done) => {
			const controller = new AbortController();
			const parentSignal = ctx.signal;
			const signal = parentSignal ? AbortSignal.any([parentSignal, controller.signal]) : controller.signal;
			const startedAt = Date.now();
			const cancelHint = `${cancelKeyLabel(keybindings)} to cancel`;
			let label = initialMessage;
			let frameIndex = 0;
			let finished = false;
			let timer: ReturnType<typeof setInterval> | undefined;

			const cleanup = (): void => {
				if (timer !== undefined) {
					clearInterval(timer);
					timer = undefined;
				}
				parentSignal?.removeEventListener("abort", onParentAbort);
			};

			const finish = (result: LoaderOutcome<T>): void => {
				if (finished) return;
				finished = true;
				cleanup();
				done(result);
			};

			const onParentAbort = (): void => {
				controller.abort();
				finish({ ok: false, cancelled: true });
			};
			if (parentSignal) {
				if (parentSignal.aborted) {
					controller.abort();
				} else {
					parentSignal.addEventListener("abort", onParentAbort, { once: true });
				}
			}

			const setLabel = (next: string): void => {
				if (finished || next === label) return;
				label = next;
				tui.requestRender();
			};

			timer = setInterval(() => {
				if (finished) return;
				frameIndex = (frameIndex + 1) % LOADER_FRAMES.length;
				tui.requestRender();
			}, LOADER_TICK_MS);
			timer.unref?.();

			// Defer starting until after `showExtensionCustom` attaches the component so `done()` never
			// races ahead of mount/dispose.
			void Promise.resolve()
				.then(async () => {
					if (signal.aborted) return finish({ ok: false, cancelled: true });
					const value = await run(signal, setLabel);
					if (signal.aborted) finish({ ok: false, cancelled: true });
					else finish({ ok: true, value });
				})
				.catch((error) => {
					if (signal.aborted) finish({ ok: false, cancelled: true });
					else finish({ ok: false, cancelled: false, error });
				});

			return {
				render(width: number): string[] {
					if (width <= 0) return [];
					const border = theme.fg("border", "─".repeat(width));
					const elapsedSec = Math.floor((Date.now() - startedAt) / 1_000);
					const elapsed = elapsedSec >= 1 ? ` (${elapsedSec}s)` : "";
					const frame = LOADER_FRAMES[frameIndex]!;
					const statusLine = ` ${theme.fg("accent", frame)} ${theme.fg("muted", visibleText(label))}${elapsed ? theme.fg("dim", elapsed) : ""}`;
					const hintLine = ` ${theme.fg("dim", cancelHint)}`;
					return [border, statusLine, "", hintLine, border].map((line) => truncateAnsiLine(line, width));
				},
				handleInput(data: string): void {
					if (matchesCancelKey(keybindings, data)) {
						controller.abort();
						finish({ ok: false, cancelled: true });
					}
				},
				invalidate(): void {},
				dispose(): void {
					cleanup();
				},
			};
		});
		return outcome ?? { ok: false, cancelled: true };
	}

	const setStatus = typeof ctx.ui?.setStatus === "function" ? ctx.ui.setStatus.bind(ctx.ui) : undefined;
	if (ctx.hasUI) {
		setStatus?.(statusKey, initialMessage);
		notify(ctx, initialMessage);
	}
	try {
		const value = await run(ctx.signal, (next) => {
			if (ctx.hasUI) setStatus?.(statusKey, next);
		});
		if (ctx.signal?.aborted) return { ok: false, cancelled: true };
		return { ok: true, value };
	} catch (error) {
		if (ctx.signal?.aborted) return { ok: false, cancelled: true };
		return { ok: false, cancelled: false, error };
	} finally {
		if (ctx.hasUI) setStatus?.(statusKey, undefined);
	}
}

async function runAgySlashCommand(ctx: ExtensionCommandContext, deps: AgyCommandDeps, rest: string[]): Promise<void> {
	const raw = rest.join(" ").trim();
	if (!raw) {
		notify(ctx, "Usage: /agy run /<command> [args]. Run /agy commands to list advertised commands.", "error");
		return;
	}
	if (!canMutate(ctx, deps)) {
		notify(ctx, "Cannot run an Antigravity command while a turn is active or messages are pending.", "error");
		return;
	}
	if (!deps.handle.runAgyCommand) {
		notify(ctx, "Running Antigravity slash commands is unavailable.", "error");
		return;
	}
	const displayCmd = raw.startsWith("/") ? raw : `/${raw}`;
	const outcome = await runWithLoader(
		ctx,
		"agy-run",
		`Running ${displayCmd} in Antigravity…`,
		(signal) => deps.handle.runAgyCommand!(raw, signal),
	);
	if (!outcome.ok) {
		if (outcome.cancelled) notify(ctx, `Cancelled ${displayCmd}.`, "warning");
		else notify(ctx, `Antigravity command failed: ${errorText(outcome.error)}`, "error");
		return;
	}
	notify(ctx, outcome.value.text || `Executed ${displayCmd} on session ${outcome.value.sessionId}.`);
}

async function runBtw(ctx: ExtensionCommandContext, deps: AgyCommandDeps, rest: string[]): Promise<void> {
	const question = rest.join(" ").trim();
	if (!question) {
		notify(ctx, "Usage: /agy btw <question> (asks in a throwaway session/fork without touching main history or cache).", "error");
		return;
	}
	if (!deps.handle.askBtw) {
		notify(ctx, "/agy btw is unavailable.", "error");
		return;
	}
	const outcome = await runWithLoader(
		ctx,
		"agy-btw",
		"Asking Antigravity side question…",
		(signal) => deps.handle.askBtw!(question, signal),
	);
	if (!outcome.ok) {
		if (outcome.cancelled) notify(ctx, "/agy btw was cancelled.", "warning");
		else notify(ctx, `/agy btw failed: ${errorText(outcome.error)}`, "error");
		return;
	}
	notify(ctx, `Antigravity (side fork of ${outcome.value.sourceSessionId}):\n${outcome.value.text}`);
}

function runCredits(ctx: ExtensionCommandContext, deps: AgyCommandDeps): void {
	const credits = inspectAgyCreditsSetting(deps.geminiDir);
	if (!credits.configured) {
		notify(ctx, `AI credits (useG1Credits): off / not configured (${credits.settingsPath}).`);
		return;
	}
	notify(
		ctx,
		credits.enabled
			? `AI credits (useG1Credits): ENABLED in ${credits.settingsPath}. Quota exhaustion may automatically spend paid Google AI credits.`
			: `AI credits (useG1Credits): disabled in ${credits.settingsPath}.`,
		credits.enabled ? "warning" : "info",
	);
}

async function runLogout(ctx: ExtensionCommandContext, deps: AgyCommandDeps): Promise<void> {
	if (!canMutate(ctx, deps)) {
		notify(ctx, "Cannot log out while a turn is active or messages are pending.", "error");
		return;
	}
	if (!deps.handle.logout) {
		notify(ctx, "ACP auth/logout is unavailable.", "error");
		return;
	}
	try {
		await deps.handle.logout(ctx.signal);
		notify(ctx, `Signed out of Pi's Antigravity profile (${deps.geminiDir}) and disposed the worker.`);
	} catch (error) {
		notify(ctx, `Antigravity logout failed: ${errorText(error)}`, "error");
	}
}

async function runCompact(ctx: ExtensionCommandContext, deps: AgyCommandDeps, rest: string[]): Promise<void> {
	if (rest.length > 0) {
		notify(
			ctx,
			"Usage: /agy compact (takes no arguments — bare ACP /compact compacts and stops without running tools).",
			"error",
		);
		return;
	}
	if (!canMutate(ctx, deps)) {
		notify(ctx, "Cannot compact Antigravity while a turn is active or messages are pending.", "error");
		return;
	}
	if (!deps.handle.compactSession) {
		notify(ctx, "Antigravity compaction is unavailable.", "error");
		return;
	}
	const tokensBefore = deps.getLastContextUsed?.();
	const outcome = await runWithLoader(
		ctx,
		"agy-compact",
		"Compacting Antigravity session…",
		(signal, setLabel) =>
			deps.handle.compactSession!({
				signal,
				onPhase: (phase) =>
					setLabel(phase === "resuming" ? "Resuming Antigravity session…" : "Compacting Antigravity session…"),
			}),
	);
	if (!outcome.ok) {
		if (outcome.cancelled) {
			notify(ctx, "Compaction cancelled. Conversation was not compacted.", "warning");
		} else {
			notify(ctx, `Antigravity compaction failed: ${errorText(outcome.error)}`, "error");
		}
		return;
	}
	const result = outcome.value;
	if (result.status === "cancelled") {
		notify(ctx, "Compaction cancelled. Conversation was not compacted.", "warning");
		return;
	}
	if (result.status === "skipped") {
		notify(ctx, result.detail, "warning");
		return;
	}
	if (result.status === "error") {
		notify(ctx, `Antigravity compaction failed: ${result.message}`, "error");
		return;
	}
	const validContextAfter =
		result.contextUsage && (tokensBefore === undefined || result.contextUsage.used < tokensBefore)
			? result.contextUsage
			: undefined;
	const entryData: CompactedEntryData = {
		acpSessionId: result.sessionId,
		durationMs: result.durationMs,
		...(tokensBefore !== undefined ? { tokensBefore } : {}),
		...(validContextAfter ? { contextAfter: validContextAfter } : {}),
		...(result.summary ? { summary: result.summary } : {}),
		timestamp: Date.now(),
	};
	deps.appendEntry(COMPACTED_SESSION_ENTRY_TYPE, entryData);
	deps.onCompacted?.({
		sessionId: result.sessionId,
		...(validContextAfter ? { contextUsage: validContextAfter } : {}),
		durationMs: result.durationMs,
	});
	// In Pi TUI with entry renderers active, `appendEntry` immediately renders the durable card.
	// Emit a status/text notification in RPC, print/JSON, or when no entry renderer is active.
	if (!deps.rendersCompactionCard || ctx.mode !== "tui" || !ctx.hasUI) {
		const details: string[] = [];
		if (tokensBefore !== undefined && validContextAfter) {
			details.push(`context ${formatCompactTokens(tokensBefore)} → ${formatCompactTokens(validContextAfter.used)}`);
		} else if (tokensBefore !== undefined) {
			details.push(`from ${formatCompactTokens(tokensBefore)}`);
		} else if (validContextAfter) {
			details.push(
				`context ${formatCompactTokens(validContextAfter.used)} / ${formatCompactTokens(validContextAfter.size)}`,
			);
		}
		details.push(`took ${formatCompactDuration(result.durationMs)}`);
		const header = `Antigravity session compacted (${details.join(" · ")})`;
		notify(ctx, result.summary ? `${header}:\n${result.summary}` : `${header}.`);
	}
}

function runLogin(ctx: ExtensionCommandContext, deps: AgyCommandDeps): void {
	const binary = deps.resolveBinary();
	notify(
		ctx,
		`Run this in a terminal to sign in Pi's Antigravity folder (Pi does not run it for you):\n${loginInvocation(binary, deps.geminiDir)}`,
	);
}

function formatTaskActivity(item: ActivityItemSnapshot, running: boolean): string {
	const elapsed = running
		? `elapsed ${formatCompactDuration(Date.now() - item.startedAt)}`
		: item.endedAt !== undefined
			? `duration ${formatCompactDuration(item.endedAt - item.startedAt)}`
			: "duration unknown";
	const target = item.command && item.command !== item.title ? `${item.title} (${item.command})` : item.title;
	const parts = [`[${item.kind}] ${target}`, stableId(item.taskId) ?? stableId(item.id) ?? "unknown ID", item.status, elapsed];
	if (item.exitCode !== undefined) parts.push(`exit ${item.exitCode}`);
	if (item.lastOutputLine) parts.push(`last output: ${item.lastOutputLine}`);
	return parts.join(" — ");
}

async function runBgTasks(ctx: ExtensionCommandContext, deps: AgyCommandDeps): Promise<void> {
	const snapshot = deps.getActivitySnapshot?.() ?? { running: [], recent: [] };
	if (snapshot.running.length === 0 && snapshot.recent.length === 0) {
		notify(ctx, "No active or recent Antigravity background tasks.");
		return;
	}
	const lines = [
		...(snapshot.running.length > 0
			? ["Running:", ...snapshot.running.map((item) => `  ${formatTaskActivity(item, true)}`)]
			: []),
		...(snapshot.recent.length > 0
			? ["Recent:", ...snapshot.recent.map((item) => `  ${formatTaskActivity(item, false)}`)]
			: []),
	];
	if (!ctx.hasUI || typeof ctx.ui.select !== "function") {
		notify(ctx, `Antigravity background tasks:\n${lines.join("\n")}`);
		return;
	}
	const sessionId = deps.handle.getSessionStatus().sessionId;
	const entries = [
		...snapshot.running.map((item, index) => ({ item, running: true, label: `${index + 1}. ${formatTaskActivity(item, true)}` })),
		...snapshot.recent.map((item, index) => ({
			item,
			running: false,
			label: `${snapshot.running.length + index + 1}. ${formatTaskActivity(item, false)}`,
		})),
	];
	const labels = entries.map((entry) => entry.label);
	const chosen = await ctx.ui.select("Antigravity background tasks", labels, { signal: ctx.signal });
	if (chosen === undefined) return;
	const entry = entries.find((candidate) => candidate.label === chosen);
	if (!entry) return;
	const { item } = entry;
	if (!entry.running) {
		notify(
			ctx,
			[
				`${item.kind}: ${item.title}`,
				item.command ? `Command: ${item.command}` : undefined,
				`Status: ${item.status}`,
				`Duration: ${item.endedAt !== undefined ? formatCompactDuration(item.endedAt - item.startedAt) : "unknown"}`,
				item.exitCode !== undefined ? `Exit code: ${item.exitCode}` : undefined,
				item.lastOutputLine ? `Last output: ${item.lastOutputLine}` : undefined,
			]
				.filter((line): line is string => line !== undefined)
				.join("\n"),
		);
		return;
	}
	const action = await ctx.ui.select(
		`Task: ${item.title}`,
		["Inspect details", "Check output (ask Agy)", "Stop task (ask Agy)"],
		{ signal: ctx.signal },
	);
	if (action === undefined) return;
	if (action === "Inspect details") {
		notify(
			ctx,
			[
				`${item.kind}: ${item.title}`,
				item.command ? `Command: ${item.command}` : undefined,
				`Status: ${item.status}`,
				`Elapsed: ${formatCompactDuration(Date.now() - item.startedAt)}`,
				item.lastOutputLine ? `Last output: ${item.lastOutputLine}` : undefined,
			]
				.filter((line): line is string => line !== undefined)
				.join("\n"),
		);
		return;
	}
	const stop = action === "Stop task (ask Agy)";
	if (!stop && action !== "Check output (ask Agy)") return;
	if (stop && typeof ctx.ui.confirm === "function" && !await ctx.ui.confirm("Stop background task", `Stop ${item.title}?`)) return;
	if (!deps.dispatchTaskPrompt) {
		notify(ctx, "Task prompt dispatch is unavailable.", "warning");
		return;
	}
	const current = deps.getActivitySnapshot?.().running.find(candidate => candidate.id === item.id);
	if (!current || (item.taskId && item.taskId !== current.taskId) || sessionId !== deps.handle.getSessionStatus().sessionId) {
		notify(ctx, "This activity is no longer current. Check /agy bg again.", "warning");
		return;
	}
	const taskId = stableId(current.taskId);
	const activityId = !current.id.startsWith("unknown:") && stableId(current.id);
	if (!taskId && !activityId) {
		notify(ctx, "Agy did not report a stable ID for this activity.", "warning");
		return;
	}
	const reference = taskId ? `task ID ${taskId}` : `ACP activity ${activityId}. If its task ID is unknown, report that instead`;
	await deps.dispatchTaskPrompt(`Use manage_task to ${stop ? "stop" : "check the status and latest output of"} ${reference}.`);
}

const AGY_SUBCOMMANDS = [
	{ name: "status", description: "Show session, context usage, Pi transcript estimate and configuration" },
	{ name: "doctor", description: "Check ACP, Pi session, permissions, MCP and side model without a model prompt" },
	{ name: "usage", description: "Show session usage and quota for Pi's ACP profile" },
	{ name: "mode", description: `Switch Agy mode [${AGY_COMMAND_MODES.join("|")}] [--save]` },
	{ name: "sessions", description: "List and load Agy sessions for this cwd (with visual replay)" },
	{ name: "bg", description: "List active and recent Antigravity background tasks; inspect, check output, or stop one" },
	{ name: "tasks", description: "Alias for /agy bg" },
	{ name: "commands", description: "List native Antigravity slash commands advertised via ACP" },
	{ name: "run", description: "Run an advertised native Antigravity slash command (/agy run /<cmd>)" },
	{ name: "compact", description: "Explicitly compact Antigravity's own conversation checkpoint via ACP /compact" },
	{ name: "btw", description: "Ask a side question in a throwaway session/fork without altering history" },
	{ name: "credits", description: "Inspect useG1Credits setting for Pi's Antigravity profile" },
	{ name: "restart", description: "Dispose the warm Antigravity worker so the next turn starts fresh" },
	{ name: "login", description: "Show the isolated ACP profile sign-in command without running it" },
	{ name: "logout", description: "Sign out of Pi's isolated Antigravity profile via ACP auth/logout" },
	{ name: "help", description: "Show /agy command help" },
] as const;

const COMMAND_HELP = [
	"Usage: /agy <command>",
	"  status                         Show session, context usage, Pi transcript estimate and configuration",
	"  doctor                         Check ACP, Pi session, permissions, MCP and side model without a model prompt",
	"  usage                          Show session usage and quota for Pi's ACP profile (falls back to default CLI account)",
	`  mode [${AGY_COMMAND_MODES.join("|")}] [--save]  Switch Agy mode for this session (or --save as default)`,
	"  sessions                       List Agy sessions for this cwd; load one interactively into an empty Pi branch",
	"  bg                             List active and recent Antigravity background tasks; inspect, check output, or stop one",
	"  tasks                          Alias for /agy bg",
	"  commands                       List native Antigravity slash commands advertised over ACP",
	"  run /<cmd> [args]              Execute an advertised Antigravity slash command on the active session",
	"  compact                        Explicitly compact Antigravity's conversation checkpoint via ACP /compact",
	"  btw <question>                 Ask a side question in a throwaway session/fork without touching main history",
	"  credits                        Check whether useG1Credits is enabled for Pi's Antigravity profile",
	"  restart                        Dispose the warm Antigravity worker so the next turn starts fresh",
	"  login                          Show the isolated ACP profile sign-in command without running it",
	"  logout                         Sign out of Pi's isolated Antigravity profile via ACP auth/logout",
].join("\n");

export function getAgyArgumentCompletions(
	argumentPrefix: string,
	getCommands?: () => readonly AcpAvailableCommand[],
): Array<{ value: string; label: string; description?: string }> | null {
	const trimmed = argumentPrefix.trim();
	const hasTrailingSpace = /\s$/.test(argumentPrefix);
	const tokens = trimmed ? trimmed.split(/\s+/) : [];
	if (tokens.length === 0 || (tokens.length === 1 && !hasTrailingSpace)) {
		const needle = (tokens[0] ?? "").toLowerCase();
		const matches = AGY_SUBCOMMANDS.filter((item) => item.name.startsWith(needle)).map((item) => ({
			value: item.name,
			label: item.name,
			description: item.description,
		}));
		return matches.length > 0 ? matches : null;
	}
	if (tokens[0]?.toLowerCase() === "mode") {
		if (tokens.length === 1 || (tokens.length === 2 && !hasTrailingSpace)) {
			const needle = (tokens[1] ?? "").toLowerCase();
			const matches = AGY_COMMAND_MODES.filter((mode) => mode.startsWith(needle)).map((mode) => ({
				value: `mode ${mode}`,
				label: mode,
			}));
			return matches.length > 0 ? matches : null;
		}
		if (
			AGY_COMMAND_MODES.includes(tokens[1]?.toLowerCase() as AgyMode) &&
			(tokens.length === 2 || (tokens.length === 3 && !hasTrailingSpace))
		) {
			const needle = (tokens[2] ?? "").toLowerCase();
			if ("--save".startsWith(needle)) {
				return [{ value: `mode ${tokens[1]!.toLowerCase()} --save`, label: "--save", description: "Save as default in agy-native.json" }];
			}
		}
	}
	if (tokens[0]?.toLowerCase() === "run" && (tokens.length === 1 || (tokens.length === 2 && !hasTrailingSpace))) {
		const rawNeedle = (tokens[1] ?? "").toLowerCase();
		const needle = rawNeedle.startsWith("/") ? rawNeedle.slice(1) : rawNeedle;
		const commands = getCommands?.() ?? [];
		const matches = commands
			.filter((cmd) => cmd.name.toLowerCase().startsWith(needle))
			.map((cmd) => ({
				value: `run /${cmd.name}`,
				label: `/${cmd.name}`,
				...(cmd.description ? { description: cmd.description } : {}),
			}));
		return matches.length > 0 ? matches : null;
	}
	return null;
}

export async function handleAgyCommand(
	args: string,
	ctx: ExtensionCommandContext,
	deps: AgyCommandDeps,
): Promise<void> {
	deps.onCommandContext?.(ctx);
	const { subcommand, rest } = parseAgyCommand(args);
	switch (subcommand) {
		case "":
		case "help":
			notify(ctx, COMMAND_HELP);
			return;
		case "status":
			await runStatus(ctx, deps);
			return;
		case "doctor":
			await runDoctor(ctx, deps);
			return;
		case "usage":
			await runUsage(ctx, deps);
			return;
		case "mode":
			await runMode(ctx, deps, rest);
			return;
		case "sessions":
			await runSessions(ctx, deps);
			return;
		case "bg":
		case "tasks":
			await runBgTasks(ctx, deps);
			return;
		case "commands":
			await runCommands(ctx, deps);
			return;
		case "run":
			await runAgySlashCommand(ctx, deps, rest);
			return;
		case "compact":
			await runCompact(ctx, deps, rest);
			return;
		case "btw":
			await runBtw(ctx, deps, rest);
			return;
		case "credits":
			runCredits(ctx, deps);
			return;
		case "restart":
			await runRestart(ctx, deps);
			return;
		case "login":
			runLogin(ctx, deps);
			return;
		case "logout":
			await runLogout(ctx, deps);
			return;
		default:
			notify(ctx, `Unknown /agy command "${subcommand}".\n${COMMAND_HELP}`, "error");
	}
}

export function registerAgyCommands(
	pi: Pick<ExtensionAPI, "registerCommand">,
	deps: AgyCommandDeps,
): void {
	pi.registerCommand("agy", {
		description: "Antigravity: status, doctor, usage, mode, sessions, bg/tasks, commands, run, compact, btw, credits, restart, login, logout",
		getArgumentCompletions: (prefix) =>
			getAgyArgumentCompletions(prefix, () => deps.handle.getCachedAvailableCommands?.() ?? []),
		handler: async (args, ctx) => {
			await handleAgyCommand(args, ctx, deps);
		},
	});
}
