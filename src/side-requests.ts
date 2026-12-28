import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	type Model,
	type SimpleStreamOptions,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { AsyncLocalStorage } from "node:async_hooks";
import { AGY_API, AGY_PROVIDER_ID } from "./models.ts";
import type { SessionManager } from "./session-manager.ts";
import { createMessageWriter, errorMessage, newAssistantMessage } from "./stream-writer.ts";

export interface ResolvedSideModel {
	model: Model<Api>;
	/** True when the resolved model is a Pi virtual/router model that could dynamically route back into Agy. */
	isVirtual?: boolean;
}

export interface SideRequestOptions {
	/** Configured `"<provider>/<modelId>"` from `agy-native.json` (`sideRequestModel`). */
	sideRequestModel?: string;
	/** Whether the adapter has bound its Pi session and can use its registry. */
	isSessionInitialized?: () => boolean;
	/** Resolves `"<provider>/<modelId>"` against Pi's model registry. */
	resolveModel?: (provider: string, modelId: string) => ResolvedSideModel | undefined;
	/** Executes the delegated request through Pi's own model/provider stack (preserving that provider's auth/OAuth/API key). */
	streamDelegated?: (
		targetModel: Model<Api>,
		context: TranscriptContext,
		options?: SimpleStreamOptions,
	) => AssistantMessageEventStream | Promise<AssistantMessageEventStream>;
}

const REFUSAL_MESSAGE =
	'Antigravity does not serve stateless side requests (summaries, titles, handoffs). Configure "sideRequestModel": "<provider>/<modelId>" in ~/.pi/agent/agy-native.json to delegate them to a non-Antigravity model.';
const SESSION_NOT_INITIALIZED = "The Antigravity adapter's Pi session is not initialized; retry after session startup.";
const REENTRY_MESSAGE = "Delegated side request re-entry detected: refusing a recursive side request.";
const ABORTED = Symbol("side-request-aborted");

const inFlightContexts = new WeakSet<TranscriptContext>();
const delegationScope = new AsyncLocalStorage<true>();

export function isSideRequestReentry(context: TranscriptContext): boolean {
	return inFlightContexts.has(context) || delegationScope.getStore() === true;
}

export function resolveSideRequestModel(
	sideRequestModel: string,
	resolveModel: NonNullable<SideRequestOptions["resolveModel"]>,
): { model: Model<Api> } | { reason: "agy" | "invalid" | "lookup-failed" | "unknown" | "virtual"; message: string } {
	const slash = sideRequestModel.indexOf("/");
	const provider = slash < 0 ? "" : sideRequestModel.slice(0, slash).trim();
	const modelId = sideRequestModel.slice(slash + 1).trim();
	if (!provider || !modelId) {
		return { reason: "invalid", message: 'Invalid sideRequestModel: expected "<provider>/<modelId>".' };
	}
	if (provider.toLowerCase() === AGY_PROVIDER_ID) {
		return {
			reason: "agy",
			message: `sideRequestModel targets Antigravity (${AGY_PROVIDER_ID}); configure a direct non-Antigravity model.`,
		};
	}

	let resolved: ResolvedSideModel | undefined;
	try {
		resolved = resolveModel(provider, modelId);
	} catch {
		return { reason: "lookup-failed", message: `Failed to resolve sideRequestModel "${sideRequestModel}" in Pi's model registry.` };
	}
	if (!resolved) {
		return { reason: "unknown", message: `sideRequestModel "${sideRequestModel}" is not configured in Pi's model registry.` };
	}
	const { model } = resolved;
	// Pi 1.10 dist/core/virtual-models.js identifies virtual models by API tag.
	if (resolved.isVirtual === true || model.api === "pi-virtual") {
		return {
			reason: "virtual",
			message: `sideRequestModel "${sideRequestModel}" resolves to a virtual model that could route back into Antigravity. Configure a direct non-Antigravity model.`,
		};
	}
	if (model.provider.toLowerCase() === AGY_PROVIDER_ID || String(model.api).toLowerCase() === AGY_API) {
		return {
			reason: "agy",
			message: `sideRequestModel "${sideRequestModel}" resolves to Antigravity (${AGY_PROVIDER_ID}); configure a direct non-Antigravity model.`,
		};
	}
	return { model };
}

type StreamFailer = (reason: "error" | "aborted", text: string, partial?: AssistantMessage) => void;

function delegatedStreamOptions(
	options: SimpleStreamOptions | undefined,
	targetModel: Model<Api>,
): SimpleStreamOptions | undefined {
	if (!options) return undefined;
	const delegated: SimpleStreamOptions = { ...options };
	delete delegated.apiKey;
	delete delegated.headers;
	delete delegated.env;
	if (delegated.maxTokens !== undefined && targetModel.maxTokens > 0) {
		delegated.maxTokens = Math.min(delegated.maxTokens, targetModel.maxTokens);
	}
	if (!targetModel.reasoning) {
		delete delegated.reasoning;
		delete delegated.thinkingBudgets;
	}
	return delegated;
}

