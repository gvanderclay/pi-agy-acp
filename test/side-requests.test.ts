import assert from "node:assert/strict";
import { test } from "node:test";
import {
	createAssistantMessageEventStream,
	createInitialSystemMessage,
	isRetryableAssistantError,
	type Api,
	type AssistantMessage,
	type AssistantMessageEvent,
	type AssistantMessageEventStream,
	type Model,
	type SimpleStreamOptions,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { AGY_API, AGY_PROVIDER_ID, BASELINE_MODELS } from "../src/models.ts";
import { createAgyNativeProvider } from "../src/provider.ts";
import type { SessionManager } from "../src/session-manager.ts";
import { runSideRequest, type ResolvedSideModel, type SideRequestOptions } from "../src/side-requests.ts";
import { zeroUsage } from "../src/stream-writer.ts";

const agyModel: Model<Api> = BASELINE_MODELS.find((model) => model.id === "gemini-4-neon")!;

const targetModel: Model<Api> = {
	id: "gpt-4o-mini",
	name: "GPT-4o mini",
	api: "openai-completions",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 4_096,
};

const REFUSAL_MESSAGE =
	'Antigravity does not serve stateless side requests (summaries, titles, handoffs). Configure "sideRequestModel": "<provider>/<modelId>" in ~/.pi/agent/agy-native.json to delegate them to a non-Antigravity model.';

function makeContext(): TranscriptContext {
	return {
		messages: [
			createInitialSystemMessage("Summarize the conversation.", [])!,
			{ role: "user", content: "<conversation>hello</conversation>", timestamp: 5 },
		],
	} as TranscriptContext;
}

function mockSessions() {
	const calls: string[] = [];
	const sessions = {
		withTemporarySession: () => {
			calls.push("withTemporarySession");
			throw new Error("side requests must never open an Agy session");
		},
	} as unknown as SessionManager;
	return { sessions, calls };
}

async function run(
	context: TranscriptContext,
	streamOptions?: SimpleStreamOptions,
	sideRequestOptions?: SideRequestOptions,
) {
	const { sessions, calls } = mockSessions();
	const stream = createAssistantMessageEventStream();
	const logs: string[] = [];
	await runSideRequest(
		sessions,
		(message) => logs.push(message),
		stream,
		agyModel,
		context,
		streamOptions,
		sideRequestOptions,
	);
	const events: AssistantMessageEvent[] = [];
	for await (const event of stream) events.push(event);
	const result = await stream.result();
	return { stream, events, result, logs, sessionCalls: calls };
}

function delegatedTextStream(model: Model<Api>, text: string): AssistantMessageEventStream {
	const stream = createAssistantMessageEventStream();
	const message: AssistantMessage = {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: zeroUsage(),
		stopReason: "pending",
		timestamp: Date.now(),
	};
	stream.push({ type: "start", partial: message });
	const block = { type: "text" as const, text: "" };
	message.content.push(block);
	stream.push({ type: "text_start", contentIndex: 0, partial: message });
	block.text += text;
	stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: message });
	stream.push({ type: "text_end", contentIndex: 0, content: text, partial: message });
	message.stopReason = "stop";
	stream.push({ type: "done", reason: "stop", message });
	stream.end(message);
	return stream;
}

const textOf = (message: AssistantMessage) =>
	message.content.map((part) => (part.type === "text" ? part.text : "")).join("");

test("refuses stateless side requests when sideRequestModel or delegation hooks are missing", async () => {
	const context = makeContext();
	const variants: (SideRequestOptions | undefined)[] = [
		undefined,
		{},
		{
			sideRequestModel: "openai/gpt-4o-mini",
			resolveModel: () => ({ model: targetModel }),
		},
		{
			sideRequestModel: "openai/gpt-4o-mini",
			streamDelegated: () => delegatedTextStream(targetModel, "unused"),
		},
	];
	for (const options of variants) {
		const { result, events, sessionCalls } = await run(context, undefined, options);
		assert.equal(result.stopReason, "error");
		assert.equal(result.errorMessage, REFUSAL_MESSAGE);
		assert.equal(isRetryableAssistantError(result), false);
		assert.deepEqual(sessionCalls, []);
		assert.deepEqual(events.map((event) => event.type), ["error"]);
	}
});

