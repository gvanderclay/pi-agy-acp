import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { GATE_URL_ENV, GateServer, HOOK_ENTRY_NAME, installHook, uninstallHook } from "../src/hook-gate.ts";

function tempDir(t: { after: (fn: () => void) => void }): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-agy-gate-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function postRaw(url: string, body: string | Buffer, headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
	return new Promise((resolvePromise, rejectPromise) => {
		const req = httpRequest(url, { method: "POST", headers: { "content-type": "application/json", ...headers } }, (res) => {
			let out = "";
			res.setEncoding("utf8");
			res.on("data", (chunk) => (out += chunk));
			res.on("end", () => resolvePromise({ status: res.statusCode ?? 0, body: out }));
		});
		req.on("error", rejectPromise);
		req.end(body);
	});
}

/** Runs the installed hook command the way Agy does: hook input on stdin, decision on stdout. */
function runHook(hooksPath: string, input: unknown, env: Record<string, string>): Promise<unknown> {
	const config = JSON.parse(readFileSync(hooksPath, "utf8"));
	const command: string = config[HOOK_ENTRY_NAME].PreToolUse[0].hooks[0].command;
	return new Promise((resolvePromise, rejectPromise) => {
		const { [GATE_URL_ENV]: _drop, ...base } = process.env;
		const child = execFile("/bin/sh", ["-c", command], { env: { ...base, ...env } }, (error, stdout) => {
			if (error) rejectPromise(error);
			else resolvePromise(JSON.parse(stdout));
		});
		child.stdin?.end(JSON.stringify(input));
	});
}

test("installHook adds the pi-gate entry, keeps other entries and leaves an installed entry untouched", (t) => {
	const dir = tempDir(t);
	const hooksPath = join(dir, "config", "hooks.json");
	const scriptPath = join(dir, "cache dir", "gate.mjs");
	installHook({ hooksPath, scriptPath });
	writeFileSync(hooksPath, JSON.stringify({ "workmux-status": { Stop: [] }, ...JSON.parse(readFileSync(hooksPath, "utf8")) }));
	installHook({ hooksPath, scriptPath });
	const config = JSON.parse(readFileSync(hooksPath, "utf8"));
	assert.deepEqual(Object.keys(config).sort(), ["pi-gate", "workmux-status"]);
	assert.deepEqual(config["workmux-status"], { Stop: [] });
	assert.equal(config[HOOK_ENTRY_NAME].PreToolUse[0].matcher, "*");
	assert.equal(config[HOOK_ENTRY_NAME].PreToolUse[0].hooks[0].timeout, 3600);
	assert.equal(config[HOOK_ENTRY_NAME].PostToolUse, undefined, "PostToolUse is opt-in to avoid per-tool spawns");
	const written = statSync(hooksPath).mtimeMs;
	installHook({ hooksPath, scriptPath });
	assert.equal(statSync(hooksPath).mtimeMs, written);

	installHook({ hooksPath, scriptPath, installPostToolUse: true });
	const withPost = JSON.parse(readFileSync(hooksPath, "utf8"));
	assert.equal(withPost[HOOK_ENTRY_NAME].PostToolUse[0].matcher, "*");

	uninstallHook(hooksPath);
	const afterUninstall = JSON.parse(readFileSync(hooksPath, "utf8"));
	assert.deepEqual(afterUninstall, { "workmux-status": { Stop: [] } });
});

test("the hook allows calls from an Agy that Pi did not start", async (t) => {
	const dir = tempDir(t);
	const hooksPath = join(dir, "hooks.json");
	installHook({ hooksPath, scriptPath: join(dir, "gate.mjs") });
	assert.deepEqual(await runHook(hooksPath, { toolCall: { name: "run_command", args: {} } }, {}), { decision: "allow" });
});

test("the gate rejects a wrong URL token with 403", async () => {
	let called = false;
	const gate = new GateServer(async () => {
		called = true;
		return { decision: "auto_approve" };
	});
	const url = await gate.start();
	try {
		const parsed = new URL(url);
		const token = parsed.pathname.slice(1);
		const sameLengthWrong = token.slice(0, -1) + (token.endsWith("a") ? "b" : "a");
		const input = JSON.stringify({ toolCall: { name: "run_command", args: {} } });
		assert.equal((await postRaw(`${parsed.origin}/${sameLengthWrong}`, input)).status, 403);
		assert.equal((await postRaw(`${parsed.origin}/${token.slice(0, 8)}`, input)).status, 403);
		assert.equal((await postRaw(`${parsed.origin}/`, input)).status, 403);
		assert.equal(called, false);
	} finally {
		await gate.stop();
	}
});

