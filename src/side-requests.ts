import {
	getCurrentSystemPrompt,
	type Api,
	type AssistantMessageEventStream,
	type Model,
	type SimpleStreamOptions,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { AcpPromptBlock } from "./acp-wire.ts";
import { blankAcpTurnError, terminalAcpError, WarningLineFilter } from "./errors.ts";
import { applySessionModelAndThinking, normalizeTurnUsage } from "./models.ts";
import { renderTranscriptReplay } from "./prompt.ts";
import type { SessionManager } from "./session-manager.ts";
import { createMessageWriter, errorMessage, finishFromStopReason, newAssistantMessage } from "./stream-writer.ts";

/** Pi requests outside the conversation (summaries, handoffs) run on their own Agy session, closed afterwards. */
export async function runSideRequest(
	sessions: SessionManager,
	log: (message: string) => void,
	stream: AssistantMessageEventStream,
	model: Model<Api>,
	context: TranscriptContext,
	streamOptions?: SimpleStreamOptions,
): Promise<void> {
	const signal = streamOptions?.signal;
	const message = newAssistantMessage(model);
	const writer = createMessageWriter(stream, message);
	const replay = renderTranscriptReplay(context.messages);
	if (!replay) {
		writer.fail("error", "No prompt content found to send to Antigravity.");
		return;
	}
	// Stock Agy takes no system prompt, so the request's instructions go first in the prompt.
	const instructions = getCurrentSystemPrompt(context.messages);
	const promptBlocks: AcpPromptBlock[] = instructions
		? [{ type: "text", text: `<instructions>\n${instructions}\n</instructions>` }, ...replay]
		: replay;
	try {
		const outcome = await sessions.withTemporarySession(signal, async ({ transport, sessionId }) => {
			log(`side request session/new sid=${sessionId}`);
			await applySessionModelAndThinking(
				transport,
				sessionId,
				model,
				streamOptions?.reasoning,
				true,
				undefined,
				undefined,
				signal,
			);
			const rewritten = (await streamOptions?.onPayload?.({ sessionId, prompt: promptBlocks }, model)) as
				| { prompt?: AcpPromptBlock[] }
				| undefined;
			writer.ensureStarted();
			let latestUsageUpdate: { used: number; size: number } | null = null;
			const warningFilter = new WarningLineFilter();
			const sideController = new AbortController();
			const onSignalAbort = () => sideController.abort();
			signal?.addEventListener("abort", onSignalAbort, { once: true });
			if (signal?.aborted) sideController.abort();
			let sideQuotaError: string | undefined;
			try {
				transport.setUpdateListener(sessionId, (update, raw) => {
					void Promise.resolve(streamOptions?.onProviderStreamEvent?.(raw, model)).catch((err) =>
						log(`onProviderStreamEvent failed: ${errorMessage(err)}`),
					);
					if (update.type === "usage_update") {
						latestUsageUpdate = { used: update.used, size: update.size };
					} else if (update.type === "agent_message_chunk" || update.type === "agent_thought_chunk") {
						const kind = update.type === "agent_message_chunk" ? "text" : "thinking";
						const quotaError = warningFilter.push(kind, update.text, (streamKind, text) => writer.append(streamKind, text));
						if (quotaError && !sideQuotaError) {
							sideQuotaError = quotaError;
							sideController.abort();
						}
					}
				});
				const result = await transport.prompt({ sessionId, prompt: rewritten?.prompt ?? promptBlocks, signal: sideController.signal });
				log(`side request raw ACP usage sid=${sessionId}: ${JSON.stringify(result.usage ?? null)}`);
				return { result, sideQuotaError, warningFilter, latestUsageUpdate };
			} finally {
				signal?.removeEventListener("abort", onSignalAbort);
			}
		});
		const { result, sideQuotaError, warningFilter, latestUsageUpdate } = outcome;
		if (sideQuotaError) {
			writer.fail("error", sideQuotaError);
			return;
		}
		const heldQuotaError = warningFilter.finish((kind, text) => writer.append(kind, text));
		message.usage = normalizeTurnUsage(model, result.usage, latestUsageUpdate);
		const terminalError = heldQuotaError ?? terminalAcpError(message, result) ?? blankAcpTurnError(message, result, 1);
		if (terminalError) writer.fail("error", terminalError);
		else finishFromStopReason(writer, result.stopReason);
	} catch (error) {
		if (signal?.aborted) writer.fail("aborted", "Request was aborted");
		else writer.fail("error", errorMessage(error));
	}
}
