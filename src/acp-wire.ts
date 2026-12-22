/**
 * ACP (Agent Client Protocol) v1 JSON-RPC 2.0 wire types and boundary parsers.
 */

export const ACP_PROTOCOL_VERSION = 1;
export const ACP_AUTH_REQUIRED = -32000;
export const RPC_METHOD_NOT_FOUND = -32601;
export const RPC_INVALID_PARAMS = -32602;
export const RPC_INTERNAL_ERROR = -32603;

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

const optionalString = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const optionalNumber = (value: unknown): number | undefined =>
	typeof value === "number" && Number.isFinite(value) ? value : undefined;

export interface AcpLocation {
	path: string;
	line?: number;
}

export interface AcpPermissionOption {
	optionId: string;
	name: string;
	kind: string;
	securityWarning?: string;
}

export interface AcpPermissionRequest {
	sessionId: string | undefined;
	toolCallId: string | undefined;
	title: string | undefined;
	kind: string | undefined;
	rawInput: unknown;
	locations?: AcpLocation[];
	autoReview?: boolean;
	options: AcpPermissionOption[];
}

function parseLocations(value: unknown): AcpLocation[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const locations = value.flatMap((item): AcpLocation[] => {
		if (!isRecord(item) || typeof item.path !== "string" || item.path.length === 0) return [];
		const line = optionalNumber(item.line);
		return [{ path: item.path, ...(line !== undefined ? { line } : {}) }];
	});
	return locations.length > 0 ? locations : undefined;
}

function parseAutoReview(record: Record<string, unknown>, toolCall: Record<string, unknown>): boolean | undefined {
	for (const holder of [record, toolCall]) {
		const meta = isRecord(holder._meta) ? holder._meta : undefined;
		const agy = isRecord(meta?.antigravity) ? meta.antigravity : undefined;
		if (typeof agy?.autoReview === "boolean") return agy.autoReview;
	}
	return undefined;
}

export function parsePermissionRequest(params: unknown): AcpPermissionRequest {
	const record = isRecord(params) ? params : {};
	const toolCall = isRecord(record.toolCall) ? record.toolCall : {};
	const rawOptions = Array.isArray(record.options) ? record.options : [];
	const options = rawOptions.flatMap((option): AcpPermissionOption[] => {
		if (!isRecord(option) || typeof option.optionId !== "string") return [];
		const meta = isRecord(option._meta) ? option._meta : undefined;
		const securityWarning = optionalString(meta?.["agy.security.warning"]);
		return [{
			optionId: option.optionId,
			name: optionalString(option.name) ?? option.optionId,
			kind: optionalString(option.kind) ?? "",
			...(securityWarning ? { securityWarning } : {}),
		}];
	});
	const locations = parseLocations(toolCall.locations);
	const autoReview = parseAutoReview(record, toolCall);
	return {
		sessionId: optionalString(record.sessionId),
		toolCallId: optionalString(toolCall.toolCallId),
		title: optionalString(toolCall.title),
		kind: optionalString(toolCall.kind),
		rawInput: toolCall.rawInput,
		...(locations ? { locations } : {}),
		...(autoReview !== undefined ? { autoReview } : {}),
		options,
	};
}

/** Answers `session/request_permission` with an explicit optionId, or the first option of the wanted kind, else cancels. */
export function permissionOutcome(params: unknown, decision: boolean | string): {
	outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" };
} {
	const options = isRecord(params) && Array.isArray(params.options) ? params.options : [];
	if (typeof decision === "string") {
		const exact = options.find((candidate: unknown) => isRecord(candidate) && candidate.optionId === decision);
		return isRecord(exact)
			? { outcome: { outcome: "selected", optionId: decision } }
			: { outcome: { outcome: "cancelled" } };
	}
	const wanted = decision ? "allow_once" : "reject_once";
	const option: unknown = options.find((candidate: unknown) =>
		isRecord(candidate) && candidate.kind === wanted && typeof candidate.optionId === "string");
	return isRecord(option) && typeof option.optionId === "string"
		? { outcome: { outcome: "selected", optionId: option.optionId } }
		: { outcome: { outcome: "cancelled" } };
}

function oneOf<T extends string>(allowed: readonly T[], value: unknown): T | undefined {
	return allowed.includes(value as T) ? (value as T) : undefined;
}

// --- Elicitation ------------------------------------------------------------

