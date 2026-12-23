import { closeSync, mkdirSync, openSync, statSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import type { Api, calculateCost, Model, ModelThinkingLevel, RefreshModelsContext, ThinkingLevelMap, Usage } from "@earendil-works/pi-ai";
import type { AcpTransport } from "./acp-client.ts";
import type { AcpChoice, AcpSessionConfig, AcpUsage } from "./acp-wire.ts";
import { errorMessage, zeroUsage } from "./stream-writer.ts";

export const AGY_PROVIDER_ID = "agy-native";
export const AGY_API = "agy-native";

const EFFORT_LEVELS = ["none", "low", "medium", "high", "xhigh", "max"] as const;
const EFFORT_DESCENDING = ["max", "xhigh", "high", "medium", "low", "none"] as const;
const EFFORT_ASCENDING = ["none", "low", "medium", "high", "xhigh", "max"] as const;
const MODEL_CACHE_TTL_MS = 15 * 60_000;
const AGY_INPUT_LIMITS = {
	maxRequestBytes: 185_000,
	images: {
		resize: { maxWidth: 2000, maxHeight: 2000, maxBytes: 4 * 1024 * 1024, jpegQuality: 80 },
	},
} as const;

function defaultContextWindow(modelId: string): number {
	const lowered = modelId.toLowerCase();
	if (lowered.includes("claude")) {
		// Claude 5.x models expose 1M context windows in Pi 1.11 / Antigravity.
		return /claude-(?:opus|sonnet)-5/i.test(lowered) ? 1_000_000 : 200_000;
	}
	if (lowered.includes("gpt")) return 128_000;
	// Antigravity docs list Gemini Neon/Carbon/Helium context windows up to 512K tokens.
	return 512_000;
}

function defaultMaxTokens(modelId: string): number {
	const lowered = modelId.toLowerCase();
	if (/claude-(?:opus|sonnet)-5/i.test(lowered)) return 128_000;
	return 65_536;
}

function buildThinkingLevelMap(supported: ReadonlySet<string>): ThinkingLevelMap | undefined {
	if (supported.size === 0) return undefined;
	return {
		off: supported.has("none") ? "none" : null,
		minimal: null,
		low: supported.has("low") ? "low" : null,
		medium: supported.has("medium") ? "medium" : null,
		high: supported.has("high") ? "high" : null,
		xhigh: supported.has("xhigh") ? "xhigh" : null,
		max: supported.has("max") ? "max" : null,
	};
}

function inferSupportedEfforts(
	baseId: string,
	variants: readonly AcpChoice[],
	defaultSelect?: AcpChoice[],
	activeModelId?: string,
): Set<string> {
	const found = new Set<string>();
	const prefix = `${baseId}-`;
	for (const variant of variants) {
		if (!variant.value.startsWith(prefix)) continue;
		const suffix = variant.value.slice(prefix.length).toLowerCase();
		if ((EFFORT_LEVELS as readonly string[]).includes(suffix)) {
			found.add(suffix);
		}
	}
	if (found.size > 0) return found;
	// If the model appears verbatim as a variant with no effort suffix (e.g. `gpt-oss-120b-medium`,
	// `gemini-pro-orchestrator`), it does not support configurable thought_level.
	if (variants.some((v) => v.value === baseId)) return found;
	// Fallback when no flattened variants list was returned: apply session thought_level choices
	// only to the active model (or all models if no current model was reported).
	if (activeModelId && baseId !== activeModelId) return found;
	for (const choice of defaultSelect ?? []) {
		const lower = choice.value.toLowerCase();
		if ((EFFORT_LEVELS as readonly string[]).includes(lower)) found.add(lower);
	}
	return found;
}

function toPiModel(
	id: string,
	name: string,
	thinkingMap: ThinkingLevelMap | undefined,
	contextWindow?: number,
): Model<typeof AGY_API> {
	return {
		id,
		name,
		api: AGY_API,
		provider: AGY_PROVIDER_ID,
		baseUrl: `acp://${AGY_PROVIDER_ID}`,
		reasoning: thinkingMap !== undefined,
		...(thinkingMap ? { thinkingLevelMap: thinkingMap } : {}),
		input: ["text", "image"],
		inputLimits: AGY_INPUT_LIMITS,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: contextWindow ?? defaultContextWindow(id),
		maxTokens: defaultMaxTokens(id),
	};
}

/** Converts an `agy acp` `session/new` config snapshot into Pi `Model` records. */
export function modelsFromSessionConfig(config: AcpSessionConfig, contextWindow?: number): Model<typeof AGY_API>[] {
	const choices = config.model?.choices ?? [];
	const variants = config.availableModelVariants;
	const defaultThoughtChoices = config.thoughtLevel?.choices;
	const activeModelId = config.model?.currentValue;
	return choices.map((choice) => {
		const supported = inferSupportedEfforts(choice.value, variants, defaultThoughtChoices, activeModelId);
		const thinkingMap = buildThinkingLevelMap(supported);
		return toPiModel(choice.value, choice.name, thinkingMap, contextWindow);
	});
}

const STANDARD_THINKING = buildThinkingLevelMap(new Set(["low", "medium", "high"]));
const EXTENDED_THINKING = buildThinkingLevelMap(new Set(["low", "medium", "high", "xhigh"]));

export const BASELINE_MODELS: readonly Model<typeof AGY_API>[] = [
	toPiModel("gemini-4-neon", "Gemini 4 Neon", EXTENDED_THINKING),
	toPiModel("gemini-4-carbon", "Gemini 4 Carbon", STANDARD_THINKING),
	toPiModel("gemini-helium", "Gemini Helium", EXTENDED_THINKING),
	toPiModel("gemini-4-hydrogen", "Gemini 4 Hydrogen", EXTENDED_THINKING),
	toPiModel("claude-opus-5-5", "Claude Opus 5.5", STANDARD_THINKING),
	toPiModel("claude-sonnet-5-5", "Claude Sonnet 5.5", STANDARD_THINKING),
];

const PROBE_LOCK_STALE_MS = 30_000;

function acquireProbeLock(lockPath: string | undefined): (() => void) | undefined {
	if (!lockPath) return () => {};
	const tryCreate = (): boolean => {
		try {
			mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
			const fd = openSync(lockPath, "wx", 0o600);
			closeSync(fd);
			return true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") return true;
			return false;
		}
	};
	if (!tryCreate()) {
		try {
			const ageMs = Date.now() - statSync(lockPath).mtimeMs;
			if (ageMs > PROBE_LOCK_STALE_MS) {
				unlinkSync(lockPath);
				if (!tryCreate()) return undefined;
			} else {
				return undefined;
			}
		} catch {
			return undefined;
		}
	}
	return () => {
		try {
			unlinkSync(lockPath);
		} catch {
			// Best effort cleanup.
		}
	};
}

export function createModelCatalog(
	contextWindow: number | undefined,
	checkAvailable: () => boolean,
	probe: (signal: AbortSignal) => Promise<AcpSessionConfig>,
	log: (message: string) => void,
	probeLockPath?: string,
) {
	const withContextWindow = (model: Model<typeof AGY_API>): Model<typeof AGY_API> => ({
		...model,
		contextWindow: contextWindow ?? defaultContextWindow(model.id),
		maxTokens: defaultMaxTokens(model.id),
	});
	let models = BASELINE_MODELS.map(withContextWindow);
	let defaultModelId: string | undefined = BASELINE_MODELS[0]?.id;

	const refreshModels = async (context: RefreshModelsContext): Promise<void> => {
		const storedModels = (context.stored?.models ?? []).filter(
			(m): m is Model<typeof AGY_API> => m.provider === AGY_PROVIDER_ID && m.api === AGY_API,
		);
		if (storedModels.length > 0) {
			await context.publish({
				update: () => {
					models = storedModels.map(withContextWindow);
					if (!models.some((m) => m.id === defaultModelId)) defaultModelId = models[0]?.id;
				},
			});
		}

		if (!context.allowNetwork || context.signal.aborted || !checkAvailable()) return;
		const checkedAt = context.stored?.checkedAt;
		if (
			storedModels.length > 0 &&
			!context.force &&
			typeof checkedAt === "number" &&
			Number.isFinite(checkedAt) &&
			Date.now() - checkedAt < MODEL_CACHE_TTL_MS
		) {
			return;
		}

		const releaseLock = acquireProbeLock(probeLockPath);
		if (!releaseLock) {
			log("model discovery skipped: another Pi process is probing models");
			return;
		}
		try {
			const probedConfig = await probe(context.signal);
			const discovered = modelsFromSessionConfig(probedConfig, contextWindow);
			const recommended = probedConfig.model?.currentValue;
			if (discovered.length > 0) {
				await context.publish({
					persist: { models: discovered, checkedAt: Date.now() },
					update: () => {
						models = discovered;
						defaultModelId =
							recommended && discovered.some((m) => m.id === recommended)
								? recommended
								: discovered[0]?.id;
					},
				});
			}
		} catch (error) {
			log(`model discovery failed: ${errorMessage(error)}`);
		} finally {
			releaseLock();
		}
	};

	return { getModels: () => models, getDefaultModelId: () => defaultModelId, refreshModels };
}

/**
 * Maps `agy acp` turn usage to Pi's `Usage` shape.
 *
 * When a single ACP `session/prompt` spans multiple internal tool-call steps,
 * `result.usage` is cumulative across all steps while `latestUsageUpdate.used`
 * reflects the actual final context window occupancy. Scaling `input`/`cacheRead`
 * proportionally to `latestUsageUpdate.used` preserves the exact cache-hit ratio
 * while preventing Pi's context-window meter and auto-compaction from over-counting.
 */
export function normalizeTurnUsage(
	model: Model<Api>,
	raw: AcpUsage | undefined,
	latestUsageUpdate: { used: number; size: number } | null,
	_stepCount?: number,
	options?: { capToContextWindow?: boolean; calculateCost?: typeof calculateCost },
): Usage {
	if (!raw) return zeroUsage();

	let input = Math.max(0, raw.inputTokens);
	let cacheRead = Math.max(0, raw.cachedReadTokens);
	let cacheWrite = Math.max(0, raw.cachedWriteTokens);
	const output = Math.max(0, raw.outputTokens);
	// Pi 1.11 requires Usage.reasoning <= Usage.output; omit when output is 0.
	const reasoning = raw.thoughtTokens > 0 && output > 0 ? Math.min(raw.thoughtTokens, output) : undefined;

	if (latestUsageUpdate && latestUsageUpdate.used > 0) {
		const rawPromptTotal = input + cacheRead + cacheWrite;
		// When usage_update reported pre-generation occupancy (used <= output on a short prompt
		// with a long reply), keep latestUsageUpdate.used as the prompt target instead of 0.
		const targetContext = latestUsageUpdate.used > output ? latestUsageUpdate.used - output : latestUsageUpdate.used;
		if (targetContext > 0 && rawPromptTotal > targetContext) {
			const ratio = targetContext / rawPromptTotal;
			input = Math.round(input * ratio);
			cacheRead = Math.round(cacheRead * ratio);
			cacheWrite = Math.round(cacheWrite * ratio);
		}
	}

	// On completed turns (`stopReason === "stop"`), Pi's Case-2 `isContextOverflow` checks
	// `usage.input + usage.cacheRead > model.contextWindow` and triggers spurious auto-compactions
	// if Agy's multi-step cumulative usage or larger server window exceeds Pi's configured contextWindow.
	if (options?.capToContextWindow && model.contextWindow > 0) {
		const promptOccupancy = input + cacheRead;
		if (promptOccupancy > model.contextWindow) {
			const ratio = model.contextWindow / promptOccupancy;
			input = Math.floor(input * ratio);
			cacheRead = Math.floor(cacheRead * ratio);
			cacheWrite = Math.floor(cacheWrite * ratio);
		}
	}

	const totalTokens = input + output + cacheRead + cacheWrite;
	const usage: Usage = {
		input,
		output,
		cacheRead,
		cacheWrite,
		...(reasoning !== undefined ? { reasoning } : {}),
		totalTokens,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	if (options?.calculateCost) usage.cost = options.calculateCost(model, usage);
	return usage;
}

function clampFallbackOrder(requested: ModelThinkingLevel | undefined): readonly string[] {
	if (!requested || requested === "off") return EFFORT_ASCENDING;
	if (requested === "minimal") return ["low", "medium", "high", "xhigh", "max", "none"];
	const idx = (EFFORT_DESCENDING as readonly string[]).indexOf(requested);
	if (idx >= 0) {
		return [...EFFORT_DESCENDING.slice(idx), ...EFFORT_DESCENDING.slice(0, idx).reverse()];
	}
	return ["medium", "high", "low", "xhigh", "max", "none"];
}

export function pickThoughtLevel(
	model: Model<Api>,
	thoughtConfig: AcpSessionConfig["thoughtLevel"],
	requested: ModelThinkingLevel | undefined,
): string | undefined {
	if (!thoughtConfig || thoughtConfig.choices.length === 0) return undefined;
	const available = new Set(thoughtConfig.choices.map((c) => c.value.toLowerCase()));
	const findExact = (level: string): string | undefined =>
		thoughtConfig.choices.find((c) => c.value.toLowerCase() === level.toLowerCase())?.value;

	const level = requested ?? "off";
	const mapped = model.thinkingLevelMap?.[level];
	if (typeof mapped === "string") {
		const match = findExact(mapped);
		if (match) return match;
	}
	const direct = findExact(level);
	if (direct) return direct;

	// Clamp downward from the requested level (e.g. xhigh/max -> high on 3-tier models);
	// only pick the lowest available effort when Pi requested `off` (`undefined`).
	for (const fallback of clampFallbackOrder(requested)) {
		if (available.has(fallback)) return findExact(fallback);
	}
	return undefined;
}

/**
 * Resolves the `model` config value `agy acp` expects for a Pi model.
 * Depending on account/CLI version, `agy` advertises either bare IDs with a
 * separate `thought_level` select or effort-suffixed IDs such as
 * `gemini-4-hydrogen-high`.
 */
export function resolveAgyModelValue(
	model: Model<Api>,
	reasoning: ModelThinkingLevel | undefined,
	choices: readonly AcpChoice[],
): { value: string; pinsEffort: boolean } | undefined {
	if (choices.some((c) => c.value === model.id)) {
		return { value: model.id, pinsEffort: false };
	}
	const mapped = model.thinkingLevelMap?.[reasoning ?? "off"];
	const candidates = [
		typeof mapped === "string" ? mapped : undefined,
		reasoning,
		...clampFallbackOrder(reasoning),
	].filter((level, index, all): level is string => typeof level === "string" && all.indexOf(level) === index);
	for (const level of candidates) {
		const suffixed = `${model.id}-${level}`;
		const match = choices.find((c) => c.value.toLowerCase() === suffixed.toLowerCase());
		if (match) return { value: match.value, pinsEffort: true };
	}
	return undefined;
}

export async function applySessionModelAndThinking(
	transport: AcpTransport,
	sessionId: string,
	model: Model<Api>,
	reasoning: ModelThinkingLevel | undefined,
	force: boolean,
	lastModelId: string | undefined,
	lastThoughtLevel: string | undefined,
	signal?: AbortSignal,
): Promise<{ modelId: string | undefined; thoughtLevel: string | undefined }> {
	let config = transport.sessionConfig(sessionId);
	let appliedModel = lastModelId;
	let appliedThought = lastThoughtLevel;
	let pinsEffort = false;

	const modelSelect = config?.model;
	if (modelSelect) {
		const resolved = resolveAgyModelValue(model, reasoning, modelSelect.choices);
		if (!resolved) {
			const offered = modelSelect.choices.map((c) => c.value).join(", ");
			throw new Error(`agy acp does not offer model '${model.id}'. Available: ${offered || "none"}.`);
		}
		pinsEffort = resolved.pinsEffort;
		if (force || modelSelect.currentValue !== resolved.value || appliedModel !== resolved.value) {
			if (modelSelect.configId) {
				config = await transport.setConfigOption(sessionId, modelSelect.configId, resolved.value, signal);
				appliedModel = resolved.value;
			} else if (transport.setModel) {
				config = await transport.setModel(sessionId, resolved.value, signal);
				appliedModel = resolved.value;
			}
		}
	}

	if (pinsEffort) {
		return { modelId: appliedModel, thoughtLevel: undefined };
	}

	const thoughtSelect = config?.thoughtLevel;
	const wantedThought = pickThoughtLevel(model, thoughtSelect, reasoning);
	if (
		thoughtSelect?.configId &&
		wantedThought !== undefined &&
		(force || thoughtSelect.currentValue !== wantedThought || appliedThought !== wantedThought)
	) {
		await transport.setConfigOption(sessionId, thoughtSelect.configId, wantedThought, signal);
		appliedThought = wantedThought;
	}

	return { modelId: appliedModel, thoughtLevel: appliedThought };
}