test("refuses sideRequestModel values that target agy-native, case-insensitively", async () => {
	const context = makeContext();
	for (const configured of ["agy-native/gemini-4-neon", " Agy-Native/gemini-4-neon ", "AGY-NATIVE/claude-sonnet-5-5"]) {
		let resolveCalls = 0;
		let delegatedCalls = 0;
		const { result, sessionCalls } = await run(context, undefined, {
			sideRequestModel: configured,
			resolveModel: () => {
				resolveCalls++;
				return { model: targetModel };
			},
			streamDelegated: () => {
				delegatedCalls++;
				return delegatedTextStream(targetModel, "unused");
			},
		});
		assert.equal(result.stopReason, "error");
		assert.match(result.errorMessage ?? "", /Antigravity|agy-native/i);
		assert.equal(resolveCalls, 0);
		assert.equal(delegatedCalls, 0);
		assert.deepEqual(sessionCalls, []);
	}
});

test("refuses sideRequestModel values that resolve to a virtual model or back into Agy", async () => {
	const context = makeContext();
	const agyProviderOnly: Model<Api> = { ...targetModel, provider: AGY_PROVIDER_ID };
	const agyApiOnly: Model<Api> = { ...targetModel, api: AGY_API };
	const cases: { name: string; resolved: ResolvedSideModel; pattern: RegExp }[] = [
		{ name: "virtual", resolved: { model: targetModel, isVirtual: true }, pattern: /virtual/i },
		{ name: "agy provider", resolved: { model: agyProviderOnly }, pattern: /Antigravity|agy-native/i },
		{ name: "agy api", resolved: { model: agyApiOnly }, pattern: /Antigravity|agy-native/i },
	];
	for (const { name, resolved, pattern } of cases) {
		let delegatedCalls = 0;
		const { result, sessionCalls } = await run(context, undefined, {
			sideRequestModel: "openai/gpt-4o-mini",
			resolveModel: () => resolved,
			streamDelegated: () => {
				delegatedCalls++;
				return delegatedTextStream(targetModel, "unused");
			},
		});
		assert.equal(result.stopReason, "error", name);
		assert.match(result.errorMessage ?? "", pattern, name);
		assert.equal(delegatedCalls, 0, name);
		assert.deepEqual(sessionCalls, [], name);
	}
});

test("refuses a sideRequestModel that Pi's model registry cannot resolve", async () => {
	const context = makeContext();
	let delegatedCalls = 0;
	const { result, sessionCalls } = await run(context, undefined, {
		sideRequestModel: "openai/missing-model",
		resolveModel: () => undefined,
		streamDelegated: () => {
			delegatedCalls++;
			return delegatedTextStream(targetModel, "unused");
		},
	});
	assert.equal(result.stopReason, "error");
	assert.match(result.errorMessage ?? "", /openai\/missing-model/);
	assert.equal(delegatedCalls, 0);
	assert.deepEqual(sessionCalls, []);
});

test("refuses a side request without exposing model registry errors", async () => {
	const { result, logs, sessionCalls } = await run(makeContext(), undefined, {
		sideRequestModel: "openai/gpt-4o-mini",
		resolveModel: () => { throw new Error("private registry detail"); },
		streamDelegated: () => delegatedTextStream(targetModel, "must not be called"),
	});
	assert.equal(result.stopReason, "error");
	assert.match(result.errorMessage ?? "", /failed to resolve sideRequestModel.*openai\/gpt-4o-mini/i);
	assert.doesNotMatch([result.errorMessage, ...logs].join("\n"), /private registry detail/);
	assert.deepEqual(sessionCalls, []);
});

test("refuses a malformed sideRequestModel", async () => {
	for (const configured of ["openai", "/gpt-4o-mini", "openai/"]) {
		const { result, sessionCalls } = await run(makeContext(), undefined, {
			sideRequestModel: configured,
			resolveModel: () => ({ model: targetModel }),
			streamDelegated: () => delegatedTextStream(targetModel, "unused"),
		});
		assert.equal(result.stopReason, "error");
		assert.match(result.errorMessage ?? "", /Invalid sideRequestModel/);
		assert.deepEqual(sessionCalls, []);
	}
});

