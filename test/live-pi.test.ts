import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import type { Model } from "@earendil-works/pi-ai";
import {
	RpcClient,
	type JsonAgentSessionEvent,
	type RpcExtensionUIRequest,
	type RpcExtensionUIResponse,
} from "@earendil-works/pi-coding-agent";
import { AGY_API, AGY_PROVIDER_ID, createAgyNativeProvider } from "../src/provider.ts";

const LIVE = process.env.PI_AGY_ACP_LIVE === "1";
const root = resolve(import.meta.dirname, "..");
const MODEL = "gemini-4-hydrogen";
const EFFORT = "low" as const;
const TURN_MS = 120_000;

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

/** Real Pi in RPC mode with only this extension, on a fresh agent folder; the end of its debug log is printed afterwards. */
async function startPi(t: TestContext, options: StartPiOptions = {}) {
	const dir = mkdtempSync(join(tmpdir(), "pi-agy-native-live-rpc-"));
	const agentDir = join(dir, "agent");
	let client: RpcClient | undefined;
	t.after(async () => {
		await client?.stop();
		const log = join(agentDir, "cache/agy-native/debug.log");
		if (existsSync(log)) process.stderr.write(`--- ${t.name}\n${readFileSync(log, "utf8").split("\n").slice(-40).join("\n")}\n`);
		// agy may still be writing to its gemini dir for a moment after SIGTERM.
		rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
	});

	// Verify live Agy offers the pinned model and low effort before spawning Pi or spending quota.
	await assertLiveAgySupportsPinnedEffort(agentDir, dir);

	client = new RpcClient({
		cliPath: join(root, "node_modules/@earendil-works/pi-coding-agent/dist/cli.js"),
		cwd: dir,
		env: { PI_CODING_AGENT_DIR: agentDir, PI_AGY_ACP_DEBUG: "1" },
		provider: AGY_PROVIDER_ID,
		model: MODEL,
		args: [
			"--thinking",
			EFFORT,
			"--no-session",
			"--no-extensions",
			"--no-skills",
			"--no-context-files",
			"-e",
			join(root, "src/index.ts"),
		],
	});
	const rpc = client;
	const respondToUiRequest = (response: RpcExtensionUIResponse): void => {
		const stdin = (rpc as unknown as { process?: { stdin?: NodeJS.WritableStream | null } }).process?.stdin;
		if (stdin?.writable) stdin.write(`${JSON.stringify(response)}\n`);
	};

	const events: JsonAgentSessionEvent[] = [];
	const uiRequests: BlockingUiRequest[] = [];
	rpc.onEvent((event) => {
		const incoming: unknown = event;
		if (isBlockingUiRequest(incoming)) {
			uiRequests.push(incoming);
			const response = options.onUiRequest?.(incoming) ?? { type: "extension_ui_response", id: incoming.id, cancelled: true };
			respondToUiRequest(response);
			return;
		}
		events.push(event);
	});
	await rpc.start();

	const availableModels = await rpc.getAvailableModels();
	assert.ok(
		availableModels.some((m) => m.provider === AGY_PROVIDER_ID && m.id === MODEL),
		`Pi RPC does not offer ${AGY_PROVIDER_ID}/${MODEL}`,
	);
	const availableLevels = await rpc.getAvailableThinkingLevels();
	assert.ok(
		availableLevels.includes(EFFORT),
		`Pi RPC does not offer '${EFFORT}' effort for ${MODEL} (available: ${availableLevels.join(", ")})`,
	);
	await rpc.setThinkingLevel(EFFORT);
	const state = await rpc.getState();
	assert.equal(state.model?.provider, AGY_PROVIDER_ID);
	assert.equal(state.model?.id, MODEL);
	assert.equal(state.thinkingLevel, EFFORT);

	const waitFor = (match: (event: JsonAgentSessionEvent) => boolean, from = events.length) =>
		new Promise<JsonAgentSessionEvent>((resolvePromise, rejectPromise) => {
			const found = events.slice(from).find(match);
			if (found) return resolvePromise(found);
			const timer = setTimeout(() => {
				stop();
				rejectPromise(new Error(`timed out; events: ${events.map((e) => e.type).join(" ")}`));
			}, TURN_MS);
			const stop = rpc.onEvent((event) => {
				if (isBlockingUiRequest(event) || !match(event)) return;
				clearTimeout(timer);
				stop();
				resolvePromise(event);
			});
		});
	const settled = (from = events.length) => waitFor((event) => event.type === "agent_settled", from);
	const lastAssistant = async () => {
		const messages = await rpc.getMessages();
		const last = messages.filter((m) => m.role === "assistant").at(-1);
		assert.ok(last && last.role === "assistant");
		const text = last.content.map((part) => (part.type === "text" ? part.text : "")).join("");
		return { message: last, text };
	};
	return { client: rpc, events, uiRequests, waitFor, settled, lastAssistant, dir };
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
	const pi = await startPi(t, {
		onUiRequest: (request) => {
			if (request.method === "select") {
				const value = request.options.find((option) => /blue/i.test(option)) ?? request.options[0];
				return value !== undefined
					? { type: "extension_ui_response", id: request.id, value }
					: { type: "extension_ui_response", id: request.id, cancelled: true };
			}
			if (request.method === "input" || request.method === "editor") {
				return { type: "extension_ui_response", id: request.id, value: "Blue" };
			}
			return { type: "extension_ui_response", id: request.id, confirmed: true };
		},
	});
	const start = pi.events.length;
	await pi.client.prompt("Use your ask_question tool to ask me whether I prefer red or blue. Then tell me which one I picked.");
	await pi.settled(start);
	const asked = await pi.lastAssistant();
	assert.equal(asked.message.stopReason, "stop", asked.message.errorMessage);

	if (pi.uiRequests.length > 0) {
		// Agy 1.6+ ACP elicitation answered in-turn through Pi's RPC extension UI protocol.
		const askedChoice = pi.uiRequests.some(
			(req) =>
				/red|blue|prefer/i.test(req.title) ||
				(req.method === "select" && req.options.some((option) => /blue/i.test(option))) ||
				(req.method === "confirm" && /red|blue|prefer/i.test(req.message)),
		);
		assert.ok(askedChoice, `expected elicitation dialog to ask about red/blue, got: ${JSON.stringify(pi.uiRequests)}`);
		assert.match(asked.text, /blue/i);
		return;
	}

	assert.ok(pi.events.slice(start).some((e) => e.type === "tool_execution_start" && e.toolName === "agy_tool"));
	assert.match(asked.text, /red/i);

	const next = pi.events.length;
	await pi.client.prompt("Blue.");
	await pi.settled(next);
	const { message, text } = await pi.lastAssistant();
	assert.equal(message.stopReason, "stop", message.errorMessage);
	assert.match(text, /blue/i);
});