test("the gate rejects non-loopback Host headers with 403 and accepts loopback hosts", async () => {
	let calls = 0;
	const gate = new GateServer(async () => {
		calls += 1;
		return { decision: "auto_approve" };
	});
	const url = await gate.start();
	try {
		const input = JSON.stringify({ toolCall: { name: "run_command", args: {} } });
		for (const host of ["evil.example", "localhost.evil.example:1234", "127.0.0.1.evil.example", "10.0.0.1:1234"]) {
			assert.equal((await postRaw(url, input, { host })).status, 403, host);
		}
		assert.equal(calls, 0);

		const port = new URL(url).port;
		for (const host of [`localhost:${port}`, `[::1]:${port}`, `localhost`, `[::1]`]) {
			assert.equal((await postRaw(url, input, { host })).status, 200, host);
		}
		assert.equal(calls, 4);
	} finally {
		await gate.stop();
	}
});

test("the gate rejects bodies over 4 MiB with 413", async () => {
	let called = false;
	const gate = new GateServer(async () => {
		called = true;
		return { decision: "auto_approve" };
	});
	const url = await gate.start();
	try {
		const oversized = Buffer.alloc(4 * 1024 * 1024 + 1, "a");
		const response = await postRaw(url, oversized);
		assert.equal(response.status, 413);
		assert.equal(called, false);
	} finally {
		await gate.stop();
	}
});

test("the hook returns Pi's decision, and denies when Pi cannot be reached", async (t) => {
	const dir = tempDir(t);
	const hooksPath = join(dir, "hooks.json");
	installHook({ hooksPath, scriptPath: join(dir, "gate.mjs") });
	const seen: unknown[] = [];
	const gate = new GateServer(async ({ call }) => {
		seen.push(call);
		return { decision: "deny", reason: "no secrets" };
	});
	const url = await gate.start();
	try {
		const input = { toolCall: { id: "tc-1", name: "run_command", args: { CommandLine: "printenv KEY" } }, conversationId: "c-1" };
		assert.deepEqual(await runHook(hooksPath, input, { [GATE_URL_ENV]: url }), { decision: "deny", reason: "no secrets" });
		assert.deepEqual(seen, [{ toolName: "run_command", args: { CommandLine: "printenv KEY" }, toolCallId: "tc-1", conversationId: "c-1" }]);
		const wrongToken = url.replace(/\/[^/]+$/, "/wrong");
		const refused = await runHook(hooksPath, input, { [GATE_URL_ENV]: wrongToken }) as { decision: string };
		assert.equal(refused.decision, "deny");
	} finally {
		await gate.stop();
	}
	const unreachable = await runHook(hooksPath, { toolCall: { name: "read_file", args: {} } }, { [GATE_URL_ENV]: url }) as { decision: string };
	assert.equal(unreachable.decision, "deny");
});

test("the hook preserves multi-byte UTF-8 payloads split across stdin chunks", async (t) => {
	const dir = tempDir(t);
	const hooksPath = join(dir, "hooks.json");
	installHook({ hooksPath, scriptPath: join(dir, "gate.mjs") });
	const seen: unknown[] = [];
	const gate = new GateServer(async ({ call }) => {
		seen.push(call);
		return { decision: "auto_approve" };
	});
	const url = await gate.start();
	try {
		const config = JSON.parse(readFileSync(hooksPath, "utf8"));
		const command: string = config[HOOK_ENTRY_NAME].PreToolUse[0].hooks[0].command;
		const payload = Buffer.from(
			JSON.stringify({
				toolCall: { id: "tc-utf8", name: "write_file", args: { Path: "/tmp/emoji.txt", Content: "Hello 🚀 日本語 café" } },
				conversationId: "c-utf8",
			}),
			"utf8",
		);
		// Split right in the middle of the 4-byte 🚀 UTF-8 sequence.
		const rocketByteIndex = payload.indexOf(Buffer.from("🚀", "utf8"));
		assert.ok(rocketByteIndex > 0);
		const decision = await new Promise<unknown>((resolvePromise, rejectPromise) => {
			const { [GATE_URL_ENV]: _drop, ...base } = process.env;
			const child = execFile("/bin/sh", ["-c", command], { env: { ...base, [GATE_URL_ENV]: url } }, (error, stdout) => {
				if (error) rejectPromise(error);
				else resolvePromise(JSON.parse(stdout));
			});
			child.stdin!.write(payload.subarray(0, rocketByteIndex + 2));
			setTimeout(() => child.stdin!.end(payload.subarray(rocketByteIndex + 2)), 10);
		});
		assert.deepEqual(decision, { decision: "auto_approve" });
		assert.deepEqual(seen, [
			{
				toolName: "write_file",
				args: { Path: "/tmp/emoji.txt", Content: "Hello 🚀 日本語 café" },
				toolCallId: "tc-utf8",
				conversationId: "c-utf8",
			},
		]);
	} finally {
		await gate.stop();
	}
});