export type AcpElicitationAction = "accept" | "decline" | "cancel";

export interface AcpElicitationRequest {
	sessionId: string | undefined;
	toolCallId: string | undefined;
	requestId: number | string | undefined;
	mode: string | undefined;
	message: string | undefined;
	requestedSchema: unknown;
	url: string | undefined;
	elicitationId: string | undefined;
}

export interface AcpElicitationResponse {
	action: AcpElicitationAction;
	content?: Record<string, unknown>;
}

export function parseElicitationRequest(params: unknown): AcpElicitationRequest {
	const record = isRecord(params) ? params : {};
	const requestId = typeof record.requestId === "number" || typeof record.requestId === "string"
		? record.requestId
		: undefined;
	return {
		sessionId: optionalString(record.sessionId),
		toolCallId: optionalString(record.toolCallId),
		requestId,
		mode: optionalString(record.mode),
		message: optionalString(record.message),
		requestedSchema: record.requestedSchema,
		url: optionalString(record.url),
		elicitationId: optionalString(record.elicitationId),
	};
}

export function elicitationOutcome(response: AcpElicitationResponse | null | undefined): AcpElicitationResponse {
	const action = oneOf(["accept", "decline", "cancel"] as const, response?.action) ?? "cancel";
	if (action === "accept" && isRecord(response?.content)) return { action, content: response.content };
	return { action };
}

// --- JSON-RPC 2.0 envelopes -------------------------------------------------

export type RpcId = number | string;

export interface RpcError {
	code: number;
	message: string;
}

export type RpcIncoming =
	| { kind: "response"; id: RpcId; outcome: { ok: true; result: unknown } | { ok: false; error: RpcError } }
	| { kind: "request"; id: RpcId; method: string; params: unknown }
	| { kind: "notification"; method: string; params: unknown };

const isRpcId = (value: unknown): value is RpcId => typeof value === "number" || typeof value === "string";

export function parseRpcMessage(value: unknown): RpcIncoming | null {
	if (!isRecord(value)) return null;
	const { id, method } = value;
	if (typeof method === "string") {
		return isRpcId(id)
			? { kind: "request", id, method, params: value.params }
			: { kind: "notification", method, params: value.params };
	}
	if (!isRpcId(id)) return null;
	if (isRecord(value.error)) {
		return {
			kind: "response",
			id,
			outcome: {
				ok: false,
				error: {
					code: typeof value.error.code === "number" ? value.error.code : RPC_INTERNAL_ERROR,
					message: optionalString(value.error.message) ?? "Unknown ACP error",
				},
			},
		};
	}
	return "result" in value ? { kind: "response", id, outcome: { ok: true, result: value.result } } : null;
}

// --- Prompt blocks ----------------------------------------------------------

export type AcpPromptBlock =
	| { type: "text"; text: string }
	| { type: "image"; data: string; mimeType: string }
	| { type: "audio"; data: string; mimeType: string }
	| { type: "resource_link"; uri: string; name?: string; mimeType?: string }
	| { type: "resource"; resource: { uri: string; text?: string; blob?: string; mimeType?: string } };

// --- session/update ---------------------------------------------------------

export interface AcpAvailableCommand {
	name: string;
	description: string | undefined;
}

export interface AcpPlanEntry {
	content: string;
	status: string;
	priority?: string;
}

export type AcpSessionUpdate =
	| { type: "agent_message_chunk"; text: string; messageId?: string; timestamp?: number }
	| { type: "agent_thought_chunk"; text: string; messageId?: string; timestamp?: number }
	| { type: "user_message_chunk"; text: string; messageId?: string; timestamp?: number }
	| { type: "usage_update"; used: number; size: number; turnUsage?: AcpUsage }
	| {
			type: "tool_call" | "tool_call_update";
			toolCallId: string;
			name?: string;
			title: string | undefined;
			kind?: string | undefined;
			status: string | undefined;
			rawInput?: unknown;
			rawOutput: unknown;
			content: unknown;
			locations?: AcpLocation[];
	  }
	| { type: "plan"; entries: AcpPlanEntry[] }
	| { type: "session_info_update"; title: string | undefined; updatedAt: string | undefined }
	| { type: "available_commands_update"; commands: AcpAvailableCommand[] };

const updateOf = (params: unknown): Record<string, unknown> | undefined =>
	isRecord(params) && isRecord(params.update) ? params.update : undefined;

