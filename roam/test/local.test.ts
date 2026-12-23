import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ProviderId } from "@earendil-works/pi-roam/v1/providers";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import type { AgyLaunch } from "../contract.ts";
import { agyArgs, agyProfile } from "../launch.ts";
import { childEnv, gatePaths, localRead, prepareLocal } from "../local.ts";

function project(t: TestContext) {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "agy owner's home-")));
	t.after(() => rmSync(home, { force: true, recursive: true }));
	const session = ids.session("private");
	const profile = agyProfile(home, session);
	const binary = join(home, ".local/bin/agy");
	const folder = join(home, "project");
	mkdirSync(folder);
	mkdirSync(dirname(binary), { recursive: true });
	writeFileSync(binary, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
	const launch: AgyLaunch = {
		session, owner: ids.person("owner"), provider: "test" as ProviderId, folder, profile, binary, args: agyArgs(profile),
	};
	return { ...gatePaths(profile), home, launch };
}

test("managed command denies without a gate, on a dead gate, and when the script is missing", (t) => {
	const { launch, hooksPath, scriptPath } = project(t);
	prepareLocal(launch);
	const command = JSON.parse(readFileSync(hooksPath, "utf8"))["pi-gate"].PreToolUse[0].hooks[0].command;
	const run = (env: Record<string, string>) => JSON.parse(execFileSync("/bin/sh", ["-c", command], {
		encoding: "utf8", input: JSON.stringify({ hookEventName: "PreToolUse" }), stdio: ["pipe", "pipe", "ignore"], env,
	}));
	assert.equal(run({}).decision, "deny");
	assert.equal(run({ PI_AGY_GATE_URL: "http://127.0.0.1:0/closed" }).decision, "deny");
	rmSync(scriptPath);
	assert.equal(run({}).decision, "deny");
});

test("alternate binaries, profiles, arguments, hooks, workspace MCP and linked hook files are refused", (t) => {
	const { launch, home, hooksPath } = project(t);
	assert.throws(() => prepareLocal({ ...launch, binary: join(home, "other") }));
	assert.throws(() => prepareLocal({ ...launch, folder: home }));
	assert.throws(() => prepareLocal({ ...launch, profile: join(home, ".pi/agent/agy-native") }));
	assert.throws(() => prepareLocal({ ...launch, args: [...launch.args, "--add-dir", home] }));
	const workspace = join(launch.folder, ".agents");
	mkdirSync(workspace);
	for (const file of ["mcp_config.json", "hooks.json"]) {
		writeFileSync(join(workspace, file), "{}");
		assert.throws(() => prepareLocal(launch));
		rmSync(join(workspace, file));
	}
	mkdirSync(dirname(hooksPath), { recursive: true, mode: 0o700 });
	writeFileSync(hooksPath, '{"unmanaged":{}}');
	assert.throws(() => prepareLocal(launch));
	rmSync(hooksPath);
	symlinkSync(launch.binary, hooksPath);
	assert.throws(() => prepareLocal(launch));
});

test("child environment overrides parent variables and carries only the managed gate", (t) => {
	const { launch, home } = project(t);
	const original = process.env;
	try {
		process.env = { HOME: "/other", NODE_OPTIONS: "example", AGY_ROAM_LAUNCH: "example", TEST_ENV: "example" };
		const url = "http://127.0.0.1:1234/token";
		const env = childEnv(launch, url);
		assert.equal(env.HOME, home);
		assert.equal(env.PI_AGY_GATE_URL, url);
		assert.ok(!Object.values(env).includes("example"));
		assert.ok(Object.keys(process.env).every((name) => name in env));
		assert.throws(() => childEnv(launch, ""));
		assert.throws(() => childEnv(launch, "http://other:1234/token"));
	} finally {
		process.env = original;
	}
});

test("only unambiguous reads of real files inside the trusted folder can be presented", (t) => {
	const { launch: { folder, binary } } = project(t);
	const path = join(folder, "notes");
	writeFileSync(path, "text");
	symlinkSync(path, join(folder, "link"));
	const read = (args: Record<string, unknown>, toolName = "read_file") => localRead(folder, {
		toolName, args, toolCallId: "call", conversationId: "session",
	});
	assert.deepEqual(read({ Path: path, StartLine: 3, EndLine: 7 }), { path, offset: 3, limit: 5 });
	assert.deepEqual(read({ AbsolutePath: path }, "view_file"), { path });
	for (const Path of [binary, folder, "notes", join(folder, "link"), `${folder}/../project/notes`]) assert.equal(read({ Path }), undefined);
	for (const extra of [{ BypassSandbox: true }, { AbsolutePath: path }, { StartLine: 0 }, { EndLine: 1, StartLine: 2 }]) {
		assert.equal(read({ Path: path, ...extra }), undefined);
	}
	for (const tool of ["run_command", "edit_file", "invoke_subagent", "unknown"]) assert.equal(read({ Path: path }, tool), undefined);
});
