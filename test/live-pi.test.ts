import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import type {
	JsonAgentSessionEvent,
	ModelInfo,
	RpcCommand,
	RpcExtensionUIRequest,
	RpcExtensionUIResponse,
	RpcResponse,
	RpcSessionState,
} from "@earendil-works/pi-coding-agent";
import { AGY_API, AGY_PROVIDER_ID, createAgyNativeProvider } from "../src/provider.ts";

const LIVE = process.env.PI_AGY_ACP_LIVE === "1";
const root = resolve(import.meta.dirname, "..");
const MODEL = "gemini-4-hydrogen";
const EFFORT = "low" as const;
const TURN_MS = 120_000;
const RPC_CMD_MS = 30_000;

type BlockingUiRequest = Extract<RpcExtensionUIRequest, { method: "select" | "confirm" | "input" | "editor" }>;

function isBlockingUiRequest(event: unknown): event is BlockingUiRequest {
	if (typeof event !== "object" || event === null) return false;
	const record = event as { type?: unknown; id?: unknown; method?: unknown };
	return (
		record.type === "extension_ui_request" &&
		typeof record.id === "string" &&
		(record.method === "select" || record.method === "confirm" || record.method === "input" || record.method === "editor")
	);
}

/** Answers only an unambiguous red/blue color question with Blue; returns undefined to cancel everything else. */
function answerRedBlueChoice(request: BlockingUiRequest): RpcExtensionUIResponse | undefined {
	if (request.method === "select") {
		const hasRed = request.options.some((option) => /\bred\b/i.test(option) && !/\bblue\b/i.test(option));
		const blue = request.options.find((option) => /\bblue\b/i.test(option) && !/\bred\b/i.test(option));
		return hasRed && blue !== undefined ? { type: "extension_ui_response", id: request.id, value: blue } : undefined;
	}
	if (request.method === "input" && /\bred\b/i.test(request.title) && /\bblue\b/i.test(request.title)) {
		return { type: "extension_ui_response", id: request.id, value: "Blue" };
	}
	return undefined;
}

/** Zero-token preflight: confirms live `agy acp` offers `MODEL` with `EFFORT` before Pi spends quota. */
async function assertLiveAgySupportsPinnedEffort(agentDir: string, cwd: string): Promise<void> {
	const handle = createAgyNativeProvider({
		cacheDir: join(agentDir, "cache", "agy-native"),
		geminiDir: join(agentDir, "agy-native"),
	});
	try {
		handle.syncSession({ piSessionId: "live-rpc-preflight", cwd });
		let discovered: Model<typeof AGY_API>[] | undefined;
		await handle.provider.refreshModels?.({
			allowNetwork: true,
			signal: AbortSignal.timeout(30_000),
			publish: async ({ persist, update }) => {
				update?.();
				if (persist) {
					discovered = persist.models.filter(
						(m): m is Model<typeof AGY_API> => m.provider === AGY_PROVIDER_ID && m.api === AGY_API,
					);
				}
				return true;
			},
		});
		assert.ok(discovered && discovered.length > 0, "agy acp did not return a live model catalog before RPC prompting");
		const model = discovered.find((m) => m.id === MODEL);
		assert.ok(
			model,
			`agy acp does not offer pinned model '${MODEL}' (offered: ${discovered.map((m) => m.id).join(", ")})`,
		);
		assert.equal(
			model.thinkingLevelMap?.[EFFORT],
			EFFORT,
			`agy acp does not offer '${EFFORT}' effort for '${MODEL}'; refusing to fall back to another effort`,
		);
	} finally {
		await handle.dispose();
	}
}

interface StartPiOptions {
	/** Answers blocking RPC extension UI dialogs (e.g. ACP elicitation); returning undefined cancels them. */
	onUiRequest?: (request: BlockingUiRequest) => RpcExtensionUIResponse | undefined;
}

