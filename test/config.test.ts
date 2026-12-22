import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Tool } from "@earendil-works/pi-ai";
import { defaultConfig, loadAgyNativeConfig, matchToolPattern, selectMcpTools } from "../src/config.ts";
import { agyRoleInstructions } from "../src/provider.ts";

const makeTool = (name: string): Tool => ({ name, description: name, parameters: { type: "object", properties: {} } as never });

function loadConfig(t: { after: (fn: () => void) => void }, value: unknown, log?: (message: string) => void, warnings?: string[]) {
	const dir = mkdtempSync(join(tmpdir(), "pi-agy-config-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "agy-native.json");
	writeFileSync(file, JSON.stringify(value));
	return loadAgyNativeConfig(file, log, warnings);
}

test("loadAgyNativeConfig returns defaults when absent and parses valid overrides", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-agy-config-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	assert.deepEqual(loadAgyNativeConfig(join(dir, "missing.json")), defaultConfig());
	assert.deepEqual(defaultConfig(), {
		mcpTools: [],
		systemPromptSections: ["squire_delegate_task"],
		permissions: "pi",
		sandbox: false,
		processPerSession: true,
		idleReleaseMinutes: 30,
		mcpPreDetachMs: 0,
		mcpProgressIntervalMs: 15_000,
		watchdogIdleMs: 180_000,
		forwardSlashCommands: false,
		syncSessionTitle: true,
		additionalDirs: [],
		retryStormLimitMs: 60_000,
		warnOnCredits: true,
		captureSubagentToolOutput: false,
	});
	assert.equal(defaultConfig().sideRequestModel, undefined);
	assert.equal(defaultConfig().agyMode, undefined);
	assert.equal(defaultConfig().contextWindow, undefined);

	const config = loadConfig(t, {
		mcpTools: ["delegate", "delegation_*", "session_mail_*"],
		systemPromptSections: ["squire_delegate_task", "squire_parent_delegation"],
		permissions: "agy",
		sandbox: true,
		sideRequestModel: "openrouter/anthropic/claude-opus-4",
		agyMode: "accept-edits",
		processPerSession: false,
		idleReleaseMinutes: 0,
		mcpPreDetachMs: 60_000,
		mcpProgressIntervalMs: 5_000,
		watchdogIdleMs: 90_000,
		contextWindow: 200_000,
		forwardSlashCommands: true,
		syncSessionTitle: false,
		additionalDirs: ["/tmp/extra"],
		retryStormLimitMs: 45_000,
		warnOnCredits: false,
		captureSubagentToolOutput: true,
	});
	assert.deepEqual(config, {
		mcpTools: ["delegate", "delegation_*", "session_mail_*"],
		systemPromptSections: ["squire_delegate_task", "squire_parent_delegation"],
		permissions: "agy",
		sandbox: true,
		sideRequestModel: "openrouter/anthropic/claude-opus-4",
		agyMode: "accept-edits",
		processPerSession: false,
		idleReleaseMinutes: 0,
		mcpPreDetachMs: 60_000,
		mcpProgressIntervalMs: 5_000,
		watchdogIdleMs: 90_000,
		contextWindow: 200_000,
		forwardSlashCommands: true,
		syncSessionTitle: false,
		additionalDirs: ["/tmp/extra"],
		retryStormLimitMs: 45_000,
		warnOnCredits: false,
		captureSubagentToolOutput: true,
	});

	for (const agyMode of ["default", "accept-edits", "auto", "plan"]) {
		assert.equal(loadConfig(t, { agyMode }).agyMode, agyMode);
	}
});

test("loadAgyNativeConfig clamps bounded fields and falls back on invalid values", (t) => {
	const low = loadConfig(t, { mcpPreDetachMs: 1, mcpProgressIntervalMs: 0, contextWindow: 1 });
	assert.equal(low.mcpPreDetachMs, 5_000);
	assert.equal(low.mcpProgressIntervalMs, 1_000);
	assert.equal(low.contextWindow, 65_537);

	const high = loadConfig(t, { mcpPreDetachMs: 999_999, mcpProgressIntervalMs: 999_999, contextWindow: 9_999_999 });
	assert.equal(high.mcpPreDetachMs, 175_000);
	assert.equal(high.mcpProgressIntervalMs, 60_000);
	assert.equal(high.contextWindow, 1_048_576);

	const fractional = loadConfig(t, { mcpPreDetachMs: 60_000.6, mcpProgressIntervalMs: 5_000.2, contextWindow: 100_000.7 });
	assert.equal(fractional.mcpPreDetachMs, 60_001);
	assert.equal(fractional.mcpProgressIntervalMs, 5_000);
	assert.equal(fractional.contextWindow, 100_001);

	const invalid = loadConfig(t, {
		processPerSession: "no",
		idleReleaseMinutes: -5,
		mcpPreDetachMs: "fast",
		mcpProgressIntervalMs: null,
		contextWindow: "large",
		forwardSlashCommands: 1,
		agyMode: "yolo",
	});
	assert.equal(invalid.processPerSession, true);
	assert.equal(invalid.idleReleaseMinutes, 30);
	assert.equal(invalid.mcpPreDetachMs, 0);
	assert.equal(invalid.mcpProgressIntervalMs, 15_000);
	assert.equal(loadConfig(t, { mcpPreDetachMs: 0 }).mcpPreDetachMs, 0);
	assert.equal(invalid.contextWindow, undefined);
	assert.equal(invalid.forwardSlashCommands, false);
	assert.equal(invalid.agyMode, undefined);

	assert.equal(loadConfig(t, { idleReleaseMinutes: 1.5 }).idleReleaseMinutes, 30);
	assert.equal(loadConfig(t, { idleReleaseMinutes: 0 }).idleReleaseMinutes, 0);
	assert.equal(loadConfig(t, { idleReleaseMinutes: "10" }).idleReleaseMinutes, 30);
	assert.equal(loadConfig(t, { watchdogIdleMs: 0 }).watchdogIdleMs, 0);
	assert.equal(loadConfig(t, { watchdogIdleMs: 1 }).watchdogIdleMs, 10_000);
	assert.equal(loadConfig(t, { watchdogIdleMs: 9_999_999 }).watchdogIdleMs, 3_600_000);
	assert.equal(loadConfig(t, { watchdogIdleMs: "slow" }).watchdogIdleMs, 180_000);

	const warnings: string[] = [];
	loadConfig(t, { agyMode: "yolo", sideRequestModel: "agy-native/gemini-4-neon" }, undefined, warnings);
	assert.equal(warnings.length, 2);
	assert.match(warnings[0] ?? "", /sideRequestModel/);
	assert.match(warnings[1] ?? "", /agyMode/);
});

test("loadAgyNativeConfig accepts provider/model sideRequestModel values and rejects agy-native with a warning", (t) => {
	const logs: string[] = [];
	const rejected = loadConfig(t, { sideRequestModel: "agy-native/gemini-4-neon" }, (message) => logs.push(message));
	assert.equal(rejected.sideRequestModel, undefined);
	assert.equal(logs.length, 1);
	assert.match(logs[0] ?? "", /sideRequestModel/);
	assert.match(logs[0] ?? "", /agy-native/);

	const mixedCase = loadConfig(t, { sideRequestModel: " Agy-Native/gemini-4-neon " }, (message) => logs.push(message));
	assert.equal(mixedCase.sideRequestModel, undefined);
	assert.equal(logs.length, 2);

	for (const invalid of ["", "no-slash", "/missing-provider", "provider/", "has space/model", 42]) {
		assert.equal(loadConfig(t, { sideRequestModel: invalid }).sideRequestModel, undefined);
	}
	assert.equal(loadConfig(t, { sideRequestModel: "anthropic/claude-opus-4" }).sideRequestModel, "anthropic/claude-opus-4");
	assert.equal(loadConfig(t, { sideRequestModel: " openrouter/anthropic/claude " }).sideRequestModel, "openrouter/anthropic/claude");
});

test("selectMcpTools matches globs and always excludes reserved Pi and agy_* tools", () => {
	assert.equal(matchToolPattern("delegation_*", "delegation_status"), true);
	assert.equal(matchToolPattern("delegation_*", "delegate"), false);

	const all = [
		makeTool("read"),
		makeTool("write"),
		makeTool("edit"),
		makeTool("bash"),
		makeTool("codemode"),
		makeTool("grep"),
		makeTool("find"),
		makeTool("ls"),
		makeTool("agy_command"),
		makeTool("agy_tool"),
		makeTool("delegate"),
		makeTool("delegation_status"),
		makeTool("session_mail_send"),
		makeTool("set_session_name"),
	];

	assert.deepEqual(
		selectMcpTools(all, ["*"]).map((t) => t.name),
		["delegate", "delegation_status", "session_mail_send", "set_session_name"],
	);
	assert.deepEqual(selectMcpTools(all, ["grep", "find", "ls"]), []);
	assert.deepEqual(
		selectMcpTools(all, ["delegate", "delegation_*"]).map((t) => t.name),
		["delegate", "delegation_status"],
	);
	assert.deepEqual(
		selectMcpTools(
			[
				makeTool("delegate"),
				{ ...makeTool("future_builtin"), sourceInfo: { source: "builtin", path: "builtin:future_builtin" } } as unknown as Tool,
			],
			["*"],
		).map((t) => t.name),
		["delegate"],
	);
});

test("agyRoleInstructions forwards configured system prompt sections in order", () => {
	const text = agyRoleInstructions(
		{
			appendSystemPrompt: "Extra role.",
			sections: {
				squire_delegate_task: "Delegate task.",
				squire_parent_delegation: "Parent delegation guide.",
				unrelated: "Skip me.",
			},
		},
		["squire_delegate_task", "squire_parent_delegation"],
	);
	assert.equal(text, "Delegate task.\n\nParent delegation guide.\n\nExtra role.");
});
