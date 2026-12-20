import type { Message, UserMessage } from "@earendil-works/pi-ai";
import { AGY_PROVIDER_ID } from "./models.ts";
import { agyTurnMark, type AgyTurnMark } from "./session-manager.ts";

export function latestAgyTurnMark(messages: readonly Message[]): AgyTurnMark | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const mark = agyTurnMark(messages[i]);
		if (mark) return mark;
	}
	return undefined;
}

export function validateTurnContinuity({ warm, conversation, mark }: {
	warm: boolean;
	conversation: readonly Message[];
	mark: AgyTurnMark | undefined;
}): { ok: true; unseenUsers: UserMessage[] } | { ok: false; reason: string } {
	if (!warm && mark) {
		return {
			ok: false,
			reason: "Antigravity could not resume or fork this conversation without replaying history. Start a new Pi session (/new) to continue with Antigravity.",
		};
	}
	let unseen = conversation;
	if (mark) {
		const anchor = conversation.findLastIndex((message) => {
			const candidate = agyTurnMark(message);
			return candidate?.acpSessionId === mark.acpSessionId && candidate.timestamp === mark.timestamp &&
				candidate.messageId === mark.messageId;
		});
		// Compaction can remove the anchor. Never replay old users, or assume a tied reply preceded it.
		unseen = anchor >= 0 ? conversation.slice(anchor + 1) : conversation.filter((message) =>
			message.timestamp > mark.timestamp || (message.role === "assistant" && message.timestamp === mark.timestamp &&
				message.provider !== AGY_PROVIDER_ID));
	}
	const unseenUsers: UserMessage[] = [];
	for (const message of unseen) {
		if (message.role === "user") unseenUsers.push(message);
		if (message.role !== "assistant") continue;
		if (message.provider === AGY_PROVIDER_ID && message.stopReason === "aborted") {
			// Pi can record an abort without an ACP responseId. Don't resend the cancelled input.
			unseenUsers.length = 0;
			continue;
		}
		return {
			ok: false,
			reason: mark
				? "Another model answered after Antigravity in this session. Antigravity cannot replay other models' turns; start a new Pi session (/new) or stay on the other model."
				: "Antigravity cannot continue a session with turns from another model. Start a new Pi session (/new) to use Antigravity.",
		};
	}
	return { ok: true, unseenUsers };
}

export function isSessionIncompatibleWithAgy(messages: readonly Message[], _retired?: ReadonlySet<string>): string | undefined {
	const mark = latestAgyTurnMark(messages);
	// Retirement requires a native fork; only session acquisition can tell whether it succeeds.
	const warm = mark !== undefined;
	const result = validateTurnContinuity({ warm, conversation: messages, mark });
	return result.ok ? undefined : result.reason;
}

export function assertValidAgySpawnArgs(args: readonly string[]): void {
	for (const [index, arg] of args.entries()) {
		const [flag, value] = arg.split("=", 2);
		if (flag === "--agent" || flag === "--dangerously-skip-permissions" ||
			(flag === "--include-default-customizations" && (value ?? args[index + 1]) === "false")) {
			throw new Error(`Forbidden Antigravity argument: ${arg}`);
		}
	}
}
