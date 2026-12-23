import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { normalizeContext, type AssistantMessage, type Message, type UserMessage } from "@earendil-works/pi-ai";
import { loadAgyNativeConfig, selectMcpTools } from "../src/config.ts";
import { BASELINE_MODELS, createAgyNativeProvider, type AgyNativeProviderHandle } from "../src/provider.ts";
import { newAssistantMessage } from "../src/stream-writer.ts";
import { assertValidAgySpawnArgs, describeAgyHandoff, validateTurnContinuity } from "../src/tos-policy.ts";

const neon = BASELINE_MODELS.find((model) => model.id === "gemini-4-neon")!;
const carbon = BASELINE_MODELS.find((model) => model.id === "gemini-4-carbon")!;
const user = (content: string, timestamp: number): UserMessage => ({ role: "user", content, timestamp });
const agy: AssistantMessage = { ...newAssistantMessage(neon), responseId: "agy:original", timestamp: 2, stopReason: "stop" };
const foreign: AssistantMessage = { ...agy, provider: "another", model: "other", responseId: undefined, timestamp: 4 };

function send(handle: AgyNativeProviderHandle, messages: Message[], model = neon, reasoning: "low" | "high" = "low") {
	const signal = new AbortController().signal;
	handle.expectLiveRequest(signal);
	return handle.provider.streamSimple(model, normalizeContext({ messages }), {
		sessionId: "pi", signal, reasoning, onProviderStreamEvent: () => {},
	}).result();
}

test("runtime sources don't inject history, exclude defaults, access OAuth files or SQLite, or spoof SSH", () => {
	const src = join(import.meta.dirname, "..");
	const files = (dir: string): string[] => readdirSync(join(src, dir), { withFileTypes: true }).flatMap((entry) => {
		const file = join(dir, entry.name);
		if (!entry.isDirectory()) return /\.tsx?$/.test(file) ? [file] : [];
		return ["node_modules", "test"].includes(entry.name) ? [] : files(file);
	});
	for (const file of [...files("src"), ...files("roam")]) {
		const source = readFileSync(join(src, file), "utf8");
		assert.doesNotMatch(source, /conversation_(history|context)|excludeDefaultComponents|SSH_CONNECTION|\bsqlite3?\b/i, file);
		assert.doesNotMatch(source, /oauth[_-]?(creds?|credentials?|tokens?)|(?:access[_-]?|refresh[_-]?)?tokens?\.json|credentials\.json/i, file);
		if (file !== join("src", "tos-policy.ts")) {
			assert.doesNotMatch(source, /--agent\b|--dangerously-skip-permissions|--include-default-customizations=false/, file);
		}
	}
});

test("stock Agy launch cannot replace the agent, bypass permissions or disable defaults", () => {
	for (const flags of [
		["--agent", "alternate"], ["--agent=alternate"], ["--dangerously-skip-permissions"],
		["--dangerously-skip-permissions=true"], ["--include-default-customizations=false"],
		["--include-default-customizations", "false"],
	]) {
		assert.throws(() => assertValidAgySpawnArgs(["acp", ...flags]), /Forbidden/);
	}
	assertValidAgySpawnArgs(["acp", "--sandbox", "--include-default-customizations=true"]);
});

test("even a wildcard MCP allowlist cannot project Pi builtins or Agy approval tools", () => {
	const tool = (name: string) => ({ name, description: name, parameters: { type: "object", properties: {} } });
	const tools = [
		...["read", "write", "edit", "bash", "codemode", "grep", "find", "ls", "agy_command", "agy_future"].map(tool),
		{ ...tool("future_builtin"), sourceInfo: { source: "builtin" } },
		tool("session_mail_send"),
	];
	assert.deepEqual(selectMcpTools(tools, ["*"]).map((entry) => entry.name), ["session_mail_send"]);
});

test("sideRequestModel rejects agy-native, including mixed case and surrounding whitespace", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "agy-policy-config-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "agy-native.json");
	for (const sideRequestModel of ["agy-native/gemini-4-carbon", " AGY-Native/other "]) {
		writeFileSync(path, JSON.stringify({ sideRequestModel }));
		assert.equal(loadAgyNativeConfig(path).sideRequestModel, undefined);
	}
});

test("only user messages after the continued mark can become a follow-up prompt", () => {
	const mark = { acpSessionId: "original", timestamp: 2 };
	const users = [user("mail", 3), user("follow up", 4)];
	const conversation: Message[] = [user("prior", 1), user("at mark", 2), agy, {
		role: "toolResult", toolCallId: "approval", toolName: "read", content: [], isError: false, timestamp: 3,
	}, ...users];
	assert.deepEqual(validateTurnContinuity({ warm: false, conversation: users, mark: undefined }), { ok: true, unseenUsers: users });
	assert.deepEqual(validateTurnContinuity({ warm: true, conversation, mark }), { ok: true, unseenUsers: users });
	assert.equal(describeAgyHandoff(conversation), undefined);
	assert.deepEqual(validateTurnContinuity({ warm: false, conversation: users, mark }), {
		ok: false,
		reason: "Antigravity could not resume or fork this conversation without replaying history. Start a new Pi session (/new) to continue with Antigravity.",
	});
});

test("a retired parent stays pure without foreign answers, and detects intervening handoff after a foreign answer", () => {
	assert.equal(describeAgyHandoff([agy]), undefined);
	assert.equal(describeAgyHandoff([agy, foreign])?.kind, "intervening");
	assert.equal(describeAgyHandoff([user("hi", 1), foreign])?.kind, "initial");
});

