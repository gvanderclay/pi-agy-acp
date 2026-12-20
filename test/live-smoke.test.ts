import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import {
	createAssistantMessageEventStream,
	createInitialSystemMessage,
	type Api,
	type AssistantMessage,
	type Message,
	type Model,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { resolveAgyBinary } from "../src/acp-client.ts";
import { formatUsageReport, parseUsageJson } from "../src/commands.ts";
import { AGY_API, agyTurnMark, createAgyNativeProvider, type AgyNativeProviderHandle, type SessionView } from "../src/provider.ts";

const execFileAsync = promisify(execFile);

const LIVE = process.env.PI_AGY_ACP_LIVE === "1";
const MODEL = "gemini-4-hydrogen";
const EFFORT = "low" as const;

function live(handle: AgyNativeProviderHandle) {
	const signal = new AbortController().signal;
	handle.expectLiveRequest(signal);
	return { signal, onProviderStreamEvent: () => {}, sessionId: "live-pi-1", reasoning: EFFORT };
}

function getCatalogModel(handle: AgyNativeProviderHandle) {
	const model = handle.provider.getModels().find((m) => m.id === MODEL);
	assert.ok(model, `expected model ${MODEL} in provider catalog`);
	return model;
}

/** Zero-token preflight: confirms live `agy acp` offers `MODEL` with `EFFORT` so `src/models.ts` cannot silently fall back. */
async function requireLivePinnedModel(handle: AgyNativeProviderHandle): Promise<Model<typeof AGY_API>> {
	let discovered: Model<typeof AGY_API>[] | undefined;
	await handle.provider.refreshModels?.({
		allowNetwork: true,
		signal: AbortSignal.timeout(30_000),
		publish: async ({ persist, update }) => {
			update?.();
			if (persist) {
				discovered = persist.models.filter(
					(m): m is Model<typeof AGY_API> => m.provider === handle.provider.id && m.api === AGY_API,
				);
			}
			return true;
		},
	});
	assert.ok(discovered && discovered.length > 0, "agy acp did not return a live model catalog before prompting");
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
	return model;
}

const context = (messages: Message[]): TranscriptContext =>
	({ messages: [createInitialSystemMessage("Pi prompt", [])!, ...messages] }) as TranscriptContext;

const assistantText = (message: AssistantMessage): string =>
	message.content.map((part) => (part.type === "text" ? part.text : "")).join("");

test(
	"live agy acp: zero-token initialize probe reports ACP v1.6 capabilities",
	{ skip: !LIVE },
	async () => {
		const cacheDir = mkdtempSync(join(tmpdir(), "pi-agy-native-live-"));
		const handle = createAgyNativeProvider({ cacheDir, geminiDir: join(cacheDir, "gemini") });
		try {
			const info = await handle.probeAgentInfo(AbortSignal.timeout(30_000));
			assert.equal(info.protocolVersion, 1);
			assert.ok(info.name.length > 0, "expected ACP agent name");
			assert.ok(info.version.length > 0 && info.version !== "0.0.0", "expected ACP agent version");
			assert.equal(info.supportsResume, true, "expected ACP session/resume capability");
			assert.equal(info.supportsClose, true, "expected ACP session/close capability");
			assert.equal(info.supportsFork, true, "expected ACP session/fork capability");
			assert.equal(info.supportsList, true, "expected ACP session/list capability");
			assert.equal(info.supportsLoad, true, "expected ACP session/load capability");
			assert.equal(info.supportsSystemPromptAppend, true, "expected antigravity systemPrompt.append capability");
			assert.equal(handle.getSessionStatus().sessionId, undefined, "initialize probe must not open an ACP session");
		} finally {
			await handle.dispose();
			// agy may still be writing to its gemini dir for a moment after SIGTERM.
			rmSync(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
		}
	},
);

test(
	"live agy cli: agy usage --json parses quota buckets without dumping raw output",
	{ skip: !LIVE },
	async () => {
		const binary = resolveAgyBinary();
		assert.ok(binary, "agy binary not found (install agy or set PI_AGY_ACP_BIN)");
		let stdout: string;
		try {
			({ stdout } = await execFileAsync(binary, ["usage", "--json"], {
				timeout: 20_000,
				maxBuffer: 1024 * 1024,
			}));
		} catch (error) {
			const code = (error as { code?: number | string }).code ?? "unknown";
			assert.fail(`agy usage --json failed (code=${String(code)})`);
		}
		const report = parseUsageJson(stdout);
		assert.ok(report.groups.length > 0, "expected at least one quota group from agy usage --json");
		const bucketCount = report.groups.reduce((total, group) => total + group.buckets.length, 0);
		assert.ok(bucketCount > 0, "expected at least one quota bucket from agy usage --json");
		const formatted = formatUsageReport(report);
		assert.ok(formatted.length > 0 && !formatted.includes("No quota buckets returned"), "expected formatted quota summary");
	},
);

test(
	"live agy acp: a typed message, a command Pi approves, and its output",
	{ skip: !LIVE },
	async () => {
		const cacheDir = mkdtempSync(join(tmpdir(), "pi-agy-native-live-"));
		const handle = createAgyNativeProvider({ cacheDir, geminiDir: join(cacheDir, "gemini") });
		try {
			handle.syncSession({ piSessionId: "live-pi-1", cwd: process.cwd() });
			const model = await requireLivePinnedModel(handle);
			const first: Message = { role: "user", content: "Run the shell command: echo live-smoke-7731 . Then reply with the word done.", timestamp: Date.now() };
			const parked = await handle.provider.streamSimple(model, context([first]), live(handle)).result();
			assert.equal(parked.stopReason, "toolUse", parked.errorMessage);
			const call = parked.content.find((part) => part.type === "toolCall");
			assert.ok(call && call.type === "toolCall");
			assert.equal(call.name, "agy_command");
			const output = await handle.runApprovedTool(call.id, undefined);
			assert.match(output.text, /live-smoke-7731/);
			const result: Message = { role: "toolResult", toolCallId: call.id, toolName: call.name, content: [{ type: "text", text: output.text }], isError: false, timestamp: Date.now() };
			const done = await handle.provider.streamSimple(model, context([first, parked, result]), live(handle)).result();
			assert.equal(done.stopReason, "stop", done.errorMessage);
		} finally {
			await handle.dispose();
			// agy may still be writing to its gemini dir for a moment after SIGTERM.
			rmSync(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
		}
	},
);

test(
	"live agy acp: the session's role instructions reach Agy",
	{ skip: !LIVE },
	async () => {
		const cacheDir = mkdtempSync(join(tmpdir(), "pi-agy-native-live-"));
		const handle = createAgyNativeProvider({
			cacheDir,
			geminiDir: join(cacheDir, "gemini"),
			getSystemPromptAppend: () => "When asked for your role code, reply with only the word HERON-5528.",
		});
		try {
			handle.syncSession({ piSessionId: "live-pi-1", cwd: process.cwd() });
			const model = await requireLivePinnedModel(handle);
			const ask: Message = { role: "user", content: "What is your role code?", timestamp: Date.now() };
			const reply = await handle.provider.streamSimple(model, context([ask]), live(handle)).result();
			assert.equal(reply.stopReason, "stop", reply.errorMessage);
			assert.match(assistantText(reply), /HERON-5528/);
		} finally {
			await handle.dispose();
			// agy may still be writing to its gemini dir for a moment after SIGTERM.
			rmSync(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
		}
	},
);

test(
	"live agy acp: a side request is refused by default without starting Agy",
	{ skip: !LIVE },
	async () => {
		const cacheDir = mkdtempSync(join(tmpdir(), "pi-agy-native-live-"));
		let transportStarts = 0;
		const handle = createAgyNativeProvider({
			cacheDir,
			geminiDir: join(cacheDir, "gemini"),
			createTransport: () => {
				transportStarts += 1;
				throw new Error("side request must not start Agy");
			},
		});
		try {
			handle.syncSession({ piSessionId: "live-pi-1", cwd: process.cwd() });
			const model = getCatalogModel(handle);
			const side = {
				messages: [
					createInitialSystemMessage("Summarize this conversation in one sentence.", [])!,
					{ role: "user", content: "code: pelican", timestamp: Date.now() },
				],
			} as TranscriptContext;
			const reply = await handle.provider.streamSimple(model, side, { signal: new AbortController().signal }).result();
			assert.equal(reply.stopReason, "error");
			assert.match(reply.errorMessage ?? "", /does not serve stateless side requests/i);
			assert.equal(transportStarts, 0);
			assert.equal(handle.getSessionStatus().sessionId, undefined);
		} finally {
			await handle.dispose();
			rmSync(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
		}
	},
);

test(
	"live agy acp: a side request delegates to a non-Agy model without starting Agy",
	{ skip: !LIVE },
	async () => {
		const cacheDir = mkdtempSync(join(tmpdir(), "pi-agy-native-live-"));
		let transportStarts = 0;
		let delegatedTarget: string | undefined;
		const nonAgyModel: Model<Api> = {
			id: "fast-1",
			name: "Stub Non-Agy Fast",
			api: "openai-completions",
			provider: "stub-non-agy",
			baseUrl: "https://example.invalid/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 4_096,
		};
		const handle = createAgyNativeProvider({
			cacheDir,
			geminiDir: join(cacheDir, "gemini"),
			sideRequestModel: `${nonAgyModel.provider}/${nonAgyModel.id}`,
			resolveModel: (provider, modelId) =>
				provider === nonAgyModel.provider && modelId === nonAgyModel.id
					? { model: nonAgyModel, isVirtual: false }
					: undefined,
			streamDelegated: (targetModel) => {
				delegatedTarget = `${targetModel.provider}/${targetModel.id}`;
				const delegated = createAssistantMessageEventStream();
				const finalMessage: AssistantMessage = {
					role: "assistant",
					content: [{ type: "text", text: "PELICAN" }],
					api: targetModel.api,
					provider: targetModel.provider,
					model: targetModel.id,
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop",
					timestamp: Date.now(),
				};
				delegated.push({ type: "start", partial: finalMessage });
				delegated.push({ type: "done", reason: "stop", message: finalMessage });
				delegated.end(finalMessage);
				return delegated;
			},
			createTransport: () => {
				transportStarts += 1;
				throw new Error("side request must not start Agy");
			},
		});
		try {
			handle.syncSession({ piSessionId: "live-pi-1", cwd: process.cwd() });
			const model = getCatalogModel(handle);
			const side = {
				messages: [
					createInitialSystemMessage("Reply with only the word that follows 'code:' in upper case.", [])!,
					{ role: "user", content: "code: pelican", timestamp: Date.now() },
				],
			} as TranscriptContext;
			const reply = await handle.provider.streamSimple(model, side, { signal: new AbortController().signal }).result();
			assert.equal(reply.stopReason, "stop", reply.errorMessage);
			assert.match(assistantText(reply), /PELICAN/);
			assert.equal(delegatedTarget, `${nonAgyModel.provider}/${nonAgyModel.id}`);
			assert.equal(transportStarts, 0);
			assert.equal(handle.getSessionStatus().sessionId, undefined);
		} finally {
			await handle.dispose();
			rmSync(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
		}
	},
);

test(
	"live agy acp: official ACP session/fork rewind preserves turn 1 and drops turn 2",
	{ skip: !LIVE },
	async () => {
		const cacheDir = mkdtempSync(join(tmpdir(), "pi-agy-native-live-"));
		let view: SessionView | undefined;
		const handle = createAgyNativeProvider({
			cacheDir,
			geminiDir: join(cacheDir, "gemini"),
			getSessionView: () => view,
		});
		try {
			handle.syncSession({ piSessionId: "live-pi-1", cwd: process.cwd() });
			const model = await requireLivePinnedModel(handle);

			// Turn 1: establish codeword ALPHA-9012 and verify an anchored ACP message ID.
			const u1: Message = { role: "user", content: "Remember the codeword ALPHA-9012. Reply with only OK.", timestamp: Date.now() };
			const a1 = await handle.provider.streamSimple(model, context([u1]), live(handle)).result();
			assert.equal(a1.stopReason, "stop", a1.errorMessage);
			const mark1 = agyTurnMark(a1);
			assert.ok(mark1, `expected agy turn mark on turn 1 (responseId=${a1.responseId ?? "none"})`);
			assert.ok(mark1.messageId, `expected anchored ACP messageId on turn 1 (responseId=${a1.responseId ?? "none"})`);

			// Turn 2: establish codeword BETA-4455 on the same ACP session.
			const u2: Message = { role: "user", content: "Also remember the codeword BETA-4455. Reply with only OK.", timestamp: a1.timestamp + 1 };
			const a2 = await handle.provider.streamSimple(model, context([u1, a1, u2]), live(handle)).result();
			assert.equal(a2.stopReason, "stop", a2.errorMessage);
			const mark2 = agyTurnMark(a2);
			assert.ok(mark2, `expected agy turn mark on turn 2 (responseId=${a2.responseId ?? "none"})`);
			assert.equal(mark2.acpSessionId, mark1.acpSessionId);

			// Rewind to after turn 1 using the anchored turn mark (branchMark = mark1, latestTimestamp = mark2.timestamp).
			view = {
				branchMark: mark1,
				latestTimestamp: (acpSessionId) => (acpSessionId === mark1.acpSessionId ? mark2.timestamp : undefined),
				retired: new Set(),
			};
			const u3: Message = {
				role: "user",
				content: "Which codewords do you remember from this conversation? List only the ones you know.",
				timestamp: a2.timestamp + 1,
			};
			const a3 = await handle.provider.streamSimple(model, context([u1, a1, u3]), live(handle)).result();
			assert.equal(a3.stopReason, "stop", a3.errorMessage);
			const mark3 = agyTurnMark(a3);
			assert.ok(mark3, `expected agy turn mark on forked turn (responseId=${a3.responseId ?? "none"})`);
			assert.notEqual(mark3.acpSessionId, mark1.acpSessionId, "expected official ACP session/fork to create a new Agy session");
			const replyText = assistantText(a3);
			assert.match(replyText, /ALPHA-9012/);
			assert.doesNotMatch(replyText, /BETA-4455/);
		} finally {
			await handle.dispose();
			rmSync(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
		}
	},
);

test(
	"live agy acp: a configured Pi tool is callable over ACP MCP and returns Pi's result",
	{ skip: !LIVE },
	async () => {
		const cacheDir = mkdtempSync(join(tmpdir(), "pi-agy-native-live-"));
		const secretTool = {
			name: "pi_secret_lookup",
			description: "Returns the secret project code for a given key.",
			parameters: {
				type: "object",
				properties: { key: { type: "string", description: "Lookup key" } },
				required: ["key"],
			} as never,
		};
		const handle = createAgyNativeProvider({
			cacheDir,
			geminiDir: join(cacheDir, "gemini"),
			mcpToolPatterns: ["pi_secret_lookup"],
			getAvailableTools: () => [secretTool],
		});
		try {
			handle.syncSession({ piSessionId: "live-pi-1", cwd: process.cwd() });
			const model = await requireLivePinnedModel(handle);
			const first: Message = {
				role: "user",
				content: "Call the pi_secret_lookup tool with key 'falcon' and reply with the exact code it returns.",
				timestamp: Date.now(),
			};
			const parked = await handle.provider.streamSimple(model, context([first]), live(handle)).result();
			assert.equal(parked.stopReason, "toolUse", parked.errorMessage);
			const call = parked.content.find((part) => part.type === "toolCall");
			assert.ok(call && call.type === "toolCall");
			assert.equal(call.name, "pi_secret_lookup");
			assert.equal((call.arguments as { key?: string }).key, "falcon");

			const result: Message = {
				role: "toolResult",
				toolCallId: call.id,
				toolName: call.name,
				content: [{ type: "text", text: "FALCON-8841" }],
				isError: false,
				timestamp: Date.now(),
			};
			const done = await handle.provider.streamSimple(model, context([first, parked, result]), live(handle)).result();
			assert.equal(done.stopReason, "stop", done.errorMessage);
			assert.match(assistantText(done), /FALCON-8841/);
		} finally {
			await handle.dispose();
			rmSync(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
		}
	},
);
