import { isDeepStrictEqual } from "node:util";
import { type Context, PluginError, uuidv7, withAbortSignal } from "@earendil-works/pi-roam/v1";
import {
	calculateCost, getCurrentSystemMessage, type Api, type AssistantMessage, type ConversationId, type Model,
	type SimpleStreamOptions, type TranscriptContext,
} from "@earendil-works/pi-roam/v1/worker";
import { AgyAcpClient, AcpRpcError, type AcpProcess, type AcpProcessOptions } from "../src/acp-client.ts";
import { ACP_AUTH_REQUIRED } from "../src/acp-wire.ts";
import { GateServer } from "../src/hook-gate.ts";
import { createTurnBridge } from "../src/bridge-turn.ts";
import { runLiveTurn } from "../src/live-turn.ts";
import { semverAtLeast } from "../src/log-monitor.ts";
import { AGY_PROVIDER_ID } from "../src/models.ts";
import { SessionManager } from "../src/session-manager.ts";
import type { MessageWriter } from "../src/stream-writer.ts";
import { latestAgyTurnMark } from "../src/tos-policy.ts";
import { AGY_READ, type PendingRead, type ReadCall } from "./approval.ts";
import { ReadApproval } from "./approval-contract.ts";
import { catalogRows } from "./catalog.ts";
import { agyPlugin } from "./plugin.ts";
import type { AgyLaunch } from "./contract.ts";
import { childEnv, gatePaths, localRead, prepareLocal, safeFile } from "./local.ts";

export type Access = (launch: AgyLaunch, conversation: ConversationId, context: Context, modelId?: string) => Promise<{
	read: boolean;
	start: (options: AcpProcessOptions) => Promise<AcpProcess>;
}>;

type StartGrant = () => ReturnType<Access>;

function localClient(launch: AgyLaunch, url: string, authorize: StartGrant) {
	return new AgyAcpClient({
		binaryPath: launch.binary, geminiDir: launch.profile, sandbox: true,
		startProcess: async (options) => {
			if (!isDeepStrictEqual(options.argv, [launch.binary, ...launch.args])) throw new Error("Unexpected Antigravity launch.");
			const access = await authorize();
			prepareLocal(launch);
			return access.start({ ...options, env: childEnv(launch, url) });
		},
		// A native ACP permission prompt is never a Roam approval.
		onPermissionRequest: () => false,
	});
}

/** Manual discovery never binds a conversation or sends a prompt. All hooks are denied. */
export async function probeCatalog(launch: AgyLaunch, authorize: StartGrant, signal: AbortSignal) {
	const gate = new GateServer(async () => ({ decision: "deny", reason: "Model discovery cannot use tools." }));
	const client = localClient(launch, await gate.start(), authorize);
	const abort = () => client.dispose();
	signal.addEventListener("abort", abort, { once: true });
	try {
		const { config, sessionId } = await client.createSession({ cwd: launch.folder, signal });
		try {
			return catalogRows(config);
		} finally {
			if (!signal.aborted) await client.closeSession(sessionId);
		}
	} catch (error) {
		if (error instanceof AcpRpcError && error.code === ACP_AUTH_REQUIRED) {
			throw new PluginError(agyPlugin.id("signed-out"), "Antigravity requires sign-in.");
		}
		if (error instanceof PluginError) throw error;
		throw new PluginError(agyPlugin.id("refresh-failed"), "Antigravity model discovery failed.");
	} finally {
		signal.removeEventListener("abort", abort);
		client.dispose();
		await gate.stop();
	}
}

export type Generation = {
	launch: AgyLaunch;
	conversation: ConversationId;
	identity: string;
	fork: boolean;
	toolRound: boolean;
	context: Context;
	claim(): Promise<void>;
};

// Do not append the Roam agent identity, tool declarations, skills or code-mode instructions to Agy.
function instructions(transcript: TranscriptContext) {
	const sections = getCurrentSystemMessage(transcript.messages)?.sections ?? {};
	return [
		"This is a private Pi Roam conversation. Each input starts with its sender and may include mention context. Only native project file reads can be requested, with separate owner approval. Other tools are unavailable.",
		...Object.entries(sections).filter(([key]) => ["workspace_instructions", "instructions", "project_context"].includes(key)
			|| key.endsWith("/AGENTS.md")).map(([, value]) => value),
	].filter(Boolean).join("\n\n");
}

/** One conversation, one bridge, one process. Never cache a generation's authorization or signal as a grant. */
export class ConversationEngine {
	readonly launch: AgyLaunch;
	readonly identity: string;
	readonly conversation: ConversationId;
	readonly #access: Access;
	readonly #onClose: () => void;
	readonly #sessions: SessionManager;
	readonly #bridge: ReturnType<typeof createTurnBridge>;
	readonly #keys = new WeakMap<object, string>();
	readonly #lifetime = new AbortController();
	#client?: AgyAcpClient;
	#context?: Context;
	#modelId?: string;
	#append = "";
	#read = false;
	#parked = false;
	#idle?: NodeJS.Timeout;