function extractMessageId(record: Record<string, unknown>, parent?: Record<string, unknown>): string | undefined {
	const direct = optionalString(record.messageId);
	if (direct) return direct;
	for (const holder of [record, parent]) {
		if (!holder) continue;
		const meta = isRecord(holder._meta) ? holder._meta : undefined;
		const agy = isRecord(meta?.antigravity) ? meta.antigravity : undefined;
		const fromMeta = optionalString(meta?.messageId) ?? optionalString(agy?.messageId);
		if (fromMeta) return fromMeta;
	}
	return undefined;
}

function extractTurnUsage(record: Record<string, unknown>, parent?: Record<string, unknown>): AcpUsage | undefined {
	for (const holder of [record, parent]) {
		if (!holder) continue;
		const meta = isRecord(holder._meta) ? holder._meta : undefined;
		const agy = isRecord(meta?.antigravity) ? meta.antigravity : undefined;
		const parsed = parseUsage(agy?.turnUsage);
		if (parsed) return parsed;
	}
	return undefined;
}

function contentBlockText(block: unknown): string {
	return isRecord(block) && block.type === "text" ? (optionalString(block.text) ?? "") : "";
}

function extractMetaTimestamp(record: Record<string, unknown>, parent?: Record<string, unknown>): number | undefined {
	for (const holder of [record, parent]) {
		if (!holder) continue;
		const meta = isRecord(holder._meta) ? holder._meta : undefined;
		const agy = isRecord(meta?.antigravity) ? meta.antigravity : undefined;
		for (const candidate of [meta?.timestamp, agy?.timestamp, holder.timestamp]) {
			if (typeof candidate === "number" && Number.isFinite(candidate) && candidate > 0) {
				return candidate < 1e12 ? Math.round(candidate * 1000) : Math.round(candidate);
			}
			if (typeof candidate === "string" && candidate.trim()) {
				const parsed = Date.parse(candidate);
				if (Number.isFinite(parsed) && parsed > 0) return parsed;
			}
		}
	}
	return undefined;
}

export function parseSessionUpdate(params: unknown): AcpSessionUpdate | null {
	const update = updateOf(params);
	const parent = isRecord(params) ? params : undefined;
	switch (update?.sessionUpdate) {
		case "agent_message_chunk":
		case "agent_thought_chunk":
		case "user_message_chunk": {
			const messageId = extractMessageId(update, parent);
			const timestamp = extractMetaTimestamp(update, parent);
			return {
				type: update.sessionUpdate,
				text: contentBlockText(update.content),
				...(messageId ? { messageId } : {}),
				...(timestamp !== undefined ? { timestamp } : {}),
			};
		}
		case "usage_update": {
			const used = optionalNumber(update.used);
			const size = optionalNumber(update.size);
			if (used === undefined || size === undefined) return null;
			const turnUsage = extractTurnUsage(update, parent);
			return { type: "usage_update", used, size, ...(turnUsage ? { turnUsage } : {}) };
		}
		case "tool_call":
		case "tool_call_update": {
			if (typeof update.toolCallId !== "string") return null;
			const name = optionalString(update.name);
			const locations = parseLocations(update.locations);
			return {
				type: update.sessionUpdate,
				toolCallId: update.toolCallId,
				...(name ? { name } : {}),
				title: optionalString(update.title),
				kind: optionalString(update.kind),
				status: optionalString(update.status),
				rawInput: update.rawInput,
				rawOutput: update.rawOutput,
				content: update.content,
				...(locations ? { locations } : {}),
			};
		}
		case "plan": {
			const rawEntries = Array.isArray(update.entries) ? update.entries : [];
			const entries = rawEntries.flatMap((entry): AcpPlanEntry[] => {
				if (!isRecord(entry)) return [];
				const content = optionalString(entry.content);
				if (!content) return [];
				const status = optionalString(entry.status) ?? "pending";
				const priority = optionalString(entry.priority);
				return [{ content, status, ...(priority ? { priority } : {}) }];
			});
			return { type: "plan", entries };
		}
		case "session_info_update":
			return {
				type: "session_info_update",
				title: optionalString(update.title),
				updatedAt: optionalString(update.updatedAt),
			};
		case "available_commands_update": {
			const raw = Array.isArray(update.availableCommands) ? update.availableCommands : [];
			const commands = raw.flatMap((entry): AcpAvailableCommand[] => {
				if (!isRecord(entry)) return [];
				const name = optionalString(entry.name);
				return name ? [{ name, description: optionalString(entry.description) }] : [];
			});
			return { type: "available_commands_update", commands };
		}
		default:
			return null;
	}
}

