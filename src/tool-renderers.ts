import { relative } from "node:path";
import { stripVTControlCharacters } from "node:util";
import {
	generateDiffString,
	getLanguageFromPath,
	highlightCode,
	renderDiff,
	truncateToVisualLines,
	type AgentToolResult,
	type ToolRenderers,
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
const AGY_METADATA_LINES = /^(?:Created At|Completed At|Command ID|Exit Code):\s.*$/gm;

function stripAgyNoise(text: string): string {
	return text.replace(AGY_METADATA_LINES, "").replace(/\n{3,}/g, "\n\n").trim();
}

function formatDisplayPath(target: string, cwd: string): string {
	const rel = relative(cwd, target);
	if (rel && !rel.startsWith("..") && !rel.startsWith("/")) return rel;
	return target;
}

function formatDurationMs(ms: number | undefined): string | undefined {
	if (ms === undefined || !Number.isFinite(ms) || ms < 0) return undefined;
	if (ms < 1_000) return `${Math.round(ms)}ms`;
	const secs = ms / 1_000;
	if (secs < 60) return `${secs.toFixed(1)}s`;
	const mins = Math.floor(secs / 60);
	const rem = Math.round(secs % 60);
	return `${mins}m ${String(rem).padStart(2, "0")}s`;
}

function preview(text: string, limit: number, hint: string, keep: "start" | "end" = "start") {
	let cached: { width: number; lines: readonly string[] } | undefined;
	return {
		render(width: number) {
			if (cached?.width === width) return cached.lines;
			const { visualLines, skippedCount } = truncateToVisualLines(text, limit, width, 0, keep);
			const hintLines = skippedCount
				? truncateToVisualLines(`… ${hint}`, 1, width, 0, "start").visualLines
				: [];
			const lines = skippedCount
				? keep === "end"
					? [...hintLines, ...visualLines]
					: [...visualLines, ...hintLines]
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

function highlightWriteContent(content: string, path: string | undefined): string {
	const cleaned = clean(content);
	if (!path) return cleaned;
	const lang = getLanguageFromPath(path);
	if (!lang) return cleaned;
	try {
		return highlightCode(cleaned, lang).join("\n");
	} catch {
		return cleaned;
	}
}

export function approvalRenderers(name: (typeof AGY_TOOL_NAMES)[number]): ToolRenderers {
	return {
		renderCall(input: unknown, theme, ctx) {
			const args = isRecord(input) ? input : {};
			const nested = isRecord(args.arguments) ? args.arguments : {};
			const taskSubject = typeof args.action === "string"
				? `${args.action}${typeof args.taskId === "string" ? ` ${args.taskId}` : ""}`
				: undefined;
			const rawPath = typeof args.path === "string" ? args.path : undefined;
			const displayPath = rawPath ? formatDisplayPath(rawPath, ctx.cwd) : undefined;
			const subject = args.command ?? args.query ?? taskSubject ?? args.tool ?? displayPath;
			let text = theme.fg("toolTitle", theme.bold(labels[name]));
			if (args.subagent === true) text += theme.fg("warning", " [subagent]");
			if (name === AGY_COMMAND_TOOL && args.bypassSandbox === true) {
				text += theme.fg("warning", " [bypass sandbox]");
			}
			if (typeof subject === "string") text += ` ${theme.fg("accent", clean(subject))}`;
			if (name === AGY_WRITE_TOOL && ctx.expanded) {
				const flags = [args.overwrite === true ? "overwrite" : "", args.append === true ? "append" : ""].filter(Boolean);
				if (flags.length > 0) text += theme.fg("muted", ` [${flags.join(", ")}]`);
			}
			if (typeof args.cwd === "string" && (ctx.expanded || args.cwd !== ctx.cwd)) {
				text += theme.fg("muted", ` in ${clean(args.cwd)}`);
			}
			if (args.tool && displayPath) text += ` ${theme.fg("accent", clean(displayPath))}`;
			if (typeof args.oldText === "string" && typeof args.newText === "string") {
				const diff = generateDiffString(args.oldText, args.newText).diff;
				if (diff) {
					const rendered = renderDiff(clean(diff), rawPath ? { filePath: rawPath } : undefined);
					if (ctx.expanded) text += `\n${rendered}`;
					else text += `\n${rendered.split("\n").slice(0, 4).join("\n")}`;
				}
			} else if (ctx.expanded && typeof args.content === "string" && args.content.length > 0) {
				text += `\n${highlightWriteContent(args.content, rawPath)}`;
			}
			const summary = nested.Prompt ?? nested.Message;
			if (!ctx.expanded && typeof summary === "string") text += ` ${theme.fg("accent", clean(summary))}`;
			else if (ctx.expanded && Object.keys(nested).length) text += `\n${theme.fg("muted", clean(formatArgs(nested)))}`;
			else if (!ctx.expanded && !taskSubject && !args.tool && Object.keys(nested).length) text += `\n${theme.fg("muted", clean(formatArgs(nested)))}`;
			const collapsedLimit = name === AGY_EDIT_TOOL && typeof args.oldText === "string" ? 6 : 2;
			return preview(text, ctx.expanded ? Infinity : collapsedLimit, ctx.keyHint("app.tools.expand", "to expand"));
		},
		renderResult(result: AgentToolResult<ApprovedToolDetails | undefined>, options, theme, ctx) {
			const details = result?.details;
			const failed = ctx.isError || result?.isError;
			const headerParts: string[] = [];
			if (failed) headerParts.push(theme.fg("error", "Failed"));
			else if (options.isPartial) headerParts.push(theme.fg("warning", "Running…"));
			if (typeof details?.exitCode === "number") {
				headerParts.push(theme.fg(failed || details.exitCode !== 0 ? "error" : "success", `exit ${details.exitCode}`));
			}
			const duration = !options.isPartial ? formatDurationMs(ctx.durationMs) : undefined;
			if (duration) headerParts.push(theme.fg("muted", duration));

			const parts: string[] = [];
			if (headerParts.length > 0) parts.push(headerParts.join(" · "));

			const diffs = details?.diffs ?? [];
			const content = result?.content?.flatMap((item) => item.type === "text" ? [item.text] : []).join("\n");
			const rawOutput = details?.output || (failed || !diffs.length ? content : undefined);
			const output = rawOutput ? stripAgyNoise(rawOutput) || rawOutput.trimEnd() : undefined;
			if (output) parts.push(theme.fg(failed ? "error" : "toolOutput", clean(output.trimEnd())));
			for (const item of diffs) {
				if (item.path) parts.push(theme.fg("accent", clean(formatDisplayPath(item.path, ctx.cwd))));
				// Pi's display diff separates the +/- marker from the changed text with a space.
				const diff = typeof item.newText === "string" ? generateDiffString(item.oldText ?? "", item.newText).diff
					: item.diff?.replace(/^([+-])(?!\+\+ |-- )/gm, "$1 ");
				if (diff) parts.push(renderDiff(clean(diff), item.path ? { filePath: item.path } : undefined));
			}
			const keep: "start" | "end" = name === AGY_COMMAND_TOOL && !failed && !options.expanded ? "end" : "start";
			if (keep === "end" && headerParts.length > 0 && parts.length > 1) {
				const header = parts[0]!;
				const body = parts.slice(1).join("\n");
				return {
					render(width: number) {
						const headerLines = truncateToVisualLines(header, 1, width, 0, "start").visualLines;
						const bodyPreview = preview(body, 4, ctx.keyHint("app.tools.expand", "to expand"), "end");
						return [...headerLines, ...bodyPreview.render(width)];
					},
					invalidate() {},
				};
			}
			return preview(
				parts.join("\n") || theme.fg("muted", "No output"),
				options.expanded ? Infinity : 5,
				ctx.keyHint("app.tools.expand", "to expand"),
				keep,
			);
		},
	};
}
