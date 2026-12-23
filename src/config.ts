/**
 * Optional configuration loaded from `<agentDir>/agy-native.json`.
 *
 * Defaults keep `agy-native` pure stock Agy (no MCP tools projected, only
 * Squire delegate task instructions forwarded). Users can opt into projecting
 * specific Pi extension tools (such as Squire or Session Mail) over MCP.
 */

import { readFileSync } from "node:fs";
import type { Tool } from "@earendil-works/pi-ai";
import { isRecord } from "./acp-wire.ts";

export const DEFAULT_SYSTEM_PROMPT_SECTIONS = ["squire_delegate_task"] as const;

/** Built-in Pi file/search/shell tools that must never be projected; Agy uses its own stock tools. */
const RESERVED_PI_TOOLS = new Set(["read", "write", "edit", "bash", "codemode", "grep", "find", "ls"]);
const AGY_MODES = ["default", "accept-edits", "auto", "plan"] as const;
const DEFAULT_IDLE_RELEASE_MINUTES = 30;
const DEFAULT_MCP_PRE_DETACH_MS = 0;
const DEFAULT_MCP_PROGRESS_INTERVAL_MS = 15_000;
const DEFAULT_WATCHDOG_IDLE_MS = 900_000;
const DEFAULT_RETRY_STORM_LIMIT_MS = 60_000;
const MCP_PRE_DETACH_RANGE = [5_000, 175_000] as const;
const MCP_PROGRESS_INTERVAL_RANGE = [1_000, 60_000] as const;
const WATCHDOG_IDLE_RANGE = [10_000, 3_600_000] as const;
const RETRY_STORM_RANGE = [10_000, 300_000] as const;
const CONTEXT_WINDOW_RANGE = [65_537, 1_048_576] as const;

export type AgyPermissionsMode = "pi" | "agy";
export type AgyMode = (typeof AGY_MODES)[number];

export interface AgyNativeConfig {
	/** Glob patterns or exact Pi tool names to project to Agy via MCP. */
	mcpTools: string[];
	/** Pi system prompt section keys appended via `_meta.antigravity.systemPrompt.append`. */
	systemPromptSections: string[];
	/** Which permission engine governs Agy's built-in tools: Pi's `pi-gate` ("pi", default) or Agy's native permissions ("agy"). */
	permissions: AgyPermissionsMode;
	/** Pass `--sandbox` to `agy acp` to run terminal commands inside Agy's OS sandbox. */
	sandbox: boolean;
	/** Optional `"<provider>/<modelId>"` for delegating stateless side requests; never `agy-native/*`. */
	sideRequestModel?: string;
	/** Optional ACP execution mode passed to Agy (undefined by default). */
	agyMode?: AgyMode;
	/** Pass `--process-per-session` to `agy acp`. */
	processPerSession: boolean;
	/** Minutes of inactivity before idle Agy sessions are released; 0 disables idle release. */
	idleReleaseMinutes: number;
	/** Milliseconds before detaching the MCP bridge during a turn. */
	mcpPreDetachMs: number;
	/** Milliseconds between MCP progress updates. */
	mcpProgressIntervalMs: number;
	/** Milliseconds of complete ACP silence before cancelling a stalled turn; 0 disables. */
	watchdogIdleMs: number;
	/** Optional model context window override (undefined by default). */
	contextWindow?: number;
	/** Forward Pi slash commands to Agy. */
	forwardSlashCommands: boolean;
	/** Auto-name unnamed Pi sessions from ACP `session_info_update.title` (default true). */
	syncSessionTitle: boolean;
	/** Additional directories passed to `agy acp --add-dir` (from trusted global config only). */
	additionalDirs: string[];
	/** Milliseconds of sustained silent 429/5xx retries in Agy's log before failing fast; 0 disables. */
	retryStormLimitMs: number;
	/** Warn if Antigravity `useG1Credits` is enabled in `antigravity-cli/settings.json` (default true). */
	warnOnCredits: boolean;
	/** Register `PostToolUse` in `pi-gate` to mirror native Agy subagent tool output (default false). */
	captureSubagentToolOutput: boolean;
}

