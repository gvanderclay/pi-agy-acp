import {
	checkValue,
	type Context,
	type PersonId,
	type RequestId,
	type SessionId,
	SessionRequestWrites,
	type Static,
	uuidv7,
} from "@earendil-works/pi-roam/v1";
import {
	chord,
	type ConversationId,
	hook,
	raiseAsAgents,
	RequestSettled,
	type RequestSettledValue,
	ToolTask,
	withRequestInvocation,
} from "@earendil-works/pi-roam/v1/worker";
import { defineTool } from "@earendil-works/pi-roam/v1/worker/harness";
import { ReadApproval, ReadParameters } from "./approval-contract.ts";
import { agyPlugin } from "./plugin.ts";

export const AGY_READ = "agy_read";
export type ReadArgs = Static<typeof ReadParameters>;
export type ReadCall = { conversationId: ConversationId; callId: string; args: ReadArgs };
export type PendingRead = {
	/** Unique to this live hook, never reconstructed from a transcript or reused after a restart. */
	key: string;
	owner: PersonId;
	folder: string;
	/** Consume this exact pending hook once. Never dispatch a Roam file tool. */
	run: (signal: AbortSignal) => Promise<{ text: string; isError: boolean }>;
};

type Bound = { target: string; until: number };
const BOUND = agyPlugin.id("read-target");
const ASKED = agyPlugin.id("read-request");
const STARTED = agyPlugin.id("read-started");
const STALE = "No matching live Antigravity read with access. The read was not approved.";
const TIMEOUT = "The Antigravity read approval timed out.";
const DENIED = "The Antigravity read was not approved.";

function readArgs(value: unknown): ReadArgs {
	if (checkValue(ReadParameters, value) !== undefined) throw new Error("Invalid Antigravity read arguments.");
	return value as ReadArgs;
}

function allowed({ status, result }: RequestSettledValue): boolean {
	return status === "resolved" && typeof result === "object" && result !== null && "allow" in result
		&& result.allow === true && checkValue(ReadApproval.answer, result) === undefined;
}

/** The provider rechecks its live hook, location and permissions at each lookup, including just before release. */
export function readApproval(
	session: SessionId,
	lookup: (call: ReadCall, context: Context) => Promise<PendingRead | undefined>,
) {
	async function match(call: ReadCall, context: Context) {
		const pending = await lookup(call, context);
		if (!pending?.key || !pending.owner || !pending.folder || context.abortSignal?.aborted) return undefined;
		const { path, offset, limit } = call.args;
		const target = JSON.stringify([
			session, call.conversationId, call.callId, pending.key, pending.owner, pending.folder, path, offset, limit,
		]);
		return { pending, target };
	}

	const gate = hook(ToolTask, {
		beforeTool: async (call, api, context) => {
			if (call.name !== AGY_READ) return undefined;
			if (call.parent || !call.id) return { block: STALE };
			const args = readArgs(call.arguments);
			const live = await match({ conversationId: api.conversationId, callId: call.id, args }, context);
			if (!live) return { block: STALE };
			const { folder, owner } = live.pending;

			// Bind *before* raising: a retry between the raise and saving its receipt must ask the same question.
			const bound = await api.memo<Bound>(BOUND, { target: live.target, until: api.now() + ReadApproval.lasts }, context);
			if (live.target !== bound.target) return { block: STALE };
			if (api.now() >= bound.until) return { block: TIMEOUT };
			const asked = await api.memo<RequestId>(ASKED, context);
			if (asked !== undefined) {
				const signal = await api.readSignal(RequestSettled, asked, context);
				if (signal?.kind === "expired") return { block: TIMEOUT };
				if (signal?.kind === "value") return allowed(signal.value) ? undefined : { block: DENIED };
			}
			// Re-raising the same invocation returns the original receipt, including a close with no wake.
			const invocation = { conversationId: api.conversationId, callId: call.id, taskId: api.taskId };
			const receipt = await raiseAsAgents(ReadApproval, {
				input: { folder, read: args },
				why: "Antigravity will read this local file and send its contents to the model.",
				to: [owner],
			}, withRequestInvocation(invocation, context));
			const request = await api.memo<RequestId>(ASKED, receipt.request, context);
			if (request !== receipt.request || (receipt.status !== "open" && receipt.status !== "resolved")) {
				return { block: DENIED };
			}
			return { sleep: { until: bound.until, signals: [RequestSettled.key(request)] } };
		},
		afterTool: async (call, result, api, context) => {
			if (call.name === AGY_READ && result.isError) {
				const request = await api.memo<RequestId>(ASKED, context);
				if (request !== undefined && (await api.readSignal(RequestSettled, request, context))?.kind !== "value") {
					await withdraw(session, request, context);
				}
			}
			return undefined;
		},
	});

	const tool = defineTool({
		name: AGY_READ,
		description: "Approve a pending native Antigravity read only. Never call this to read a file directly.",
		direct: true,
		callers: ["model"],
		scope: "main",
		replay: "unsafe",
		parameters: ReadParameters,
		prepareArguments: readArgs, // Refuse coercion before the harness validates the model's arguments.
		async execute(args, api, context) {
			// A hook later in the chain can rewrite arguments. Never trust passing the gate alone.
			const refused = { isError: true, output: [{ type: "text" as const, text: STALE }] };
			const bound = await api.memo<Bound>(BOUND, context);
			const request = await api.memo<RequestId>(ASKED, context);
			if (!bound || !request || api.now() >= bound.until) return refused;
			const signal = await api.readSignal(RequestSettled, request, context);
			if (signal?.kind !== "value" || !allowed(signal.value)) return refused;
			const attempt = uuidv7();
			if ((await api.memo(STARTED, attempt, context)) !== attempt) return refused;
			const live = await match({ conversationId: api.conversationId, callId: api.callId, args: readArgs(args) }, context);
			if (live?.target !== bound.target || api.now() >= bound.until || !context.abortSignal || context.abortSignal.aborted) {
				return refused;
			}
			const { text, isError } = await live.pending.run(context.abortSignal);
			return { isError, output: [{ type: "text", text }] };
		},
	});
	return { tools: [tool], hooks: [gate] };
}

/** Stop or changed access may end a parked task before its question settles. */
async function withdraw(session: SessionId, request: RequestId, context: Context) {
	try {
		await chord(async (ctx) => (await ctx.get(SessionRequestWrites, { session })).withdraw({ request }, ctx), context);
	} catch {
		// Already closed or unreachable. The question expires independently, and cannot release the hook.
	}
}