// --- initialize -------------------------------------------------------------

export interface AcpAuthMethod {
	id: string;
	name: string;
	description: string | undefined;
}

export interface AcpAgentInfo {
	protocolVersion: number;
	name: string;
	version: string;
	authMethods: AcpAuthMethod[];
	supportsResume: boolean;
	supportsClose: boolean;
	supportsFork?: boolean;
	supportsList?: boolean;
	supportsLoad?: boolean;
	supportsAdditionalDirectories?: boolean;
	supportsSystemPromptAppend: boolean;
	supportsLogout?: boolean;
	supportsPromptImage?: boolean;
	supportsPromptAudio?: boolean;
	supportsEmbeddedContext?: boolean;
}

function parseAuthMethods(value: unknown): AcpAuthMethod[] {
	if (!Array.isArray(value)) return [];
	return value.flatMap((method): AcpAuthMethod[] =>
		isRecord(method) && typeof method.id === "string"
			? [{ id: method.id, name: optionalString(method.name) ?? method.id, description: optionalString(method.description) }]
			: [],
	);
}

export function parseInitializeResult(result: unknown): AcpAgentInfo {
	const record = isRecord(result) ? result : {};
	const info = isRecord(record.agentInfo) ? record.agentInfo : {};
	const caps = isRecord(record.agentCapabilities) ? record.agentCapabilities : {};
	const sessionCaps = {
		...(isRecord(caps.session_capabilities) ? caps.session_capabilities : {}),
		...(isRecord(caps.sessionCapabilities) ? caps.sessionCapabilities : {}),
	};
	const meta = isRecord(caps._meta) ? caps._meta : {};
	const agyMeta = isRecord(meta.antigravity) ? meta.antigravity : {};
	const sysPromptMeta = isRecord(agyMeta.systemPrompt) ? agyMeta.systemPrompt : {};
	const promptCaps = {
		...(isRecord(caps.prompt_capabilities) ? caps.prompt_capabilities : {}),
		...(isRecord(caps.promptCapabilities) ? caps.promptCapabilities : {}),
	};
	const authCaps = {
		...(isRecord(caps.auth) ? caps.auth : {}),
		...(isRecord(record.auth) ? record.auth : {}),
	};
	const supportsLogout = "logout" in authCaps;
	return {
		protocolVersion: typeof record.protocolVersion === "number" ? record.protocolVersion : ACP_PROTOCOL_VERSION,
		name: optionalString(info.name) ?? "agy-acp",
		version: optionalString(info.version) ?? "0.0.0",
		authMethods: parseAuthMethods(record.authMethods),
		supportsResume: "resume" in sessionCaps,
		supportsClose: "close" in sessionCaps,
		supportsFork: "fork" in sessionCaps,
		supportsList: "list" in sessionCaps,
		supportsLoad: "load" in sessionCaps || caps.loadSession === true || caps.load_session === true,
		supportsAdditionalDirectories:
			"additionalDirectories" in sessionCaps || "additional_directories" in sessionCaps,
		supportsSystemPromptAppend: sysPromptMeta.append === true,
		...(supportsLogout ? { supportsLogout: true } : {}),
		...(promptCaps.image === true ? { supportsPromptImage: true } : {}),
		...(promptCaps.audio === true ? { supportsPromptAudio: true } : {}),
		...(promptCaps.embeddedContext === true ? { supportsEmbeddedContext: true } : {}),
	};
}

// --- Session configuration (models, thought_level, flattened variants) ------

export interface AcpChoice {
	value: string;
	name: string;
	description: string | undefined;
}

export interface AcpSelect {
	configId: string | null;
	currentValue: string | undefined;
	choices: AcpChoice[];
}

export interface AcpTierInfo {
	id?: string;
	name?: string;
}