export function defaultConfig(): AgyNativeConfig {
	return {
		mcpTools: [],
		systemPromptSections: [...DEFAULT_SYSTEM_PROMPT_SECTIONS],
		permissions: "pi",
		sandbox: false,
		processPerSession: true,
		idleReleaseMinutes: DEFAULT_IDLE_RELEASE_MINUTES,
		mcpPreDetachMs: DEFAULT_MCP_PRE_DETACH_MS,
		mcpProgressIntervalMs: DEFAULT_MCP_PROGRESS_INTERVAL_MS,
		watchdogIdleMs: DEFAULT_WATCHDOG_IDLE_MS,
		forwardSlashCommands: false,
		syncSessionTitle: true,
		additionalDirs: [],
		retryStormLimitMs: DEFAULT_RETRY_STORM_LIMIT_MS,
		warnOnCredits: true,
		captureSubagentToolOutput: false,
	};
}

function clampedInteger(value: unknown, fallback: number, [min, max]: readonly [number, number]): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	return Math.min(max, Math.max(min, Math.round(value)));
}

function optionalClampedInteger(value: unknown, [min, max]: readonly [number, number]): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
	return Math.min(max, Math.max(min, Math.round(value)));
}

function idleReleaseMinutesValue(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
		return DEFAULT_IDLE_RELEASE_MINUTES;
	}
	return value === 0 ? 0 : value;
}

function mcpPreDetachMsValue(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_MCP_PRE_DETACH_MS;
	if (value <= 0) return 0;
	return Math.min(MCP_PRE_DETACH_RANGE[1], Math.max(MCP_PRE_DETACH_RANGE[0], Math.round(value)));
}

function watchdogIdleMsValue(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_WATCHDOG_IDLE_MS;
	if (value <= 0) return 0;
	return Math.min(WATCHDOG_IDLE_RANGE[1], Math.max(WATCHDOG_IDLE_RANGE[0], Math.round(value)));
}

function retryStormLimitMsValue(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_RETRY_STORM_LIMIT_MS;
	if (value <= 0) return 0;
	return Math.min(RETRY_STORM_RANGE[1], Math.max(RETRY_STORM_RANGE[0], Math.round(value)));
}

function agyModeValue(value: unknown, configPath: string, warn: (message: string) => void): AgyMode | undefined {
	if (value === undefined) return undefined;
	if (AGY_MODES.includes(value as AgyMode)) return value as AgyMode;
	warn(`Ignoring invalid agyMode ${JSON.stringify(value)} in ${configPath}: expected one of ${AGY_MODES.join(", ")}.`);
	return undefined;
}

function sideRequestModelValue(value: unknown, configPath: string, warn: (message: string) => void): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string") {
		warn(`Ignoring sideRequestModel in ${configPath}: expected "<provider>/<modelId>".`);
		return undefined;
	}
	const trimmed = value.trim();
	if (trimmed.toLowerCase().startsWith("agy-native/")) {
		warn(`Ignoring sideRequestModel "${trimmed}" in ${configPath}: side requests cannot use agy-native.`);
		return undefined;
	}
	const slash = trimmed.indexOf("/");
	if (slash <= 0 || slash === trimmed.length - 1 || /\s/.test(trimmed)) {
		warn(`Ignoring sideRequestModel in ${configPath}: expected "<provider>/<modelId>".`);
		return undefined;
	}
	return trimmed;
}

function stringList(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim());
}

