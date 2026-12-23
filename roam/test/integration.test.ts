import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, readFileSync, watch } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
	BACKGROUND_CONTEXT as context, type Ctx, type PiRoamPrincipal, Request, RequestInbox, until, uuidv7, withTicks, Workspace,
} from "@earendil-works/pi-roam/v1";
import { inputDraft } from "@earendil-works/pi-roam/v1/harness";
import { Things } from "@earendil-works/pi-roam/v1/server";
import { AgentConversation, AgentKind, ROOT_MAIN } from "@earendil-works/pi-roam/v1/sessions";
import { ids, within } from "@earendil-works/pi-roam/v1/testing";
import type { ConversationView, LiveState } from "@earendil-works/pi-roam/v1/web";
import { ReadApproval } from "../approval-contract.ts";
import { AgyProvider } from "../contract.ts";
import { agyServer, installFake } from "./fixture.ts";
import { privateSession } from "./place.ts";

const model = ids.model("gemini-4-neon");
type Event = {
	argv?: string[];
	method?: string;
	params?: { sessionId?: string; prompt?: unknown[]; cwd?: string; _meta?: { antigravity?: { systemPrompt?: { append: string } } } };
	decision?: string;
	read?: string;
};

function answers(view: ConversationView) {
	return view.entries.flatMap((entry) => {
		const message = entry.model?.[0];
		return message?.role === "assistant" && message.stopReason === "stop" ? [message] : [];
	});
}