function abortWatcher(signal: AbortSignal | undefined) {
	let onAbort: (() => void) | undefined;
	const promise = new Promise<typeof ABORTED>((resolve) => {
		if (!signal) return;
		if (signal.aborted) {
			resolve(ABORTED);
			return;
		}
		onAbort = () => resolve(ABORTED);
		signal.addEventListener("abort", onAbort, { once: true });
	});
	return {
		promise,
		dispose: () => {
			if (signal && onAbort) signal.removeEventListener("abort", onAbort);
		},
	};
}

type AbortWatcher = ReturnType<typeof abortWatcher>;

async function forwardDelegatedStream(
	delegated: AssistantMessageEventStream,
	stream: AssistantMessageEventStream,
	fail: StreamFailer,
	signal: AbortSignal | undefined,
	watcher: AbortWatcher,
): Promise<void> {
	const iterator = delegated[Symbol.asyncIterator]();
	let lastPartial: AssistantMessage | undefined;
	try {
		while (true) {
			const outcome = await Promise.race([iterator.next(), watcher.promise]);
			if (outcome === ABORTED) {
				delegated.end();
				fail("aborted", "Request was aborted", lastPartial);
				return;
			}
			if (outcome.done) {
				if (signal?.aborted) fail("aborted", "Request was aborted", lastPartial);
				else fail("error", "Delegated side request ended without a response.", lastPartial);
				return;
			}
			const event = outcome.value;
			if ("partial" in event) lastPartial = event.partial;
			stream.push(event);
			if (event.type === "done" || event.type === "error") {
				stream.end();
				return;
			}
		}
	} catch (error) {
		if (signal?.aborted) fail("aborted", "Request was aborted", lastPartial);
		else fail("error", errorMessage(error), lastPartial);
	}
}

/**
 * Stateless Pi requests outside the conversation (summaries, titles, handoffs)
 * never run on Agy. They are either refused or delegated to a configured
 * non-Antigravity model through Pi's own provider stack.
 */
export async function runSideRequest(
	_sessions: SessionManager,
	log: (message: string) => void,
	stream: AssistantMessageEventStream,
	model: Model<Api>,
	context: TranscriptContext,
	streamOptions?: SimpleStreamOptions,
	sideRequestOptions?: SideRequestOptions,
): Promise<void> {
	const signal = streamOptions?.signal;
	const message = newAssistantMessage(model);
	const writer = createMessageWriter(stream, message);
	const fail: StreamFailer = (reason, text, partial) => {
		if (partial) {
			partial.stopReason = reason;
			partial.errorMessage = text;
			stream.push({ type: "error", reason, error: partial });
			stream.end(partial);
			return;
		}
		writer.fail(reason, text);
	};

	if (isSideRequestReentry(context)) {
		fail("error", REENTRY_MESSAGE);
		return;
	}

	if (sideRequestOptions?.isSessionInitialized?.() === false) {
		fail("error", SESSION_NOT_INITIALIZED);
		return;
	}
	const sideRequestModel = sideRequestOptions?.sideRequestModel?.trim();
	const resolveModel = sideRequestOptions?.resolveModel;
	const streamDelegated = sideRequestOptions?.streamDelegated;
	if (!sideRequestModel || !resolveModel || !streamDelegated) {
		fail("error", REFUSAL_MESSAGE);
		return;
	}

	const resolved = resolveSideRequestModel(sideRequestModel, resolveModel);
	if ("reason" in resolved) {
		fail("error", resolved.message);
		return;
	}
	const targetModel = resolved.model;

	if (signal?.aborted) {
		fail("aborted", "Request was aborted");
		return;
	}

	const delegatedOptions = delegatedStreamOptions(streamOptions, targetModel);
	inFlightContexts.add(context);
	try {
		await delegationScope.run(true, async () => {
			const watcher = abortWatcher(signal);
			try {
				log(`side request delegated to ${targetModel.provider}/${targetModel.id}`);
				let delegated: AssistantMessageEventStream;
				try {
					const pending = streamDelegated(targetModel, context, delegatedOptions);
					const outcome = await Promise.race([Promise.resolve(pending), watcher.promise]);
					if (outcome === ABORTED) {
						fail("aborted", "Request was aborted");
						return;
					}
					delegated = outcome;
				} catch (error) {
					if (signal?.aborted) fail("aborted", "Request was aborted");
					else fail("error", errorMessage(error));
					return;
				}
				await forwardDelegatedStream(delegated, stream, fail, signal, watcher);
			} finally {
				watcher.dispose();
			}
		});
	} finally {
		inFlightContexts.delete(context);
	}
}
