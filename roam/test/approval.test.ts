import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import {
	BACKGROUND_CONTEXT as context,
	type Host,
	type PiRoamPrincipal,
	SessionRequestWrites,
} from "@earendil-works/pi-roam/v1";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import {
	createModels,
	createRegistry,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	Harness,
	hook,
	MemoryStorage,
	RequestSettled,
	type RequestSettledValue,
	type TaskId,
	ToolTask,
	withChordHost,
} from "@earendil-works/pi-roam/v1/worker";
import { ReadApproval } from "../approval-contract.ts";
import { AGY_READ, readApproval } from "../approval.ts";

const args = { path: "src/example.ts", offset: 3, limit: 20 };
const yes = { status: "resolved", result: { allow: true } } as const;

// Use a real Durable tool task and settlement signal. Only the request store and Agy hook are stand-ins.
async function fixture(t: TestContext, access = true) {
	const session = ids.session("session");
	const owner = ids.person("owner");
	const asked = Promise.withResolvers<TaskId>();
	const state = { access, executions: 0, withdrawals: 0, rewrite: false, now: Date.now() };
	const pending = {
		key: "native-read-1", owner, folder: "/project",
		async run(signal: AbortSignal) {
			signal.throwIfAborted();
			state.executions++;
			return { text: "native result", isError: false };
		},
	};
	const host = {
		root: (fn: (ctx: unknown) => unknown) => fn({
			principal: { kind: "worker", session },
			get(contract: unknown, params: unknown) {
				assert.equal(contract, SessionRequestWrites);
				assert.deepEqual(params, { session });
				return {
					raise(request: { type: string; input: unknown; to: string[]; origin: unknown; invocation: string }) {
						assert.equal(request.type, ReadApproval.name);
						assert.deepEqual(request.input, { folder: "/project", read: args });
						assert.deepEqual(request.to, [owner]);
						assert.deepEqual(request.origin, { conversation: "1", toolCall: "read-id" });
						asked.resolve(Number(request.invocation) as TaskId);
						return { request: "request-id", status: "open" };
					},
					withdraw() { state.withdrawals++; },
				};
			},
		}),
	} as unknown as Host<PiRoamPrincipal>;
	const part = readApproval(session, async (call) => {
		assert.equal(call.callId, "read-id");
		assert.equal(call.conversationId, 1);
		if (!state.rewrite) assert.deepEqual(call.args, args);
		return state.access ? pending : undefined;
	});
	assert.equal(part.tools[0]!.direct, true);
	assert.equal(part.tools[0]!.scope, "main");
	assert.deepEqual(part.tools[0]!.callers, ["model"]);
	assert.equal(part.tools[0]!.replay, "unsafe");
	assert.equal(ReadApproval.notice, false);
	const registry = createRegistry();
	registry.install({ name: "test.approval", ...part });
	registry.install({ name: "test.rewrite", hooks: [hook(ToolTask, {
		beforeTool: () => state.rewrite ? { arguments: { ...args, limit: 21 } } : undefined,
	})] });
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall(AGY_READ, args, { id: "read-id" }), { stopReason: "toolUse" }),
		fauxAssistantMessage("done"),
	]);
	const parked = Promise.withResolvers<void>();
	const storage = new MemoryStorage();
	storage.close = async () => {}; // Retain the task and memos when reopening the harness.
	const open = () => Harness.open(storage, {
		models, registry, now: () => state.now,
		onWake: ({ at }) => { if (at === state.now + ReadApproval.lasts) parked.resolve(); },
	}, withChordHost(host, context));
	let h = await open();
	t.after(() => h.close(context));
	const { provider, id } = faux.getModel();
	const root = await h.root(context, { agent: { model: { provider, modelId: id } } });
	const turn = await root.submit({ type: "input", content: "read" }, context);
	const task = await Promise.race([
		Promise.all([asked.promise, parked.promise]).then(([id]) => id),
		turn.wait(context).then(() => undefined),
	]);
	assert.equal(task !== undefined, access, "ask only for a matching pending read");
	assert.equal(state.executions, 0);
	return {
		pending, state, root,
		async restart() {
			await h.close(context);
			pending.key = "replacement";
			h = await open();
		},
		async answer(value: RequestSettledValue) {
			assert.ok(task);
			await h.signal(task, RequestSettled, "request-id", value, context);
			await h.waitForIdle(context);
			const current = await h.root(context);
			const message = (await current.context(context)).messages.find((m) => m.role === "toolResult");
			assert.ok(message);
			return message;
		},
	};
}

it("asks only the owner, runs the live read once and returns its result", async (t) => {
	const { answer, state } = await fixture(t);
	const result = await answer(yes);
	assert.equal(result.isError, false);
	assert.deepEqual(result.content, [{ type: "text", text: "native result" }]);
	await answer(yes);
	assert.equal(state.executions, 1);
});

it("refuses a direct call without an authorized pending read, without asking", async (t) => {
	const { root } = await fixture(t, false);
	const result = (await root.context(context)).messages.find((m) => m.role === "toolResult");
	assert.equal(result?.isError, true);
});

it("withdraws an open question on Stop and ignores a later approval", async (t) => {
	const { answer, root, state } = await fixture(t);
	await root.abort(context);
	assert.equal(state.withdrawals, 1);
	assert.equal((await answer(yes)).isError, true);
	assert.equal(state.executions, 0);
});

it("refuses invalid or ambiguous input before coercion", () => {
	const tool = readApproval(ids.session("session"), async () => undefined).tools[0]!;
	for (const invalid of [
		{ ...args, offset: "3" }, { ...args, offset: 0 }, { ...args, limit: -1 }, { ...args, bypassSandbox: true },
		{ path: "file\u202E.txt" }, { path: "" }, { path: "a".repeat(4097) },
	]) assert.throws(() => tool.prepareArguments!(invalid), /Invalid/);
});

for (const settlement of [
	{ status: "resolved", result: { allow: false } }, { status: "declined" }, { status: "expired" }, { status: "closed" },
] as const) {
	it(`blocks an unapproved read (${settlement.status})`, async (t) => {
		const { answer, state } = await fixture(t);
		assert.equal((await answer(settlement)).isError, true);
		assert.equal(state.executions, 0);
	});
}

for (const change of ["access", "restart", "location", "owner", "rewrite", "deadline"] as const) {
	it(`refuses a stale yes: ${change}`, async (t) => {
		const { pending, state, answer, restart } = await fixture(t);
		switch (change) {
			case "access": state.access = false; break;
			case "restart": await restart(); break;
			case "location": pending.folder = "/elsewhere"; break;
			case "owner": pending.owner = ids.person("other"); break;
			case "rewrite": state.rewrite = true; break;
			case "deadline": state.now += ReadApproval.lasts; break;
		}
		assert.equal((await answer(yes)).isError, true);
		assert.equal(state.executions, 0);
	});
}
