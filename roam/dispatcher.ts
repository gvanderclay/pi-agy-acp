import { checkValue, type Context, type Provider, type SessionId, uuidv7 } from "@earendil-works/pi-roam/v1";
import { inputAuthor } from "@earendil-works/pi-roam/v1/harness";
import {
	CompactionTask, type ConversationId, createAssistantMessageEventStream, GenerationTask, hook, type HookApi,
	LiveDoc, ProviderDoc, ResetEntry, type SimpleStreamOptions, type StreamFunction, type Api, type TranscriptContext,
} from "@earendil-works/pi-roam/v1/worker";
import { AGY_API, AGY_PROVIDER_ID, BASELINE_MODELS } from "../src/models.ts";
import { createMessageWriter, errorMessage, newAssistantMessage } from "../src/stream-writer.ts";
import { readApproval } from "./approval.ts";
import { AGY_LAUNCH_ENV, AgyLaunch } from "./contract.ts";
import { type Access, ConversationEngine, type Generation } from "./engine.ts";
import { agyPlugin } from "./plugin.ts";

const FOREGROUND = "Antigravity only accepts live requests from the owner of a private local session.";
const ATTEMPT = agyPlugin.id("dispatch");

type Draft = {
	launch: AgyLaunch;
	identity: string;
	model: string;
	transcript: TranscriptContext;
	generation?: Generation;
};

/** Validate against committed inputs, never sender markup supplied by a model or person. */
async function correlate(draft: Draft, api: HookApi, context: Context): Promise<Generation> {
	const { launch, identity, transcript } = draft;
	const conversation = api.conversationId;
	const provider = await api.snapshot(ProviderDoc, conversation, context);
	const run = (await api.snapshot(LiveDoc, conversation, context))?.run;
	if (provider?.sessionId !== identity || !run?.first || !run.inputs.length || run.taskId !== api.taskId) throw new Error(FOREGROUND);
	if (await api.memo(ATTEMPT, context) !== undefined) throw new Error("Antigravity already attempted this generation.");
	// Scan only the recent boundary. Refuse rather than guessing when a very large batch obscures the last reply.
	const { items, next } = await api.entries({}, 128, undefined, context);
	let users = 0;
	let anchored = false;
	let fork = false;
	let toolRound = false;
	const prior = transcript.messages.findLast((m) => m.role === "assistant");
	for (const entry of items) {
		if (ResetEntry.is(entry)) {
			anchored = !prior;
			break;
		}
		const answer = entry.model?.find((m) => m.role === "assistant");
		if (answer) {
			if (!prior || prior.provider !== launch.provider || prior.api !== AGY_API ||
				answer.responseId !== prior.responseId || answer.timestamp !== prior.timestamp ||
				!prior.responseId?.startsWith("agy:") || prior.stopReason === "error" || prior.stopReason === "aborted") {
				throw new Error("Start a new Antigravity conversation after an interrupted turn or another provider.");
			}
			anchored = true;
			fork = entry.conversationId !== conversation;
			toolRound = answer.stopReason === "toolUse";
			break;
		}
		const input = entry.model?.find((m) => m.role === "user");
		if (!input) continue;
		const author = inputAuthor(entry);
		if (entry.id < run.first || entry.conversationId !== conversation || author?.kind !== "person" || author.person !== launch.owner) {
			throw new Error(FOREGROUND);
		}
		users++;
	}
	const last = transcript.messages.findLastIndex((m) => m.role === "assistant");
	const tail = transcript.messages.slice(last + 1);
	if ((!toolRound && !users) || users !== tail.filter((m) => m.role === "user").length ||
		toolRound !== tail.some((m) => m.role === "toolResult") ||
		((prior || next) && !anchored)) throw new Error(FOREGROUND);
	return {
		launch, identity, conversation, context, fork, toolRound,
		async claim() {
			// Durable may re-run a generation after a worker crash. Never resend a possibly executed action.
			const attempt = uuidv7();
			if (await api.memo(ATTEMPT, attempt, context) !== attempt) throw new Error("Antigravity already attempted this generation.");
		},
	};
}

/** Request code is cached by kind. Only a draft passed through this generation hook can reach a conversation. */
export class Dispatcher {
	readonly #engines = new Map<ConversationId, ConversationEngine>();
	readonly #drafts = new WeakMap<object, Draft>();
	readonly #access: Access;
	readonly #session: SessionId;