test("an explicit incompatibleReason fails fast and prevents ACP startup", async (t) => {
	const incompatibleReason = "Session explicitly blocked";
	let starts = 0;
	const handle = createAgyNativeProvider({
		geminiDir: tmpdir(), cacheDir: tmpdir(), permissions: "agy",
		getSessionView: () => ({
			branchMark: { acpSessionId: "original", timestamp: agy.timestamp },
			latestTimestamp: () => agy.timestamp, retired: new Set(), incompatibleReason,
		}),
		createTransport: () => { starts++; throw new Error("unexpected transport"); },
	});
	t.after(() => handle.dispose());
	handle.syncSession({ piSessionId: "pi", cwd: tmpdir() });
	const reply = await send(handle, [user("continue", 5)]);
	assert.equal(reply.errorMessage, incompatibleReason);
	assert.equal(starts, 0);
});

test("cross-provider switches build bounded handoff slices without raw replay on normal turns", () => {
	const initial = validateTurnContinuity({
		warm: false,
		conversation: [user("first", 1), foreign, user("switch", 5)],
		mark: undefined,
	});
	assert.equal(initial.ok, true);
	assert.equal(initial.handoff?.kind, "initial");
	assert.deepEqual(initial.handoff?.messages, [user("first", 1), foreign]);
	assert.deepEqual(initial.unseenUsers, [user("switch", 5)]);

	const intervening = validateTurnContinuity({
		warm: true,
		conversation: [user("first", 1), agy, user("other", 3), foreign, user("back", 5)],
		mark: { acpSessionId: "original", timestamp: agy.timestamp },
	});
	assert.equal(intervening.ok, true);
	assert.equal(intervening.handoff?.kind, "intervening");
	assert.deepEqual(intervening.handoff?.messages, [user("other", 3), foreign]);
	assert.deepEqual(intervening.unseenUsers, [user("back", 5)]);

	// Tied timestamp foreign reply still triggers intervening handoff when anchor was compacted.
	const tied = validateTurnContinuity({
		warm: true,
		conversation: [{ ...foreign, timestamp: agy.timestamp }, user("switch", 5)],
		mark: { acpSessionId: "original", timestamp: agy.timestamp },
	});
	assert.equal(tied.ok, true);
	assert.equal(tied.handoff?.kind, "intervening");
	assert.deepEqual(tied.unseenUsers, [user("switch", 5)]);
});

for (const forwardSlashCommands of [false, true]) {
	test(`native model and thinking switches keep one ACP session (forwardSlashCommands=${forwardSlashCommands})`, async (t) => {
		const dir = mkdtempSync(join(tmpdir(), "agy-policy-acp-"));
		const binaryPath = join(dir, "fake-agy.mjs");
		const log = join(dir, "requests.jsonl");
		writeFileSync(binaryPath, `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const record = value => appendFileSync(${JSON.stringify(log)}, JSON.stringify(value) + "\\n");
const send = value => console.log(JSON.stringify({ jsonrpc: "2.0", ...value }));
const select = (id, values) => ({ id, category: id, type: "select", name: id, currentValue: values[0], options: values.map(value => ({ name: value, value })) });
const configOptions = [select("model", ["gemini-4-neon", "gemini-4-carbon"]), select("thought_level", ["low", "high"])];
record({ args: process.argv.slice(2) });
for await (const line of createInterface({ input: process.stdin })) {
	const { id, method, params } = JSON.parse(line);
	record({ method, params });
	let result = {};
	if (method === "initialize") result = { protocolVersion: 1, agentCapabilities: {} };
	if (method === "session/new") result = { sessionId: "native", configOptions };
	if (method === "session/set_config_option") {
		configOptions.find(option => option.id === params.configId).currentValue = params.value;
		result = { configOptions };
	}
	if (method === "session/prompt") {
		send({ method: "session/update", params: { sessionId: params.sessionId, update: {
			sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" }
		} } });
		result = { stopReason: "end_turn" };
	}
	send({ id, result });
}
`, { mode: 0o755 });
		const handle = createAgyNativeProvider({
			binaryPath, geminiDir: dir, cacheDir: dir, permissions: "agy", sandbox: true, forwardSlashCommands,
		});
		t.after(async () => {
			await handle.dispose();
			rmSync(dir, { recursive: true, force: true });
		});
		handle.syncSession({ piSessionId: "pi", cwd: dir });
		const first = user("/var/log/app.log", 1);
		const reply = await send(handle, [first]);
		assert.equal(reply.stopReason, "stop", reply.errorMessage);
		const messages = [first, { ...reply, timestamp: 2 }, user("Session Mail", 3), user("follow up", 4)];
		const next = await send(handle, messages, carbon);
		assert.equal(next.stopReason, "stop", next.errorMessage);
		const last = await send(handle, [...messages, next, user("/plan", next.timestamp + 1)], carbon, "high");
		assert.equal(last.stopReason, "stop", last.errorMessage);

		const [launch, ...requests] = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
		assertValidAgySpawnArgs(launch.args);
		const params = (method: string) => requests.filter((request) => request.method === method).map((request) => request.params);
		assert.equal(params("session/new").length, 1);
		assert.equal(params("session/resume").length, 0);
		assert.ok(params("session/set_config_option").some((p) => p.sessionId === "native" && p.configId === "model" && p.value === carbon.id));
		assert.ok(params("session/set_config_option").some((p) => p.sessionId === "native" && p.configId === "thought_level" && p.value === "high"));
		const prefix = forwardSlashCommands ? "" : "\u200b";
		assert.deepEqual(params("session/prompt").map(({ sessionId, prompt }) => [sessionId, prompt]), [
			["native", [{ type: "text", text: prefix + "/var/log/app.log" }]],
			["native", [{ type: "text", text: "Session Mail" }, { type: "text", text: "follow up" }]],
			["native", [{ type: "text", text: prefix + "/plan" }]],
		]);
	});
}