async function conversation(ctx: Ctx<PiRoamPrincipal>, place: Awaited<ReturnType<typeof privateSession>>, home: string) {
	const { session, workspace, agent, provider } = place;
	const config = await ctx.get(AgentKind.contract, { workspace, thing: agent });
	const choice = { provider, model, thinking: "high" } as const;
	await withTicks(config, "configure")!.setModel({ conversation: ROOT_MAIN, model: choice }, ctx);
	assert.deepEqual(await until(config.model, Boolean, within("model selection", ctx)), choice);
	const feed = await ctx.get(AgentConversation, { session, conversation: ROOT_MAIN });
	const read = withTicks(feed, "read")!;
	const trace = () => readFileSync(join(home, "trace.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Event);
	const requests = (method: string) => trace().filter((event) => event.method === method).map((event) => event.params!);

	async function wait(label: string, done: (view: ConversationView, live: LiveState) => boolean) {
		const found = await until(read.view, (value) => {
			const view = value as ConversationView | null;
			if (!view) return false;
			const live = (view.docs["pi.live"] ?? {}) as LiveState;
			return !!live.runFailure || !!live.generation?.retry || done(view, live);
		}, within(label, ctx)) as ConversationView;
		const live = (found.docs["pi.live"] ?? {}) as LiveState;
		if (!done(found, live)) assert.fail(`${label}: ${JSON.stringify(live.runFailure ?? live.generation?.retry)}`);
		return found;
	}

	return {
		...place, ctx, home, wait, trace, requests,
		send: (text: string) => withTicks(feed, "send")!.submit({ parts: [text], whenBusy: "steer", requestId: uuidv7() }, ctx),
		stop: () => withTicks(feed, "stop")!.abort(ctx),
		partial: (text: string) => wait(`streamed ${text}`, (_, live) =>
			live.generation?.message?.content.some((part) => part.type === "text" && part.text === text) ?? false),
		answer: (n = 1) => wait(`answer ${n}`, (view, live) => !live.run && answers(view).length >= n),
	};
}

type Chat = Awaited<ReturnType<typeof conversation>>;

/** Full server, forked worker, real This device pipes, and the same signed-in owner's link as the composer. */
function scenario(name: string, run: (chat: Chat, t: TestContext) => Promise<void>) {
	test(name, { timeout: 60_000 }, async (t) => {
		const server = await agyServer(t, context);
		const binary = await installFake(server);
		const place = await privateSession(server, context);
		// Fail before selecting a model or opening the worker if discovery ever picks a system executable.
		await server.host.root(async (ctx) => {
			const row = await (await ctx.get(Things, {})).judgedRow({ thing: place.provider }, ctx);
			assert.ok(row?.runs?.kind === "command" && row.runs.command === binary);
		}, context);
		const client = await server.client(place.by, context);
		await client.root(async (ctx) => {
			const chat = await conversation(ctx, place, server.home);
			assert.equal(existsSync(join(server.home, "trace.jsonl")), false, "selection alone must not run agy");
			await run(chat, t);
		}, context);
		assert.deepEqual(server.errors, []);
	});
}

scenario("the owner sees streamed text and only new inputs reach the same native session", async (chat) => {
	const inputs = ["First input", "Second input"];
	for (const [i, text] of inputs.entries()) {
		await chat.send(text);
		assert.equal(answers(await chat.partial("Reply to ")).length, i);
		await writeFile(join(chat.home, `continue-${i + 1}`), "");
		const replies = answers(await chat.answer(i + 1));
		assert.equal(replies.length, i + 1);
		const reply = replies[i]!;
		assert.equal(reply.provider, chat.provider);
		assert.equal(reply.model, model);
		assert.equal(reply.responseId, "agy:fake-1");
		assert.deepEqual(reply.content, [{ type: "text", text: `Reply to ${text}` }]);
	}
	assert.deepEqual(chat.trace().flatMap((event) => event.argv ?? []), [
		"acp", "--process-per-session", "--gemini-dir", join(chat.home, ".config/pi/agy-roam", chat.session), "--sandbox",
	]);
	const created = chat.requests("session/new");
	assert.equal(created.length, 1);
	assert.equal(created[0]!.cwd, chat.folder);
	assert.ok(created[0]!._meta?.antigravity?.systemPrompt?.append);
	assert.deepEqual(chat.requests("session/resume"), []);
	assert.deepEqual(chat.requests("session/prompt"), inputs.map((text) => ({
		sessionId: "fake-1", prompt: inputDraft(chat.by, text, []).content,
	})));
});

scenario("Stop cancels the active ACP prompt", async (chat, t) => {
	await chat.send("Stop me");
	await chat.partial("Still working");
	const changes = watch(join(chat.home, "trace.jsonl"));
	try {
		await chat.stop();
		const view = await chat.wait("aborted", (_, live) => live.runFailure?.reason === "aborted");
		assert.deepEqual(answers(view), []);
		while (!chat.requests("session/cancel").length) await once(changes, "change", { signal: t.signal });
		assert.deepEqual(chat.requests("session/cancel"), [{ sessionId: "fake-1" }]);
	} finally {
		changes.close();
	}
});

async function revoke({ workspace, provider, ctx }: Chat) {
	const place = await ctx.get(Workspace, { workspace });
	const account = await ctx.get(AgyProvider.contract, { workspace, thing: provider });
	await place.setPrivate!({ private: false }, ctx);
	await until(account.allowed, (ok) => !ok, within("private access revoked", ctx));
}

scenario("sharing the private session aborts an in-flight generation", async (chat) => {
	await chat.send("Stop me");
	await chat.partial("Still working");
	await revoke(chat);
	// Unlike the owner's Stop, this abort originates in the provider, not in Durable's run controller.
	const view = await chat.wait("revoked generation", (_, { runFailure }) =>
		runFailure?.reason === "model_error" && runFailure.detail === "Request was aborted");
	assert.deepEqual(answers(view), []);
	assert.equal(chat.requests("session/prompt").length, 1);
});

async function pendingRead(chat: Chat) {
	const path = join(chat.folder, "notes.txt");
	await writeFile(path, "native file contents");
	await chat.send("Read notes");
	const parked = await chat.wait("parked for owner approval", (view, live) =>
		answers(view).length > 0 || (view.entries.some((e) => e.kind === "pi.things.request") &&
		live.tools?.some((tool) => tool.name === "agy_read" && tool.status === "sleeping") === true));
	const card = parked.entries.find((e) => e.kind === "pi.things.request");
	assert.ok(card, "no read without a request");
	const inbox = await chat.ctx.get(RequestInbox, {});
	const [row] = (await inbox.actionablePage({ limit: 1 }, chat.ctx)).rows;
	assert.ok(row);
	assert.partialDeepStrictEqual(card.data, { request: row.request });
	assert.equal(row.type, ReadApproval.name);
	assert.equal(row.conversation?.toolCall, "native-read");
	assert.deepEqual(row.input, { folder: chat.folder, read: { path } });
	assert.ok(!chat.trace().some((e) => e.decision || e.read));
	const request = await chat.ctx.get(Request, { request: row.request });
	return { path, request };
}

scenario("a late yes after sharing the private session cannot release a pending read", async (chat) => {
	const { request } = await pendingRead(chat);
	await revoke(chat);
	await request.answer!({ answer: { allow: true } }, chat.ctx);
	const view = await chat.wait("revoked read", (_, live) => !!live.runFailure);
	assert.ok(!chat.trace().some((e) => e.read || e.decision === "auto_approve"));
	assert.deepEqual(answers(view), []);
	const tool = view.entries.find((e) => e.kind === "pi.tool-result")?.model?.[0];
	assert.ok(tool?.role === "toolResult" && tool.toolName === "agy_read" && tool.isError);
	assert.equal(chat.requests("session/prompt").length, 1);
});

for (const allow of [true, false]) {
	scenario(`the owner ${allow ? "approves" : "denies"} a native read through the managed hook`, async (chat) => {
		const { path, request } = await pendingRead(chat);
		await request.answer!({ answer: { allow } }, chat.ctx);
		const view = await chat.answer();
		assert.deepEqual(chat.trace().filter((e) => e.decision || e.read), allow
			? [{ decision: "auto_approve" }, { read: path }] : [{ decision: "deny" }]);
		const tool = view.entries.find((e) => e.kind === "pi.tool-result")?.model?.[0];
		assert.ok(tool?.role === "toolResult" && tool.toolName === "agy_read");
		assert.equal(tool.isError, !allow);
		if (allow) assert.deepEqual(tool.content, [{ type: "text", text: "native file contents" }]);
		assert.deepEqual(answers(view)[0]?.content, [{ type: "text", text: allow ? "Read complete." : "Read denied." }]);
		assert.equal(chat.requests("session/prompt").length, 1, "the tool resumes the same prompt");
	});
}