	constructor(session: SessionId, access: Access) {
		this.#session = session;
		this.#access = access;
	}

	part(held: (id: string) => boolean) {
		const approval = readApproval(this.#session, async (call, context) => {
			const engine = this.#engines.get(call.conversationId);
			try {
				return await engine?.pending(call, context);
			} catch {
				engine?.close();
				return undefined;
			}
		});
		return {
			tools: approval.tools,
			hooks: [
				...approval.hooks,
				hook(GenerationTask, {
					beforeProviderRequest: async ({ model, payload }, api, context) => {
						if (model.api !== AGY_API || !held(model.provider) || !payload || typeof payload !== "object") return undefined;
						const draft = this.#drafts.get(payload);
						if (!draft || draft.generation || draft.model !== model.id || draft.launch.provider !== model.provider) {
							throw new Error(FOREGROUND);
						}
						draft.generation = await correlate(draft, api, context);
						return undefined;
					},
					onRunEnd: (end, api) => {
						if (end.kind === "unanswered") this.#engines.get(api.conversationId)?.close();
					},
				}),
				hook(CompactionTask, {
					beforeCompact: async (_, api, context) => {
						const model = (await api.agent(context)).model;
						return model && held(model.provider) ? { kind: "decline" } : undefined;
					},
				}),
			],
		};
	}

	readonly stream: StreamFunction<Api, SimpleStreamOptions> = (model, transcript, options) => {
		const events = createAssistantMessageEventStream();
		const message = newAssistantMessage(model);
		const writer = createMessageWriter(events, message);
		const send = async () => {
			const raw = options?.env?.[AGY_LAUNCH_ENV];
			if (!raw || !options?.onPayload || !options.sessionId || !options.signal || options.disableContinuation ||
				model.api !== AGY_API || model.provider !== AGY_PROVIDER_ID) throw new Error(FOREGROUND);
			const launch: AgyLaunch = JSON.parse(raw);
			if (checkValue(AgyLaunch, launch) !== undefined || launch.session !== this.#session) throw new Error(FOREGROUND);
			options.signal.throwIfAborted();
			const draft: Draft = { launch, identity: options.sessionId, model: model.id, transcript };
			const token = Object.freeze({});
			this.#drafts.set(token, draft);
			try {
				if (await options.onPayload(token, model) !== token || !draft.generation) throw new Error(FOREGROUND);
			} finally {
				this.#drafts.delete(token);
			}
			options.signal.throwIfAborted();
			const generation = draft.generation;
			const { conversation } = generation;
			let engine = this.#engines.get(conversation);
			if (engine?.busy) throw new Error("Antigravity is busy in this conversation.");
			if (engine && (engine.closed || engine.identity !== generation.identity || engine.launch.provider !== launch.provider ||
				engine.launch.profile !== launch.profile || engine.launch.folder !== launch.folder || engine.parked !== generation.toolRound)) {
				engine.close();
				engine = undefined;
			}
			if (!engine) {
				if (generation.toolRound) throw new Error("This Antigravity approval expired. Start a new conversation.");
				engine = new ConversationEngine(generation, this.#access, () => this.#engines.delete(conversation));
				this.#engines.set(conversation, engine);
			}
			message.provider = launch.provider;
			try {
				await engine.run(generation, model, transcript, options, message, writer);
			} finally {
				if (message.stopReason !== "stop" && message.stopReason !== "toolUse") engine.close(options.signal.aborted);
			}
		};
		void send().catch((error) => {
			if (options?.signal?.aborted) writer.fail("aborted", "Request was aborted");
			else writer.fail("error", errorMessage(error));
		});
		return events;
	};

	provider(): Provider {
		return {
			id: AGY_PROVIDER_ID, name: "Antigravity (ACP)",
			auth: { apiKey: { name: "Antigravity CLI", resolve: async () => undefined } },
			getModels: () => BASELINE_MODELS, stream: (model, context) => this.stream(model, context), streamSimple: this.stream,
		};
	}

	prune(keep: (engine: ConversationEngine) => boolean = () => false) {
		for (const engine of this.#engines.values()) if (!keep(engine)) engine.close();
	}
}
