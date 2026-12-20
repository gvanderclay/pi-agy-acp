import type { Api, AssistantMessageEventStream, Model, SimpleStreamOptions, TranscriptContext } from "@earendil-works/pi-ai";
import type { SessionManager } from "./session-manager.ts";
import { createMessageWriter, newAssistantMessage } from "./stream-writer.ts";

export async function runSideRequest(
	_sessions: SessionManager,
	_log: (message: string) => void,
	stream: AssistantMessageEventStream,
	model: Model<Api>,
	_context: TranscriptContext,
	_streamOptions?: SimpleStreamOptions,
): Promise<void> {
	const writer = createMessageWriter(stream, newAssistantMessage(model));
	writer.fail("error", "Antigravity cannot replay conversation history for side requests.");
}