export interface AcpSessionConfig {
	model: AcpSelect | undefined;
	thoughtLevel: AcpSelect | undefined;
	mode?: AcpSelect | undefined;
	/** Raw flattened `models.availableModels` entries (e.g. `gemini-4-neon-xhigh`) for per-model thinking discovery. */
	availableModelVariants: AcpChoice[];
	/** Account tier advertised in `_meta.antigravity.tier` (e.g. `{ name: "Google AI Ultra", id: "g1-ultra-lite-tier" }`). */
	tier?: AcpTierInfo;
}

function parseTierInfo(result: Record<string, unknown>): AcpTierInfo | undefined {
	const meta = isRecord(result._meta) ? result._meta : undefined;
	const agy = isRecord(meta?.antigravity) ? meta.antigravity : undefined;
	const tier = isRecord(agy?.tier) ? agy.tier : undefined;
	if (!tier) return undefined;
	const id = optionalString(tier.id);
	const name = optionalString(tier.name);
	if (!id && !name) return undefined;
	return { ...(id ? { id } : {}), ...(name ? { name } : {}) };
}

const emptySessionConfig = (): AcpSessionConfig => ({
	model: undefined,
	thoughtLevel: undefined,
	mode: undefined,
	availableModelVariants: [],
});

function parseChoice(record: Record<string, unknown>, value: string): AcpChoice {
	return { value, name: optionalString(record.name) ?? value, description: optionalString(record.description) };
}

function parseChoices(value: unknown): AcpChoice[] {
	if (!Array.isArray(value)) return [];
	return value.flatMap((item): AcpChoice[] => {
		if (!isRecord(item)) return [];
		if (Array.isArray(item.options)) return parseChoices(item.options);
		if (typeof item.value !== "string") return [];
		return [parseChoice(item, item.value)];
	});
}

function findSelect(configOptions: unknown, category: string): AcpSelect | undefined {
	if (!Array.isArray(configOptions)) return undefined;
	const option: unknown = configOptions.find(
		(candidate) => isRecord(candidate) && candidate.category === category && candidate.type === "select",
	);
	if (!isRecord(option) || typeof option.id !== "string") return undefined;
	return {
		configId: option.id,
		currentValue: optionalString(option.currentValue),
		choices: parseChoices(option.options),
	};
}

function parseLegacyModels(value: unknown): AcpSelect | undefined {
	if (!isRecord(value) || !Array.isArray(value.availableModels)) return undefined;
	const choices = value.availableModels.flatMap((model): AcpChoice[] =>
		isRecord(model) && typeof model.modelId === "string" ? [parseChoice(model, model.modelId)] : [],
	);
	return { configId: null, currentValue: optionalString(value.currentModelId), choices };
}

function parseLegacyModes(value: unknown): AcpSelect | undefined {
	if (!isRecord(value) || !Array.isArray(value.availableModes)) return undefined;
	const choices = value.availableModes.flatMap((mode): AcpChoice[] =>
		isRecord(mode) && typeof mode.id === "string" ? [parseChoice(mode, mode.id)] : [],
	);
	return { configId: null, currentValue: optionalString(value.currentModeId), choices };
}

export function parseSessionConfig(result: unknown, previous: AcpSessionConfig = emptySessionConfig()): AcpSessionConfig {
	if (!isRecord(result)) return previous;
	const hasConfigOptions = Array.isArray(result.configOptions);
	const legacy = parseLegacyModels(result.models);
	const legacyModes = parseLegacyModes(result.modes);
	const keptModel = !hasConfigOptions || previous.model?.configId === null ? previous.model : undefined;
	const keptMode = !hasConfigOptions || previous.mode?.configId === null ? previous.mode : undefined;
	const tier = parseTierInfo(result) ?? previous.tier;
	return {
		model: findSelect(result.configOptions, "model") ?? legacy ?? keptModel,
		thoughtLevel: hasConfigOptions ? findSelect(result.configOptions, "thought_level") : previous.thoughtLevel,
		mode: findSelect(result.configOptions, "mode") ?? legacyModes ?? keptMode,
		availableModelVariants: legacy ? legacy.choices : previous.availableModelVariants,
		...(tier ? { tier } : {}),
	};
}

export function parseConfigOptionUpdate(params: unknown, previous: AcpSessionConfig): AcpSessionConfig | null {
	const update = updateOf(params);
	if (update?.sessionUpdate === "current_mode_update" && typeof update.currentModeId === "string") {
		const mode = previous.mode ?? { configId: null, currentValue: undefined, choices: [] };
		return { ...previous, mode: { ...mode, currentValue: update.currentModeId } };
	}
	return update?.sessionUpdate === "config_option_update" ? parseSessionConfig(update, previous) : null;
}

