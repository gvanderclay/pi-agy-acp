import type { Message, UserMessage } from "@earendil-works/pi-ai";
import type { HandoffKind } from "./handoff.ts";
import { AGY_PROVIDER_ID } from "./models.ts";
import { agyTurnMark, type AgyTurnMark } from "./session-manager.ts";

export function latestAgyTurnMark(messages: readonly Message[]): AgyTurnMark | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const mark = agyTurnMark(messages[i]);
		if (mark) return mark;
	}
	return undefined;
}

export interface CrossProviderHandoffSlice {
	kind: HandoffKind;
	messages: Message[];
}

export type TurnContinuityResult =
	| { ok: true; unseenUsers: UserMessage[]; handoff?: CrossProviderHandoffSlice }
	| { ok: false; reason: string };

function sliceAfterMark(messages: readonly Message[], mark: AgyTurnMark | undefined): readonly Message[] {
	if (!mark) return messages;
	const anchor = messages.findLastIndex((message) => {
		const candidate = agyTurnMark(message);
		return candidate?.acpSessionId === mark.acpSessionId && candidate.timestamp === mark.timestamp &&
			candidate.messageId === mark.messageId;
	});
	// Compaction can remove the anchor. Never replay old users, or assume a tied reply preceded it.
	return anchor >= 0
		? messages.slice(anchor + 1)
		: messages.filter(
				(message) =>
					message.timestamp > mark.timestamp ||
					(message.role === "assistant" && message.timestamp === mark.timestamp && message.provider !== AGY_PROVIDER_ID),
			);
}

function isIncompleteAgyReply(message: Message): boolean {
	return (
		message.role === "assistant" &&
		message.provider === AGY_PROVIDER_ID &&
		(message.stopReason === "aborted" || message.stopReason === "error")
	);
}

function isForeignAssistant(message: Message): boolean {
	return message.role === "assistant" && message.provider !== AGY_PROVIDER_ID;
}

function isCompletedAssistant(message: Message): boolean {
	return message.role === "assistant" && message.stopReason !== "aborted" && message.stopReason !== "error";
}

function extractHandoffSlice(
	unseen: readonly Message[],
	mark: AgyTurnMark | undefined,
	includeAgyAssistants = false,
): {
	handoff: CrossProviderHandoffSlice | undefined;
	lastForeignTimestamp: number | undefined;
} {
	let lastForeignIdx = -1;
	for (let i = unseen.length - 1; i >= 0; i--) {
		const msg = unseen[i]!;
		if (isForeignAssistant(msg) || (includeAgyAssistants && isCompletedAssistant(msg))) {
			lastForeignIdx = i;
			break;
		}
	}
	if (lastForeignIdx < 0) return { handoff: undefined, lastForeignTimestamp: undefined };

	// Include any tool results immediately following the last assistant call so
	// failure flags can annotate the summarized tool line without leaking later user prompts.
	let handoffEnd = lastForeignIdx + 1;
	while (handoffEnd < unseen.length && unseen[handoffEnd]!.role === "toolResult") {
		handoffEnd += 1;
	}
	return {
		handoff: {
			kind: mark ? "intervening" : "initial",
			messages: unseen.slice(0, handoffEnd),
		},
		lastForeignTimestamp: unseen[lastForeignIdx]!.timestamp,
	};
}

export function validateTurnContinuity({ warm, conversation, mark, branchConversation, recoveredFromUnrecoverable }: {
	warm: boolean;
	conversation: readonly Message[];
	mark: AgyTurnMark | undefined;
	/** Full branch conversation (including turns hidden by Pi compaction), when available. */
	branchConversation?: readonly Message[];
	/** True when recovering into a fresh ACP session after a dead/overflowed Agy session was retired. */
	recoveredFromUnrecoverable?: boolean;
}): TurnContinuityResult {
	if (!warm && mark) {
		return {
			ok: false,
			reason: "Antigravity could not resume or fork this conversation without replaying history. Start a new Pi session (/new) to continue with Antigravity.",
		};
	}

	const includeAgyAssistants = Boolean(recoveredFromUnrecoverable && !mark);
	const unseen = sliceAfterMark(conversation, mark);
	const historyUnseen = branchConversation ? sliceAfterMark(branchConversation, mark) : unseen;
	const { handoff, lastForeignTimestamp } = extractHandoffSlice(historyUnseen, mark, includeAgyAssistants);

	if (!handoff) {
		// Also check `unseen` in case a test or extension put a prior reply only in `conversation`.
		const fallback = extractHandoffSlice(unseen, mark, includeAgyAssistants);
		if (!fallback.handoff) {
			const unseenUsers: UserMessage[] = [];
			for (const message of unseen) {
				if (message.role === "user") unseenUsers.push(message);
				else if (isIncompleteAgyReply(message)) unseenUsers.length = 0;
			}
			return { ok: true, unseenUsers };
		}
		return collectPostHandoffUsers(unseen, fallback.handoff, fallback.lastForeignTimestamp);
	}

	return collectPostHandoffUsers(unseen, handoff, lastForeignTimestamp);
}

function collectPostHandoffUsers(
	unseen: readonly Message[],
	handoff: CrossProviderHandoffSlice,
	lastForeignTimestamp: number | undefined,
): TurnContinuityResult {
	let lastNonUserIdx = -1;
	for (let i = unseen.length - 1; i >= 0; i--) {
		if (unseen[i]!.role !== "user") {
			lastNonUserIdx = i;
			break;
		}
	}

	let unseenUsers: UserMessage[];
	if (lastNonUserIdx >= 0) {
		unseenUsers = unseen.slice(lastNonUserIdx + 1).filter((m): m is UserMessage => m.role === "user");
	} else {
		// Pi compaction hid the foreign assistant message(s) from `conversation`.
		const users = unseen.filter((m): m is UserMessage => m.role === "user");
		if (lastForeignTimestamp !== undefined) {
			const afterForeign = users.filter((user) => user.timestamp > lastForeignTimestamp);
			unseenUsers = afterForeign.length > 0 ? afterForeign : users.slice(-1);
		} else {
			unseenUsers = users;
		}
	}
	return { ok: true, unseenUsers, handoff };
}

/**
 * Describes whether switching to `agy-native` on this branch will include a
 * bounded cross-provider handoff summary on the next message.
 */
export function describeAgyHandoff(messages: readonly Message[]): { kind: HandoffKind; notice: string } | undefined {
	const mark = latestAgyTurnMark(messages);
	const result = validateTurnContinuity({ warm: mark !== undefined, conversation: messages, mark });
	if (!result.ok || !result.handoff) return undefined;
	return result.handoff.kind === "initial"
		? {
				kind: "initial",
				notice: "Switching to Antigravity: a bounded summary of prior turns will be included on your next message.",
			}
		: {
				kind: "intervening",
				notice: "Returning to Antigravity: a bounded summary of intervening turns from another model will be included on your next message.",
			};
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