/** Real Pi over the documented JSONL RPC pipe with only this extension, on a fresh agent folder. */
async function startPi(t: TestContext, options: StartPiOptions = {}) {
	const dir = mkdtempSync(join(tmpdir(), "pi-agy-native-live-rpc-"));
	const agentDir = join(dir, "agent");
	let child: ChildProcessWithoutNullStreams | undefined;
	const pending = new Map<string, { resolve: (res: RpcResponse) => void; reject: (err: Error) => void }>();

	const stopChild = async () => {
		if (!child) return;
		const proc = child;
		child = undefined;
		if (proc.exitCode === null) {
			proc.kill("SIGTERM");
			await new Promise<void>((done) => {
				const timer = setTimeout(() => {
					proc.kill("SIGKILL");
					done();
				}, 1_000);
				proc.once("exit", () => {
					clearTimeout(timer);
					done();
				});
			});
		}
	};

	t.after(async () => {
		await stopChild();
		const log = join(agentDir, "cache/agy-native/debug.log");
		if (existsSync(log)) process.stderr.write(`--- ${t.name}\n${readFileSync(log, "utf8").split("\n").slice(-40).join("\n")}\n`);
		// agy may still be writing to its gemini dir for a moment after SIGTERM.
		rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
	});

	// Verify live Agy offers the pinned model and low effort before spawning Pi or spending quota.
	await assertLiveAgySupportsPinnedEffort(agentDir, dir);

	const cliPath = join(root, "node_modules/@earendil-works/pi-coding-agent/dist/cli.js");
	child = spawn(
		process.execPath,
		[
			cliPath,
			"--mode",
			"rpc",
			"--provider",
			AGY_PROVIDER_ID,
			"--model",
			MODEL,
			"--thinking",
			EFFORT,
			"--no-session",
			"--no-extensions",
			"--no-skills",
			"--no-context-files",
			"-e",
			join(root, "src/index.ts"),
		],
		{
			cwd: dir,
			env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_AGY_ACP_DEBUG: "1" },
			stdio: ["pipe", "pipe", "pipe"],
		},
	);

	let stderr = "";
	child.stderr.on("data", (chunk: Buffer) => {
		const text = chunk.toString();
		stderr += text;
		process.stderr.write(text);
	});
	const failPending = (error: Error) => {
		for (const entry of pending.values()) entry.reject(error);
		pending.clear();
	};
	child.once("exit", (code, signal) => failPending(new Error(`Pi RPC exited (code=${code} signal=${signal}). Stderr: ${stderr}`)));
	child.once("error", (error) => failPending(new Error(`Pi RPC error: ${error.message}. Stderr: ${stderr}`)));

	const writeJson = (payload: RpcCommand | RpcExtensionUIResponse) => {
		if (!child?.stdin.writable) throw new Error(`Pi RPC stdin is not writable. Stderr: ${stderr}`);
		child.stdin.write(`${JSON.stringify(payload)}\n`);
	};

	const events: JsonAgentSessionEvent[] = [];
	const uiRequests: BlockingUiRequest[] = [];
	const answeredUiRequests: BlockingUiRequest[] = [];
	const listeners = new Set<(event: JsonAgentSessionEvent) => void>();

	const lines = createInterface({ input: child.stdout });
	lines.on("line", (line) => {
		let data: unknown;
		try {
			data = JSON.parse(line);
		} catch {
			return;
		}
		if (typeof data === "object" && data !== null && (data as { type?: unknown }).type === "response") {
			const res = data as RpcResponse;
			if (res.id && pending.has(res.id)) {
				const entry = pending.get(res.id)!;
				pending.delete(res.id);
				entry.resolve(res);
			}
			return;
		}
		if (isBlockingUiRequest(data)) {
			uiRequests.push(data);
			const chosen = options.onUiRequest?.(data);
			if (chosen && !("cancelled" in chosen)) answeredUiRequests.push(data);
			const response: RpcExtensionUIResponse = chosen ?? { type: "extension_ui_response", id: data.id, cancelled: true };
			if (child?.stdin.writable) writeJson(response);
			return;
		}
		const event = data as JsonAgentSessionEvent;
		events.push(event);
		for (const listener of [...listeners]) listener(event);
	});

	let reqSeq = 0;
	const send = async <T = unknown>(command: RpcCommand): Promise<T> => {
		const id = `req_${++reqSeq}`;
		const response = await new Promise<RpcResponse>((resolvePromise, rejectPromise) => {
			const timer = setTimeout(() => {
				pending.delete(id);
				rejectPromise(new Error(`Timeout waiting for ${command.type}. Stderr: ${stderr}`));
			}, RPC_CMD_MS);
			pending.set(id, {
				resolve: (res) => {
					clearTimeout(timer);
					resolvePromise(res);
				},
				reject: (err) => {
					clearTimeout(timer);
					rejectPromise(err);
				},
			});
			writeJson({ ...command, id });
		});
		if (!response.success) throw new Error(response.error);
		return ("data" in response ? response.data : undefined) as T;
	};

	const client = {
		prompt: (message: string) => send({ type: "prompt", message }),
		steer: (message: string) => send({ type: "steer", message }),
		abort: () => send({ type: "abort" }),
		setThinkingLevel: (level: RpcSessionState["thinkingLevel"]) => send({ type: "set_thinking_level", level }),
		getState: () => send<RpcSessionState>({ type: "get_state" }),
		getAvailableModels: async () => (await send<{ models: ModelInfo[] }>({ type: "get_available_models" })).models,
		getAvailableThinkingLevels: async () =>
			(await send<{ levels: RpcSessionState["thinkingLevel"][] }>({ type: "get_available_thinking_levels" })).levels,
		getMessages: async () => (await send<{ messages: Array<{ role: string } & Partial<AssistantMessage>> }>({ type: "get_messages" })).messages,
	};

	const availableModels = await client.getAvailableModels();
	assert.ok(
		availableModels.some((m) => m.provider === AGY_PROVIDER_ID && m.id === MODEL),
		`Pi RPC does not offer ${AGY_PROVIDER_ID}/${MODEL}`,
	);
	const availableLevels = await client.getAvailableThinkingLevels();
	assert.ok(
		availableLevels.includes(EFFORT),
		`Pi RPC does not offer '${EFFORT}' effort for ${MODEL} (available: ${availableLevels.join(", ")})`,
	);
	await client.setThinkingLevel(EFFORT);
	const state = await client.getState();
	assert.equal(state.model?.provider, AGY_PROVIDER_ID);
	assert.equal(state.model?.id, MODEL);
	assert.equal(state.thinkingLevel, EFFORT);

	const waitFor = (match: (event: JsonAgentSessionEvent) => boolean, from = events.length) =>
		new Promise<JsonAgentSessionEvent>((resolvePromise, rejectPromise) => {
			const found = events.slice(from).find(match);
			if (found) return resolvePromise(found);
			const timer = setTimeout(() => {
				listeners.delete(onEvent);
				rejectPromise(new Error(`timed out; events: ${events.map((e) => e.type).join(" ")}`));
			}, TURN_MS);
			const onEvent = (event: JsonAgentSessionEvent) => {
				if (!match(event)) return;
				clearTimeout(timer);
				listeners.delete(onEvent);
				resolvePromise(event);
			};
			listeners.add(onEvent);
		});
	const settled = (from = events.length) => waitFor((event) => event.type === "agent_settled", from);
	const lastAssistant = async () => {
		const messages = await client.getMessages();
		const last = messages.filter((m): m is AssistantMessage => m.role === "assistant").at(-1);
		assert.ok(last);
		const text = last.content.map((part) => (part.type === "text" ? part.text : "")).join("");
		return { message: last, text };
	};
	return { client, events, uiRequests, answeredUiRequests, waitFor, settled, lastAssistant, dir };
}