test("an unbound or mismatched agent-loop request never forwards conversation data to a side model", async (t) => {
	const delegated: TranscriptContext[] = [];
	const handle = createAgyNativeProvider({
		cacheDir: "unused", geminiDir: "unused", installGate: () => {},
		createTransport: () => { throw new Error("unexpected Agy transport"); },
		sideRequestModel: "openai/gpt-4o-mini",
		resolveModel: () => ({ model: targetModel }),
		streamDelegated: (model, context) => {
			delegated.push(context);
			return delegatedTextStream(model, "summary");
		},
	});
	t.after(() => handle.dispose());
	const signal = new AbortController().signal;
	const options = { signal, sessionId: "pi", onProviderStreamEvent: () => {} };
	const send = (opts: SimpleStreamOptions) => handle.provider.streamSimple(BASELINE_MODELS[0], makeContext(), opts).result();
	handle.expectLiveRequest(signal);
	const unbound = await send(options);
	assert.equal(unbound.stopReason, "error");
	assert.match(unbound.errorMessage ?? "", /initializ|not ready|not bound/i);
	handle.syncSession({ piSessionId: "pi", cwd: process.cwd() });
	handle.expectLiveRequest(signal);
	for (const mismatch of [{ sessionId: "elsewhere" }, { signal: new AbortController().signal }]) {
		const result = await send({ ...options, ...mismatch });
		assert.equal(result.stopReason, "error");
		assert.match(result.errorMessage ?? "", /session|signal|live request/i);
	}
	assert.equal(delegated.length, 0);
	// A nested, stateless call can share the agent's signal and session ID.
	assert.equal((await send({ signal, sessionId: "pi" })).stopReason, "stop");
	assert.equal(delegated.length, 1);
});

test("a delegated request cannot consume a pending live turn even with matching Pi options", async (t) => {
	const handle = createAgyNativeProvider({
		cacheDir: "unused", geminiDir: "unused",
		installGate: () => {},
		createTransport: () => { throw new Error("unexpected Agy transport"); },
	});
	t.after(() => handle.dispose());
	const signal = new AbortController().signal;
	handle.syncSession({ piSessionId: "pi", cwd: process.cwd() });
	handle.expectLiveRequest(signal);
	const { result } = await run(makeContext(), undefined, {
		sideRequestModel: "openai/gpt-4o-mini",
		resolveModel: () => ({ model: targetModel }),
		streamDelegated: () => handle.provider.streamSimple(BASELINE_MODELS[0], makeContext(), {
			signal, sessionId: "pi", onProviderStreamEvent: () => {},
		}),
	});
	assert.match(result.errorMessage ?? "", /re-entry/i);
});

test("a delegated side request cannot recursively re-enter runSideRequest", async () => {
	const context = makeContext();
	const { sessions, calls } = mockSessions();
	let delegatedCalls = 0;
	const nestedResults: AssistantMessage[] = [];
	const options: SideRequestOptions = {
		sideRequestModel: "openai/gpt-4o-mini",
		resolveModel: () => ({ model: targetModel }),
		streamDelegated: async (_target, delegatedContext, delegatedOptions) => {
			delegatedCalls++;
			if (delegatedCalls > 1) throw new Error("recursive delegation loop");
			for (const nestedContext of [delegatedContext, { ...delegatedContext } as TranscriptContext]) {
				const nested = createAssistantMessageEventStream();
				await runSideRequest(sessions, () => {}, nested, agyModel, nestedContext, delegatedOptions, options);
				nestedResults.push(await nested.result());
			}
			return delegatedTextStream(targetModel, "summary");
		},
	};
	const stream = createAssistantMessageEventStream();
	await runSideRequest(sessions, () => {}, stream, agyModel, context, undefined, options);
	const result = await stream.result();
	assert.equal(delegatedCalls, 1);
	assert.deepEqual(calls, []);
	assert.equal(result.stopReason, "stop", result.errorMessage);
	assert.equal(textOf(result), "summary");
	assert.equal(nestedResults.length, 2);
	for (const nested of nestedResults) {
		assert.equal(nested.stopReason, "error");
		assert.match(nested.errorMessage ?? "", /re-enter|re-entry|recursive/i);
	}
});

test("delegates to a non-Agy model, forwards every stream event, caps maxTokens, and drops reasoning when unsupported", async () => {
	const context = makeContext();
	const signal = new AbortController().signal;
	const resolveArgs: [string, string][] = [];
	let receivedTarget: Model<Api> | undefined;
	let receivedContext: TranscriptContext | undefined;
	let receivedOptions: SimpleStreamOptions | undefined;
	const options: SideRequestOptions = {
		sideRequestModel: " openrouter/anthropic/claude-opus-4 ",
		resolveModel: (provider, modelId) => {
			resolveArgs.push([provider, modelId]);
			return { model: targetModel };
		},
		streamDelegated: (target, delegatedContext, delegatedOptions) => {
			receivedTarget = target;
			receivedContext = delegatedContext;
			receivedOptions = delegatedOptions;
			return delegatedTextStream(target, "the summary");
		},
	};
	const { events, result, logs, sessionCalls } = await run(
		context,
		{ maxTokens: 65_536, reasoning: "high", thinkingBudgets: { high: 2048 }, temperature: 0.2, signal },
		options,
	);
	assert.deepEqual(resolveArgs, [["openrouter", "anthropic/claude-opus-4"]]);
	assert.equal(receivedTarget, targetModel);
	assert.equal(receivedContext, context);
	assert.equal(receivedOptions?.maxTokens, targetModel.maxTokens);
	assert.equal(receivedOptions?.reasoning, undefined);
	assert.equal(receivedOptions?.thinkingBudgets, undefined);
	assert.equal(receivedOptions?.temperature, 0.2);
	assert.equal(receivedOptions?.signal, signal);
	assert.deepEqual(events.map((event) => event.type), ["start", "text_start", "text_delta", "text_end", "done"]);
	const delta = events.find((event) => event.type === "text_delta");
	assert.equal(delta && delta.type === "text_delta" ? delta.delta : undefined, "the summary");
	assert.equal(result.stopReason, "stop", result.errorMessage);
	assert.equal(result.provider, targetModel.provider);
	assert.equal(result.model, targetModel.id);
	assert.equal(textOf(result), "the summary");
	assert.deepEqual(sessionCalls, []);
	assert.ok(logs.some((line) => line.includes("openai/gpt-4o-mini")));
});