function parseSessionIdResult(
	result: unknown,
	method: string,
): { sessionId: string; config: AcpSessionConfig } {
	if (!isRecord(result) || typeof result.sessionId !== "string" || result.sessionId.length === 0) {
		throw new Error(`${method} did not return a sessionId`);
	}
	return { sessionId: result.sessionId, config: parseSessionConfig(result) };
}

export function parseNewSessionResult(result: unknown): { sessionId: string; config: AcpSessionConfig } {
	return parseSessionIdResult(result, "session/new");
}

export function parseForkSessionResult(result: unknown): { sessionId: string; config: AcpSessionConfig } {
	return parseSessionIdResult(result, "session/fork");
}

export interface AcpSessionSummary {
	sessionId: string;
	cwd?: string;
	title?: string;
	updatedAt?: string;
}

export function parseListSessionsPage(result: unknown): { sessions: AcpSessionSummary[]; nextCursor?: string } {
	const rawSessions = Array.isArray(result)
		? result
		: isRecord(result) && Array.isArray(result.sessions)
			? result.sessions
			: [];
	const sessions = rawSessions.flatMap((item): AcpSessionSummary[] => {
		if (!isRecord(item) || typeof item.sessionId !== "string" || item.sessionId.length === 0) return [];
		const summary: AcpSessionSummary = { sessionId: item.sessionId };
		const cwd = optionalString(item.cwd);
		const title = optionalString(item.title);
		const updatedAt = optionalString(item.updatedAt);
		if (cwd !== undefined) summary.cwd = cwd;
		if (title !== undefined) summary.title = title;
		if (updatedAt !== undefined) summary.updatedAt = updatedAt;
		return [summary];
	});
	const nextCursor = isRecord(result) ? optionalString(result.nextCursor) : undefined;
	return { sessions, ...(nextCursor ? { nextCursor } : {}) };
}

export function parseListSessionsResult(result: unknown): AcpSessionSummary[] {
	return parseListSessionsPage(result).sessions;
}

// --- session/prompt result & usage ------------------------------------------

const STOP_REASONS = ["end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled"] as const;
export type AcpStopReason = (typeof STOP_REASONS)[number];

export interface AcpUsage {
	inputTokens: number;
	outputTokens: number;
	cachedReadTokens: number;
	cachedWriteTokens: number;
	thoughtTokens: number;
	totalTokens: number;
}

export interface AcpPromptResult {
	stopReason: AcpStopReason;
	usage: AcpUsage | undefined;
	/** Step-keyed Agy message ID (when advertised) usable as a `session/fork` fork point. */
	messageId?: string;
	/** Per-turn usage from `_meta.antigravity.turnUsage` when present. */
	turnUsage?: AcpUsage;
}

function parseUsage(value: unknown): AcpUsage | undefined {
	if (!isRecord(value)) return undefined;
	const inputTokens = optionalNumber(value.inputTokens);
	const outputTokens = optionalNumber(value.outputTokens);
	const totalTokens = optionalNumber(value.totalTokens);
	if (inputTokens === undefined && outputTokens === undefined && totalTokens === undefined) return undefined;
	const cachedReadTokens = optionalNumber(value.cachedReadTokens) ?? optionalNumber(value.cachedTokens) ?? 0;
	const cachedWriteTokens = optionalNumber(value.cachedWriteTokens) ?? 0;
	const thoughtTokens = optionalNumber(value.thoughtTokens) ?? 0;
	const input = inputTokens ?? 0;
	const output = outputTokens ?? 0;
	return {
		inputTokens: input,
		outputTokens: output,
		cachedReadTokens,
		cachedWriteTokens,
		thoughtTokens,
		totalTokens: totalTokens ?? input + output + cachedReadTokens + cachedWriteTokens,
	};
}

export function parsePromptResult(result: unknown): AcpPromptResult {
	const record = isRecord(result) ? result : {};
	const messageId = extractMessageId(record);
	const turnUsage = extractTurnUsage(record);
	return {
		stopReason: oneOf(STOP_REASONS, record.stopReason) ?? "end_turn",
		usage: parseUsage(record.usage),
		...(messageId ? { messageId } : {}),
		...(turnUsage ? { turnUsage } : {}),
	};
}
