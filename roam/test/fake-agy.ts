/** Stand-in for `agy acp`, launched only via the executable in the test server's private home. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, existsSync, readFileSync, watch } from "node:fs";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";

const [, , executable, ...argv] = process.argv;
const home = process.env.HOME!;
assert.equal(executable, join(home, ".local/bin/agy"));
assert.equal(process.cwd(), join(home, "project"));
assert.match(process.env.PI_AGY_GATE_URL ?? "", /^http:\/\/127\.0\.0\.1:\d+\/[\w-]+$/);
assert.ok(!process.env.AGY_ROAM_LAUNCH);
const profile = argv[argv.indexOf("--gemini-dir") + 1]!;
assert.equal(profile, join(home, ".config/pi/agy-roam", basename(profile)));
const trace = (event: unknown) => appendFileSync(join(home, "trace.jsonl"), JSON.stringify(event) + "\n");
const send = (frame: object) => console.log(JSON.stringify({ jsonrpc: "2.0", ...frame }));
const sessionId = "fake-1";
const update = (value: object) => send({ method: "session/update", params: { sessionId, update: value } });
const chunk = (text: string) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
const model = "gemini-4-neon";
const configOptions = [{
	id: "model", name: "Model", category: "model", type: "select", currentValue: model,
	options: [{ value: model, name: "Gemini 4 Neon" }],
}];

/** Run the installed PreToolUse hook just like the CLI. No read (even of the test file) until its decision. */
function readNotes() {
	const path = join(process.cwd(), "notes.txt");
	const hooks = JSON.parse(readFileSync(join(profile, "config/hooks.json"), "utf8"));
	const command = hooks["pi-gate"].PreToolUse[0].hooks[0].command;
	const toolCall = { id: "native-read", name: "read_file", args: { Path: path } };
	const input = JSON.stringify({ hookEventName: "PreToolUse", conversationId: sessionId, rootConversationId: sessionId, toolCall });
	const { decision } = JSON.parse(execFileSync("/bin/sh", ["-c", command], { input, encoding: "utf8" }));
	trace({ decision });
	if (decision === "auto_approve") {
		trace({ read: path });
		const output = readFileSync(path, "utf8");
		update({ sessionUpdate: "tool_call_update", toolCallId: toolCall.id, status: "completed", rawOutput: { output } });
		chunk("Read complete.");
	} else {
		chunk("Read denied.");
	}
}

trace({ argv });
let pending: number | string | undefined;
let reply = 0;
for await (const line of createInterface({ input: process.stdin })) {
	const { id, method, params } = JSON.parse(line);
	trace({ method, params });
	switch (method) {
		case "initialize":
			send({ id, result: {
				protocolVersion: 1,
				agentInfo: { name: "Antigravity ACP Server", version: "1.6.3" },
				agentCapabilities: {
					sessionCapabilities: { resume: {}, close: {} },
					_meta: { antigravity: { systemPrompt: { append: true } } },
				},
				authMethods: [],
			} });
			break;
		case "session/new":
		case "session/resume":
			send({ id, result: { sessionId, configOptions } });
			break;
		case "session/set_config_option":
			assert.equal(params.configId, "model");
			assert.equal(params.value, model);
			send({ id, result: { configOptions } });
			break;
		case "session/prompt": {
			assert.equal(params.sessionId, sessionId);
			const text = params.prompt.at(-1).text;
			if (text === "Stop me") {
				pending = id;
				chunk("Still working");
				break;
			}
			if (text === "Read notes") {
				readNotes();
			} else {
				// A live partial must reach the signed-in reader before the rest of the reply can exist.
				const release = join(home, `continue-${++reply}`);
				const changes = watch(home);
				try {
					chunk("Reply to ");
					while (!existsSync(release)) await once(changes, "change");
				} finally {
					changes.close();
				}
				chunk(text);
			}
			send({ id, result: { stopReason: "end_turn" } });
			break;
		}
		case "session/cancel":
			assert.ok(pending != null);
			send({ id: pending, result: { stopReason: "cancelled" } });
			pending = undefined;
			break;
		case "session/close":
			send({ id, result: {} });
			break;
		default:
			send({ id, error: { code: -32601, message: `Unexpected method: ${method}` } });
	}
}