test("keeps reasoning for a reasoning-capable delegated model and never raises maxTokens", async () => {
	const reasoningModel: Model<Api> = { ...targetModel, reasoning: true };
	let receivedOptions: SimpleStreamOptions | undefined;
	const { result } = await run(makeContext(), { maxTokens: 512, reasoning: "high" }, {
		sideRequestModel: "openai/gpt-4o-mini",
		resolveModel: () => ({ model: reasoningModel }),
		streamDelegated: (_target, _context, delegatedOptions) => {
			receivedOptions = delegatedOptions;
			return delegatedTextStream(reasoningModel, "ok");
		},
	});
	assert.equal(receivedOptions?.maxTokens, 512);
	assert.equal(receivedOptions?.reasoning, "high");
	assert.equal(result.stopReason, "stop", result.errorMessage);
});

test("a delegation failure fails cleanly without falling back to Agy", async () => {
	const context = makeContext();
	const base: SideRequestOptions = {
		sideRequestModel: "openai/gpt-4o-mini",
		resolveModel: () => ({ model: targetModel }),
		streamDelegated: () => {
			throw new Error("delegated provider unavailable");
		},
	};
	const thrown = await run(context, undefined, base);
	assert.equal(thrown.result.stopReason, "error");
	assert.equal(thrown.result.errorMessage, "delegated provider unavailable");
	assert.deepEqual(thrown.sessionCalls, []);

	const rejected = await run(context, undefined, {
		...base,
		streamDelegated: async () => {
			throw new Error("delegated provider rejected");
		},
	});
	assert.equal(rejected.result.stopReason, "error");
	assert.equal(rejected.result.errorMessage, "delegated provider rejected");
	assert.deepEqual(rejected.sessionCalls, []);

	const delegatedError = await run(context, undefined, {
		...base,
		streamDelegated: (target) => {
			const stream = createAssistantMessageEventStream();
			const errorMessage: AssistantMessage = {
				role: "assistant",
				content: [],
				api: target.api,
				provider: target.provider,
				model: target.id,
				usage: zeroUsage(),
				stopReason: "error",
				errorMessage: "delegated rate limited",
				timestamp: Date.now(),
			};
			stream.push({ type: "error", reason: "error", error: errorMessage });
			stream.end(errorMessage);
			return stream;
		},
	});
	assert.equal(delegatedError.result.stopReason, "error");
	assert.equal(delegatedError.result.errorMessage, "delegated rate limited");
	assert.deepEqual(delegatedError.sessionCalls, []);

	const endedWithoutResponse = await run(context, undefined, {
		...base,
		streamDelegated: () => {
			const stream = createAssistantMessageEventStream();
			stream.end();
			return stream;
		},
	});
	assert.equal(endedWithoutResponse.result.stopReason, "error");
	assert.match(endedWithoutResponse.result.errorMessage ?? "", /ended without a response/i);
	assert.deepEqual(endedWithoutResponse.sessionCalls, []);
});

test("an aborted side request reports abort without delegating", async () => {
	const controller = new AbortController();
	controller.abort();
	let delegatedCalls = 0;
	const { result, sessionCalls } = await run(makeContext(), { signal: controller.signal }, {
		sideRequestModel: "openai/gpt-4o-mini",
		resolveModel: () => ({ model: targetModel }),
		streamDelegated: () => {
			delegatedCalls++;
			return delegatedTextStream(targetModel, "unused");
		},
	});
	assert.equal(result.stopReason, "aborted");
	assert.equal(result.errorMessage, "Request was aborted");
	assert.equal(delegatedCalls, 0);
	assert.deepEqual(sessionCalls, []);
});
