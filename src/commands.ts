/**
 * `/agy` slash commands: status, doctor, usage, mode, sessions, and login.
 * Diagnostics never send a model prompt; login is only printed, never run.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExecOptions, ExecResult, ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { isRecord, type AcpAgentInfo, type AcpSessionSummary } from "./acp-wire.ts";
import { isReservedPiTool, type AgyMode, type AgyNativeConfig } from "./config.ts";
import { LOADED_SESSION_ENTRY_TYPE, LOADED_SESSION_MARK_TIMESTAMP } from "./session-manager.ts";

export const AGY_COMMAND_MODES: readonly AgyMode[] = ["default", "accept-edits", "auto", "plan"];

export interface AgyCommandHandle {
	getSessionStatus(): { sessionId?: string; mode?: string; configuredMode?: AgyMode; binaryUpdated?: boolean };
	setMode(mode: AgyMode, signal?: AbortSignal, persist?: boolean): Promise<{ sessionId?: string; mode: string }>;
	restart?(): Promise<void>;
	listSessions(options: { cwd: string; signal?: AbortSignal }): Promise<AcpSessionSummary[]>;
	loadSession(sessionId: string, options: { cwd: string; signal?: AbortSignal }): Promise<{ sessionId: string; mode?: string }>;
	probeAgentInfo(signal?: AbortSignal): Promise<AcpAgentInfo>;
	probeAuth(signal?: AbortSignal): Promise<void>;
	queryUsage?(signal?: AbortSignal): Promise<{ text: string; sessionId?: string } | undefined>;
	probeMcpServers(): Promise<{ configured: boolean; tools: string[]; ok: boolean; detail?: string }>;
	isTurnActive(): boolean;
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
	appendEntry: (customType: string, data?: unknown) => void;
	isDebugEnabled?: () => boolean;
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
		status = `[${"#".repeat(filled)}${"-".repeat(20 - filled)}] ${Math.round(bucket.remainingFraction * 100)}%`;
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

async function runStatus(ctx: ExtensionCommandContext, deps: AgyCommandDeps): Promise<void> {
	const binary = deps.resolveBinary();
	const version = await readVersion(deps, binary);
	const status = deps.handle.getSessionStatus();
	const projected = deps.getProjectedMcpTools();
	const lines = [
		`Antigravity CLI: ${binary ?? "not found (install agy or set PI_AGY_ACP_BIN)"}${version ? ` (version ${version})` : ""}`,
		`Permissions: ${deps.config.permissions === "agy" ? "agy (Agy's native permission engine)" : "pi (Agy tool calls routed through Pi's pi-gate)"}`,
		`ACP mode: ${status.mode ?? "default (not configured)"}${status.configuredMode ? ` (default: ${status.configuredMode})` : ""}`,
		`ACP session: ${status.sessionId ?? "none"}`,
		`Sandbox: ${deps.config.sandbox ? "on" : "off"}`,
		`Projected MCP tools: ${projected.length > 0 ? projected.join(", ") : "none"}`,
		`sideRequestModel: ${deps.config.sideRequestModel ?? "not configured (side requests refused)"}`,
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
	const sideOnAgy = deps.config.sideRequestModel?.toLowerCase().startsWith("agy-native/") ?? false;
	if (reserved.length > 0 || sideOnAgy) {
		add("fail", `ToS policy configuration: ${reserved.length > 0 ? `reserved Pi tools projected (${reserved.join(", ")})` : "sideRequestModel points at agy-native"}`);
	} else {
		add("ok", "ToS policy configuration: no reserved Pi tools projected; side requests never run on Agy (configuration check only, not binary provenance)");
	}

	for (const warning of deps.configWarnings ?? []) {
		add("warn", `Config: ${warning}`);
	}
	if (deps.handle.getSessionStatus().binaryUpdated) {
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
		report(formatUsageReport(parseUsageJson(result.stdout)));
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
		changed = await deps.handle.setMode(mode, ctx.signal, saveDefault);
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
	deps.config.agyMode = mode;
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
		deps.appendEntry(LOADED_SESSION_ENTRY_TYPE, {
			acpSessionId: loaded.sessionId,
			timestamp: LOADED_SESSION_MARK_TIMESTAMP,
		});
		notify(
			ctx,
			`Loaded Antigravity session ${loaded.sessionId}${loaded.mode ? ` (mode ${loaded.mode})` : ""}. Your next prompt will continue it.`,
		);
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

function runLogin(ctx: ExtensionCommandContext, deps: AgyCommandDeps): void {
	const binary = deps.resolveBinary();
	notify(
		ctx,
		`Run this in a terminal to sign in Pi's Antigravity folder (Pi does not run it for you):\n${loginInvocation(binary, deps.geminiDir)}`,
	);
}

const AGY_SUBCOMMANDS = [
	{ name: "status", description: "Show binary, permissions, mode, session, sandbox, MCP tools, sideRequestModel" },
	{ name: "doctor", description: "Zero-token health check (binary, ACP initialize, auth, hook, MCP, config)" },
	{ name: "usage", description: "Show session usage and quota for Pi's ACP profile" },
	{ name: "mode", description: `Switch Agy mode [${AGY_COMMAND_MODES.join("|")}] [--save]` },
	{ name: "sessions", description: "List and load Agy sessions for this cwd" },
	{ name: "restart", description: "Dispose the warm Antigravity worker so the next turn starts fresh" },
	{ name: "login", description: "Show the isolated ACP profile sign-in command without running it" },
	{ name: "help", description: "Show /agy command help" },
] as const;

const COMMAND_HELP = [
	"Usage: /agy <command>",
	"  status                         Show binary, permissions, mode, session, sandbox, MCP tools, sideRequestModel",
	"  doctor                         Zero-token health check (binary, ACP initialize, auth, hook, MCP, ToS config)",
	"  usage                          Show session usage and quota for Pi's ACP profile (falls back to default CLI account)",
	`  mode [${AGY_COMMAND_MODES.join("|")}] [--save]  Switch Agy mode for this session (or --save as default)`,
	"  sessions                       List Agy sessions for this cwd; load one interactively into an empty Pi branch",
	"  restart                        Dispose the warm Antigravity worker so the next turn starts fresh",
	"  login                          Show the isolated ACP profile sign-in command without running it",
].join("\n");

export function getAgyArgumentCompletions(argumentPrefix: string): Array<{ value: string; label: string; description?: string }> | null {
	const trimmedStart = argumentPrefix.trimStart();
	const hasTrailingSpace = /\s$/.test(argumentPrefix);
	const tokens = trimmedStart ? trimmedStart.split(/\s+/) : [];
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
	return null;
}

export async function handleAgyCommand(
	args: string,
	ctx: ExtensionCommandContext,
	deps: AgyCommandDeps,
): Promise<void> {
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
		case "restart":
			await runRestart(ctx, deps);
			return;
		case "login":
			runLogin(ctx, deps);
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
		description: "Antigravity: status, doctor, usage, mode, sessions, restart, login",
		getArgumentCompletions: getAgyArgumentCompletions,
		handler: async (args, ctx) => {
			await handleAgyCommand(args, ctx, deps);
		},
	});
}