test("live pi: Esc while Agy runs a command, then a new message gets a clean reply", { skip: !LIVE, timeout: 4 * TURN_MS }, async (t) => {
	const pi = await startPi(t);
	const start = pi.events.length;
	await pi.client.prompt("Run the shell command: sleep 30; echo slept-7731 . Then reply with the word done.");
	await pi.waitFor((e) => e.type === "tool_execution_start" && e.toolName === "agy_command", start);
	await new Promise((r) => setTimeout(r, 2_000));
	await pi.client.abort();
	await pi.settled(start);

	const next = pi.events.length;
	await pi.client.prompt("Reply with only the word PELICAN.");
	await pi.settled(next);
	const { message, text } = await pi.lastAssistant();
	assert.equal(message.stopReason, "stop", message.errorMessage);
	assert.match(text, /PELICAN/);
	assert.doesNotMatch(text, /context canceled|cancelled by the client|slept-7731/i);
});

test("live pi: a message typed while Agy runs a command steers the same turn", { skip: !LIVE, timeout: 3 * TURN_MS }, async (t) => {
	const pi = await startPi(t);
	const start = pi.events.length;
	await pi.client.prompt("Run the shell command: sleep 8; echo step-4417 . Then reply with one short sentence.");
	await pi.waitFor((e) => e.type === "tool_execution_start" && e.toolName === "agy_command", start);
	await pi.client.steer("Also end your reply with the word HERON.");
	await pi.settled(start);
	const { message, text } = await pi.lastAssistant();
	assert.equal(message.stopReason, "stop", message.errorMessage);
	assert.match(text, /HERON/);
});

test("live pi: Agy's question reaches Pi and accepts an answer", { skip: !LIVE, timeout: 3 * TURN_MS }, async (t) => {
	const pi = await startPi(t, { onUiRequest: answerRedBlueChoice });
	const start = pi.events.length;
	await pi.client.prompt("Use your ask_question tool to ask me whether I prefer red or blue. Then tell me which one I picked.");
	await pi.settled(start);
	const asked = await pi.lastAssistant();
	assert.equal(asked.message.stopReason, "stop", asked.message.errorMessage);

	if (pi.answeredUiRequests.length > 0) {
		// Agy 1.6+ ACP elicitation answered in-turn through Pi's documented JSONL RPC extension UI protocol.
		assert.match(asked.text, /\bblue\b/i);
		return;
	}

	assert.ok(pi.events.slice(start).some((e) => e.type === "tool_execution_start" && e.toolName === "agy_tool"));
	assert.match(asked.text, /\bred\b/i);
	assert.match(asked.text, /\bblue\b/i);

	const next = pi.events.length;
	await pi.client.prompt("Blue.");
	await pi.settled(next);
	const { message, text } = await pi.lastAssistant();
	assert.equal(message.stopReason, "stop", message.errorMessage);
	assert.match(text, /\bblue\b/i);
});
