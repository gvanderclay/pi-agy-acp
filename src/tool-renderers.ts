import { stripVTControlCharacters } from "node:util";
import {
	generateDiffString, renderDiff, truncateToVisualLines,
	type AgentToolResult, type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { isRecord } from "./acp-wire.ts";
import {
	AGY_COMMAND_TOOL, AGY_EDIT_TOOL, AGY_MESSAGE_TOOL, AGY_OTHER_TOOL, AGY_SEARCH_TOOL, AGY_SUBAGENT_TOOL,
	AGY_TASK_TOOL, AGY_WRITE_TOOL, type AGY_TOOL_NAMES, type ApprovedToolDetails,
} from "./approval.ts";

const labels = {
	[AGY_COMMAND_TOOL]: "Agy $",
	[AGY_EDIT_TOOL]: "Agy edit",
	[AGY_WRITE_TOOL]: "Agy write",
	[AGY_SEARCH_TOOL]: "Agy web search",
	[AGY_SUBAGENT_TOOL]: "Agy subagent",
	[AGY_MESSAGE_TOOL]: "Agy message",
	[AGY_TASK_TOOL]: "Agy task",
	[AGY_OTHER_TOOL]: "Agy tool",
};

const clean = (text: string) => stripVTControlCharacters(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");

function preview(text: string, limit: number, hint: string) {
	let cached: { width: number; lines: readonly string[] } | undefined;
	return {
		render(width: number) {
			if (cached?.width === width) return cached.lines;
			const { visualLines, skippedCount } = truncateToVisualLines(text, limit, width, 0, "start");
			const lines = skippedCount
				? [...visualLines, ...truncateToVisualLines(`… ${hint}`, 1, width, 0, "start").visualLines]
				: visualLines;
			cached = { width, lines };
			return lines;
		},
		invalidate() { cached = undefined; },
	};
}

function formatArgs(args: Record<string, unknown>): string {
	return Object.entries(args).map(([key, value]) =>
		`${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`,
	).join("\n");
}

export function approvalRenderers(name: (typeof AGY_TOOL_NAMES)[number]): ToolRenderers {
	return {
		renderCall(input: unknown, theme, ctx) {
			const args = isRecord(input) ? input : {};
			const nested = isRecord(args.arguments) ? args.arguments : {};
			const taskSubject = typeof args.action === "string"
				? `${args.action}${typeof args.taskId === "string" ? ` ${args.taskId}` : ""}`
				: undefined;
			const subject = args.command ?? args.query ?? taskSubject ?? args.tool ?? args.path;
			let text = theme.fg("toolTitle", theme.bold(labels[name]));
			if (args.subagent === true) text += theme.fg("warning", " [subagent]");
			if (typeof subject === "string") text += ` ${theme.fg("accent", clean(subject))}`;
			if (typeof args.cwd === "string" && (ctx.expanded || args.cwd !== ctx.cwd)) {
				text += theme.fg("muted", ` in ${clean(args.cwd)}`);
			}
			if (args.tool && typeof args.path === "string") text += ` ${theme.fg("accent", clean(args.path))}`;
			if (ctx.expanded && typeof args.oldText === "string" && typeof args.newText === "string") {
				text += `\n${renderDiff(clean(generateDiffString(args.oldText, args.newText).diff))}`;
			} else if (ctx.expanded && typeof args.content === "string" && args.content.length > 0) {
				text += `\n${theme.fg("muted", clean(args.content))}`;
			}
			const summary = nested.Prompt ?? nested.Message;
			if (!ctx.expanded && typeof summary === "string") text += ` ${theme.fg("accent", clean(summary))}`;
			else if (ctx.expanded && Object.keys(nested).length) text += `\n${theme.fg("muted", clean(formatArgs(nested)))}`;
			else if (!ctx.expanded && !taskSubject && !args.tool && Object.keys(nested).length) text += `\n${theme.fg("muted", clean(formatArgs(nested)))}`;
			return preview(text, ctx.expanded ? Infinity : 2, ctx.keyHint("app.tools.expand", "to expand"));
		},
		renderResult(result: AgentToolResult<ApprovedToolDetails | undefined>, options, theme, ctx) {
			const details = result?.details;
			const failed = ctx.isError || result?.isError;
			const parts: string[] = [];
			if (failed) parts.push(theme.fg("error", "Failed"));
			else if (options.isPartial) parts.push(theme.fg("warning", "Running…"));
			if (typeof details?.exitCode === "number") {
				parts.push(theme.fg(failed || details.exitCode !== 0 ? "error" : "success", `exit ${details.exitCode}`));
			}
			const diffs = details?.diffs ?? [];
			const content = result?.content?.flatMap((item) => item.type === "text" ? [item.text] : []).join("\n");
			const output = details?.output || (failed || !diffs.length ? content : undefined);
			if (output) parts.push(theme.fg(failed ? "error" : "toolOutput", clean(output.trimEnd())));
			for (const item of diffs) {
				if (item.path) parts.push(theme.fg("accent", clean(item.path)));
				// Pi's display diff separates the +/- marker from the changed text with a space.
				const diff = typeof item.newText === "string" ? generateDiffString(item.oldText ?? "", item.newText).diff
					: item.diff?.replace(/^([+-])(?!\+\+ |-- )/gm, "$1 ");
				if (diff) parts.push(renderDiff(clean(diff)));
			}
			return preview(parts.join("\n") || theme.fg("muted", "No output"), options.expanded ? Infinity : 5,
				ctx.keyHint("app.tools.expand", "to expand"));
		},
	};
}