/** Loads `<agentDir>/agy-native.json` if present; returns defaults when absent. */
export function loadAgyNativeConfig(
	configPath: string,
	log?: (message: string) => void,
	warnings?: string[],
): AgyNativeConfig {
	const warn = (message: string): void => {
		log?.(message);
		warnings?.push(message);
	};
	let raw: string;
	try {
		raw = readFileSync(configPath, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			warn(`Failed to read ${configPath}: ${error instanceof Error ? error.message : String(error)}`);
		}
		return defaultConfig();
	}
	try {
		const parsed: unknown = JSON.parse(raw);
		if (!isRecord(parsed)) {
			warn(`Ignoring ${configPath}: expected a JSON object.`);
			return defaultConfig();
		}
		const sideRequestModel = sideRequestModelValue(parsed.sideRequestModel, configPath, warn);
		const agyMode = agyModeValue(parsed.agyMode, configPath, warn);
		const contextWindow = optionalClampedInteger(parsed.contextWindow, CONTEXT_WINDOW_RANGE);
		return {
			mcpTools: stringList(parsed.mcpTools) ?? [],
			systemPromptSections: stringList(parsed.systemPromptSections) ?? [...DEFAULT_SYSTEM_PROMPT_SECTIONS],
			permissions: parsed.permissions === "agy" ? "agy" : "pi",
			sandbox: parsed.sandbox === true,
			...(sideRequestModel !== undefined ? { sideRequestModel } : {}),
			...(agyMode !== undefined ? { agyMode } : {}),
			processPerSession: typeof parsed.processPerSession === "boolean" ? parsed.processPerSession : true,
			idleReleaseMinutes: idleReleaseMinutesValue(parsed.idleReleaseMinutes),
			mcpPreDetachMs: mcpPreDetachMsValue(parsed.mcpPreDetachMs),
			mcpProgressIntervalMs: clampedInteger(parsed.mcpProgressIntervalMs, DEFAULT_MCP_PROGRESS_INTERVAL_MS, MCP_PROGRESS_INTERVAL_RANGE),
			watchdogIdleMs: watchdogIdleMsValue(parsed.watchdogIdleMs),
			...(contextWindow !== undefined ? { contextWindow } : {}),
			forwardSlashCommands: typeof parsed.forwardSlashCommands === "boolean" ? parsed.forwardSlashCommands : false,
			syncSessionTitle: typeof parsed.syncSessionTitle === "boolean" ? parsed.syncSessionTitle : true,
			additionalDirs: stringList(parsed.additionalDirs) ?? [],
			retryStormLimitMs: retryStormLimitMsValue(parsed.retryStormLimitMs),
			warnOnCredits: typeof parsed.warnOnCredits === "boolean" ? parsed.warnOnCredits : true,
			captureSubagentToolOutput: parsed.captureSubagentToolOutput === true,
		};
	} catch (error) {
		warn(`Failed to parse ${configPath}: ${error instanceof Error ? error.message : String(error)}`);
		return defaultConfig();
	}
}

/** Matches a simple `*`-glob pattern against a Pi tool name. */
export function matchToolPattern(pattern: string, toolName: string): boolean {
	if (!pattern.includes("*")) return pattern === toolName;
	const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*");
	return new RegExp(`^${escaped}$`).test(toolName);
}

/** True for Pi built-in file/search/shell tools and Agy's own approval tools. */
export function isReservedPiTool(toolName: string): boolean {
	return RESERVED_PI_TOOLS.has(toolName) || toolName.startsWith("agy_");
}

/** True when a Pi tool descriptor comes from Pi's own built-in tools or extensions. */
function isBuiltinSourceTool(tool: Tool): boolean {
	const meta = (tool as { sourceInfo?: { source?: unknown; path?: unknown } }).sourceInfo;
	if (!meta || typeof meta !== "object") return false;
	return meta.source === "builtin" || (typeof meta.path === "string" && meta.path.startsWith("builtin:"));
}

/** Selects Pi tools matching `patterns`, always excluding reserved built-in, `sourceInfo.source === "builtin"`, and `agy_*` tools. */
export function selectMcpTools(tools: readonly Tool[], patterns: readonly string[]): Tool[] {
	if (patterns.length === 0) return [];
	return tools.filter(
		(tool) =>
			tool.name.length > 0 &&
			!isReservedPiTool(tool.name) &&
			!isBuiltinSourceTool(tool) &&
			patterns.some((pattern) => matchToolPattern(pattern, tool.name)),
	);
}