	constructor({ launch, identity, conversation }: Generation, access: Access, onClose: () => void) {
		this.launch = launch;
		this.identity = identity;
		this.conversation = conversation;
		this.#access = access;
		this.#onClose = onClose;
		const { folder, profile } = launch;
		this.#sessions = new SessionManager({
			geminiDir: profile, idleReleaseMinutes: 0, getSystemPromptAppend: () => this.#append,
		}, async () => {
			const url = await this.#bridge.gate.start();
			if (this.closed) {
				await this.#bridge.gate.stop();
				throw new Error("Antigravity session closed.");
			}
			this.#client = localClient(launch, url, async () => {
				if (!this.#context) throw new Error("No active Antigravity request.");
				const access = await this.#access(launch, conversation, this.#context, this.#modelId);
				this.#lifetime.signal.throwIfAborted();
				return access;
			});
			return this.#client;
		});
		this.#sessions.cwd = folder;
		this.#bridge = createTurnBridge({
			calculateCost,
			protectedGatePaths: Object.values(gatePaths(profile)),
			hookDeadlineMs: ReadApproval.lasts,
			managedApproval: (call) => {
				const read = this.#read && localRead(folder, call);
				if (!read) return;
				const projection = { name: AGY_READ, arguments: read };
				this.#keys.set(projection, uuidv7());
				return projection;
			},
		}, this.#sessions);
	}

	get closed() { return this.#lifetime.signal.aborted; }
	get busy() { return this.#context !== undefined; }
	get parked() { return this.#parked; }

	async pending({ callId, args }: ReadCall, context: Context): Promise<PendingRead | undefined> {
		const projection = this.#bridge.pendingApproval(callId);
		const key = projection && this.#keys.get(projection);
		if (!key || !projection || !isDeepStrictEqual(projection.arguments, args)) return;
		const { folder, owner } = this.launch;
		const current = () => !this.closed && this.#parked && this.#client?.isConnected() &&
			this.#bridge.pendingApproval(callId) === projection && safeFile(folder, args.path);
		if (!current() || !(await this.#access(this.launch, this.conversation, context, this.#modelId)).read || !current()) return;
		return {
			key, folder, owner,
			run: async (signal) => {
				if (signal.aborted || !current()) return { text: "Antigravity read expired.", isError: true };
				return this.#bridge.runApprovedTool(callId, signal);
			},
		};
	}

	async run(generation: Generation, model: Model<Api>, transcript: TranscriptContext, options: SimpleStreamOptions,
		message: AssistantMessage, writer: MessageWriter) {
		if (this.busy || this.closed || this.#parked !== generation.toolRound) throw new Error("No matching live Antigravity turn.");
		clearTimeout(this.#idle);
		const signal = AbortSignal.any([this.#lifetime.signal, options.signal!]);
		const context = withAbortSignal(signal, generation.context);
		this.#context = context;
		try {
			if (this.#parked && this.#modelId !== model.id) throw new Error("The model changed during a tool call.");
			this.#modelId = model.id;
			const access = await this.#access(this.launch, this.conversation, context, this.#modelId);
			signal.throwIfAborted();
			this.#read = access.read;
			prepareLocal(this.launch);
			const append = instructions(transcript);
			if (!this.#parked && this.#append && this.#append !== append) {
				// The ACP append travels on session open/resume, never as a fake user message.
				await this.#sessions.dispose();
				signal.throwIfAborted();
			}
			if (!this.#parked) this.#append = append;
			// Durable addresses providers by thing. The shared continuity policy uses the underlying provider id.
			const messages = transcript.messages.map((entry) => entry.role === "assistant" && entry.provider === this.launch.provider
				? { ...entry, provider: AGY_PROVIDER_ID } : entry);
			const mark = latestAgyTurnMark(messages);
			if (generation.fork && !mark?.messageId) throw new Error("Cannot fork Antigravity without a committed message ID.");
			if (generation.toolRound) await generation.claim();
			await runLiveTurn(this.#sessions, this.#bridge, {
				model, writer, message, context: { ...transcript, messages }, streamOptions: { signal, reasoning: options.reasoning },
			}, {
				requireNativeContinuity: true, requireParkedTurn: generation.toolRound,
				getSessionView: () => ({
					branchMark: mark, retired: new Set(),
					// A parent can advance independently after a fork. Always pin an inherited mark to its message.
					latestTimestamp: () => generation.fork ? undefined : mark?.timestamp,
				}),
				beforePrompt: async ({ transport, sessionId, appliedModelId }) => {
					const info = transport.agentInfo?.();
					if (!info?.supportsSystemPromptAppend || !semverAtLeast(info.version, "1.6.3")) {
						throw new Error("Antigravity requires agy 1.6.3 or newer with system prompt append.");
					}
					if (!appliedModelId || transport.sessionConfig(sessionId)?.model?.currentValue !== appliedModelId) {
						throw new Error("Antigravity did not confirm the selected model.");
					}
					await this.#access(this.launch, this.conversation, context, this.#modelId);
					await generation.claim();
					signal.throwIfAborted();
				},
			});
			this.#parked = message.stopReason === "toolUse";
		} finally {
			this.#context = undefined;
			if (!this.closed) this.#idle = setTimeout(() => this.close(), this.#parked ? 6 * 60_000 : 30 * 60_000).unref();
		}
	}

	close(graceful = false) {
		if (this.closed) return;
		clearTimeout(this.#idle);
		this.#lifetime.abort();
		this.#onClose();
		this.#bridge.abandonParkedTurn("Antigravity access or turn ended.");
		// Stop may drain session/cancel and the bounded session/close. Revocation never waits.
		if (!graceful) this.#client?.dispose();
		void this.#sessions.dispose().catch(() => {});
		void this.#bridge.dispose().catch(() => {});
	}
}
