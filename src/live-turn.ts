/** A positively identified foreground generation. Each host owns its own request classifier. */
import type { Api, AssistantMessage, Message, Model, SimpleStreamOptions, TranscriptContext } from "@earendil-works/pi-ai";
import type { AcpPromptBlock } from "./acp-wire.ts";
import { forwardable } from "./approval.ts";
import type { TurnBridge } from "./bridge-turn.ts";
import { buildCrossProviderHandoff } from "./handoff.ts";
import { AGY_PROVIDER_ID } from "./models.ts";
import { userMessagesToPromptBlocks } from "./prompt.ts";
import type { SessionAcquisition, SessionManager, SessionView } from "./session-manager.ts";
import { errorMessage, type MessageWriter } from "./stream-writer.ts";
import { latestAgyTurnMark, validateTurnContinuity } from "./tos-policy.ts";

const INTERRUPTED_TOOL_ROUND_CONTINUATION = "Continue from where you left off.";

function isInterruptedToolRoundRetry(messages: readonly Message[]): boolean {
	const lastAssistantIdx = messages.findLastIndex((m) => m.role === "assistant");
	if (lastAssistantIdx < 0) return false;
	const lastAssistant = messages[lastAssistantIdx]!;
	if (
		lastAssistant.role !== "assistant" ||
		lastAssistant.provider !== AGY_PROVIDER_ID ||
		lastAssistant.stopReason !== "toolUse"
	) {
		return false;
	}
	return messages.slice(lastAssistantIdx + 1).some((m) => m.role === "toolResult");
}

export async function runLiveTurn(
	sessions: SessionManager,
	bridge: TurnBridge,
	turn: { writer: MessageWriter; message: AssistantMessage; context: TranscriptContext; model: Model<Api>; streamOptions?: SimpleStreamOptions },
	options: {
		getSessionView?: () => SessionView | undefined;
		forwardSlashCommands?: boolean;
		log?: (message: string) => void;
		requireNativeContinuity?: boolean;
		requireParkedTurn?: boolean;
		beforePrompt?: (session: SessionAcquisition) => Promise<void>;
	},
): Promise<void> {
	const { writer, context, model, streamOptions } = turn;
	const signal = streamOptions?.signal;
	const log = options.log ?? (() => {});
	let session;
	let finalPrompt: AcpPromptBlock[];
	try {
		const view = options.getSessionView?.();
		if (view?.incompatibleReason) {
			writer.fail("error", view.incompatibleReason);
			return;
		}
		const conversation = forwardable(context.messages, context.messages);
		const branchConversation = view?.branchMessages ? forwardable(view.branchMessages, view.branchMessages) : undefined;
		const rawMark = view ? view.branchMark : latestAgyTurnMark(conversation);
		const recoveredFromUnrecoverable = Boolean(rawMark && view?.unrecoverable?.has(rawMark.acpSessionId));
		const mark = recoveredFromUnrecoverable ? undefined : rawMark;
		const continuity = validateTurnContinuity({
			warm: mark !== undefined,
			conversation,
			mark,
			branchConversation,
			recoveredFromUnrecoverable,
		});
		if (!continuity.ok) {
			writer.fail("error", continuity.reason);
			return;
		}
		if (options.requireNativeContinuity && continuity.handoff) {
			writer.fail("error", "Start a new conversation to use Antigravity after another provider.");
			return;
		}
		if (await bridge.resumeParkedTurn(turn)) return;
		if (options.requireParkedTurn) {
			writer.fail("error", "This Antigravity tool call is no longer active. Start a new conversation.");
			return;
		}
		let userBlocks = userMessagesToPromptBlocks(continuity.unseenUsers, options);
		if (userBlocks.length === 0) {
			// Pi auto-retries mid-turn errors (e.g. watchdog stall, 503/429) by omitting the failed
			// step and re-invoking with the transcript ending at toolUse + toolResult. The warm ACP
			// session (or handoff after overflow) already has those tool results; nudge it to continue.
			if ((mark !== undefined || continuity.handoff !== undefined) && isInterruptedToolRoundRetry(context.messages)) {
				userBlocks = [{ type: "text", text: INTERRUPTED_TOOL_ROUND_CONTINUATION }];
			} else {
				writer.fail("error", "No prompt content found to send to Antigravity.");
				return;
			}
		}
		const handoffText = continuity.handoff
			? buildCrossProviderHandoff({
					kind: continuity.handoff.kind,
					messages: continuity.handoff.messages,
					cwd: sessions.cwd,
					sessionName: view?.sessionName,
					sessionFile: view?.sessionFile,
				})
			: undefined;
		const branchSummaryText = view?.branchSummaryAfterMark?.trim()
			? `<branch-summary>\nSummary of the abandoned branch before rewinding this conversation with /tree:\n\n${view.branchSummaryAfterMark.trim()}\n</branch-summary>`
			: undefined;
		const contextPrefixBlocks: AcpPromptBlock[] = [];
		if (branchSummaryText) contextPrefixBlocks.push({ type: "text", text: branchSummaryText });
		if (handoffText) contextPrefixBlocks.push({ type: "text", text: handoffText });
		const promptBlocks: AcpPromptBlock[] = [...contextPrefixBlocks, ...userBlocks];

		session = await sessions.acquireSession(bridge.ensureMcpServers, context.messages, model, streamOptions, view ?? null);
		if (options.beforePrompt) await options.beforePrompt(session);
		const rewritten = (await streamOptions?.onPayload?.({ sessionId: session.sessionId, prompt: promptBlocks }, model)) as
			| { prompt?: AcpPromptBlock[] }
			| undefined;
		finalPrompt = rewritten?.prompt ?? promptBlocks;
	} catch (error) {
		if (session) sessions.scheduleIdleRelease();
		if (signal?.aborted) writer.fail("aborted", "Request was aborted");
		else writer.fail("error", errorMessage(error));
		return;
	}

	const { transport, sessionId, continuedFrom, appliedModelId, appliedThoughtLevel } = session;
	log(`prompt sid=${sessionId} warm=${!!continuedFrom} blocks=${finalPrompt.length}`);
	await bridge.startTurn(turn, transport, sessionId, finalPrompt, { appliedModelId, appliedThoughtLevel });
}
