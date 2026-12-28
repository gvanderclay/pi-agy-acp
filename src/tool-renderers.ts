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

interface CommandTruncationPreview {
	body: string;
}

const COMMAND_TRUNCATED_NOTICE = /^\s*The tool['’]s output was truncated due to being too long\b/i;
const COMMAND_OUTPUT_MARKER = /^\s*Command output:\s*$/i;
const COMMAND_EXIT_LINE = /^\s*Command exited with code\s+-?\d+\.?\s*$/i;

/**
 * Extracts the preview body from Antigravity's command truncation notice. The native notice and
 * its reference stay untouched in the transcript and expanded card.
 */
function parseCommandTruncation(output: string): CommandTruncationPreview | undefined {
	const lines = output.split("\n");
	const noticeIndex = lines.findIndex((line) => COMMAND_TRUNCATED_NOTICE.test(line));
	if (noticeIndex < 0) return undefined;
	for (let i = noticeIndex + 1; i < lines.length; i++) {
		if (COMMAND_OUTPUT_MARKER.test(lines[i] ?? "")) {
			return { body: lines.slice(i + 1).join("\n").replace(/^\n+/, "").trimEnd() };
		}
	}
	const previewIndex = lines.findIndex((line, i) => i > noticeIndex && /^\s*Here is a preview\b/i.test(line));
	if (previewIndex < 0) return { body: "" };
	let start = previewIndex + 1;
	while (start < lines.length) {
		const line = lines[start] ?? "";
		if (!line.trim() || COMMAND_EXIT_LINE.test(line) || COMMAND_OUTPUT_MARKER.test(line)) {
			start++;
			continue;
		}
		break;
	}
	return { body: lines.slice(start).join("\n").trimEnd() };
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

export function focusDiffLines(diff: string, maxLines: number, leadingContext = 2): string {
	if (!diff) return diff;
	const lines = diff.split("\n");
	const firstChanged = lines.findIndex((line) => /^[+-](?!\+\+ |-- )/.test(line));
	const start = firstChanged < 0 ? 0 : Math.max(0, firstChanged - leadingContext);
	return lines.slice(start, start + Math.max(0, maxLines)).join("\n");
}

function compactDiffPreview(rendered: string, width: number, maxLines: number): { lines: string[]; clipped: boolean } {
	const logical = rendered.split("\n");
	const shown = logical.slice(0, Math.max(0, maxLines));
	const lines: string[] = [];
	let clipped = logical.length > shown.length;
	for (const line of shown) {
		const visual = truncateToVisualLines(line, 1, width, 0, "start");
		lines.push(...visual.visualLines);
		if (visual.skippedCount > 0) clipped = true;
	}
	return { lines, clipped };
}

interface EditCallState {
	showPreview: boolean;
	hidePreview: () => void;
	setResultDiff: (hasDiff: boolean) => void;
	invalidate?: () => void;
}

function isEditCallState(value: unknown): value is EditCallState {
	return isRecord(value) && typeof value.showPreview === "boolean" &&
		typeof value.hidePreview === "function" && typeof value.setResultDiff === "function";
}

function getEditCallState(state: unknown): EditCallState {
	const record = isRecord(state) ? state : undefined;
	const existing = record && isEditCallState(record.editCall) ? record.editCall : undefined;
	if (existing) return existing;
	const editState: EditCallState = {
		showPreview: true,
		hidePreview() {
			editState.setResultDiff(true);
		},
		setResultDiff(hasDiff: boolean) {
			const show = !hasDiff;
			if (editState.showPreview === show) return;
			editState.showPreview = show;
			editState.invalidate?.();
		},
	};
	if (record) record.editCall = editState;
	return editState;
}

function itemDiff(item: { oldText?: string; newText?: string; diff?: string }): string | undefined {
	if (typeof item.diff === "string" && item.diff) {
		const lines = item.diff.split("\n");
		const omissionIndex = lines.findIndex((line) => /^\[\.\.\. \d+ bytes omitted \.\.\.\]$/.test(line));
		const partialIndex = omissionIndex >= 0 ? omissionIndex + 1 : -1;
		const detectionLines = partialIndex >= 0 && partialIndex < lines.length
			? [...lines.slice(0, partialIndex), ...lines.slice(partialIndex + 1)]
			: lines;
		const detectionText = detectionLines.join("\n");
		const unifiedPatch = /^(?:---|\+\+\+)(?:[ \t]|$)/m.test(detectionText) || /^@@/m.test(detectionText);
		if (unifiedPatch) return item.diff.replace(/^([+-])(?!\+\+[ \t]|--[ \t])/gm, "$1 ");
		const changedRows = detectionLines.filter((line) => /^[+-](?!\+\+ |-- )/.test(line));
		const piDisplayDiff = changedRows.length > 0 && changedRows.every((line) => /^[+-]\s*\d+ /.test(line));
		return piDisplayDiff
			? item.diff
			: item.diff.replace(/^([+-])(?!\+\+ |-- )/gm, "$1 ");
	}
	if (typeof item.newText === "string") return generateDiffString(item.oldText ?? "", item.newText).diff || undefined;
	return undefined;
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
			let headerText = theme.fg("toolTitle", theme.bold(labels[name]));
			if (args.subagent === true) headerText += theme.fg("warning", " [subagent]");
			if (name === AGY_COMMAND_TOOL && args.bypassSandbox === true) {
				headerText += theme.fg("warning", " [bypass sandbox]");
			}
			if (typeof subject === "string") headerText += ` ${theme.fg("accent", clean(subject))}`;
			if (name === AGY_WRITE_TOOL && ctx.expanded) {
				const flags = [args.overwrite === true ? "overwrite" : "", args.append === true ? "append" : ""].filter(Boolean);
				if (flags.length > 0) headerText += theme.fg("muted", ` [${flags.join(", ")}]`);
			}
			if (typeof args.cwd === "string" && (ctx.expanded || args.cwd !== ctx.cwd)) {
				headerText += theme.fg("muted", ` in ${clean(args.cwd)}`);
			}
			if (args.tool && displayPath) headerText += ` ${theme.fg("accent", clean(displayPath))}`;
			const rawDiff = typeof args.oldText === "string" && typeof args.newText === "string"
				? generateDiffString(args.oldText, args.newText).diff
				: "";
			const summary = nested.Prompt ?? nested.Message;
			let suffix = "";
			if (!ctx.expanded && typeof summary === "string") suffix += ` ${theme.fg("accent", clean(summary))}`;
			else if (ctx.expanded && Object.keys(nested).length) suffix += `\n${theme.fg("muted", clean(formatArgs(nested)))}`;
			else if (!ctx.expanded && !taskSubject && !args.tool && Object.keys(nested).length) suffix += `\n${theme.fg("muted", clean(formatArgs(nested)))}`;

			if (name === AGY_EDIT_TOOL) {
				const editState = getEditCallState(ctx.state);
				const hint = ctx.keyHint("app.tools.expand", "to expand");
				const base = headerText + suffix;
				let cachedKey: string | undefined;
				let cachedLines: readonly string[] | undefined;
				const component = {
					render(width: number) {
						const showDiff = Boolean(rawDiff) && editState.showPreview;
						const key = `${width}:${showDiff ? 1 : 0}:${ctx.expanded ? 1 : 0}`;
						if (cachedKey === key && cachedLines) return cachedLines;
						const lines: string[] = [];
						if (showDiff && ctx.expanded) {
							const rendered = renderDiff(clean(rawDiff), rawPath ? { filePath: rawPath } : undefined);
							lines.push(...preview(`${headerText}\n${rendered}${suffix}`, Infinity, hint).render(width));
						} else if (showDiff) {
							const focused = focusDiffLines(rawDiff, 8);
							const omitted = focused !== rawDiff;
							const rendered = renderDiff(clean(focused), rawPath ? { filePath: rawPath } : undefined);
							lines.push(...truncateToVisualLines(base, Infinity, width, 0, "start").visualLines);
							const block = compactDiffPreview(rendered, width, 8);
							lines.push(...block.lines);
							if (omitted || block.clipped) {
								lines.push(...truncateToVisualLines(`… ${hint}`, 1, width, 0, "start").visualLines);
							}
						} else {
							lines.push(...preview(base, ctx.expanded ? Infinity : 6, hint).render(width));
						}
						cachedKey = key;
						cachedLines = lines;
						return lines;
					},
					invalidate() {
						cachedKey = undefined;
						cachedLines = undefined;
					},
				};
				editState.invalidate = () => component.invalidate();
				return component;
			}

			let text = headerText;
			if (rawDiff) {
				const rendered = renderDiff(clean(rawDiff), rawPath ? { filePath: rawPath } : undefined);
				if (ctx.expanded) text += `\n${rendered}`;
				else text += `\n${rendered.split("\n").slice(0, 4).join("\n")}`;
			} else if (ctx.expanded && typeof args.content === "string" && args.content.length > 0) {
				text += `\n${highlightWriteContent(args.content, rawPath)}`;
			}
			text += suffix;
			return preview(text, ctx.expanded ? Infinity : 2, ctx.keyHint("app.tools.expand", "to expand"));
		},
		renderResult(result: AgentToolResult<ApprovedToolDetails | undefined>, options, theme, ctx) {
			const details = result?.details;
			const failed = details?.shellExit === true ? false : ctx.isError || result?.isError;
			const headerParts: string[] = [];
			if (failed) headerParts.push(theme.fg("error", "Failed"));
			else if (options.isPartial) headerParts.push(theme.fg("warning", "Running…"));
			if (typeof details?.exitCode === "number") {
				headerParts.push(theme.fg(failed || details.exitCode !== 0 ? "error" : "success", `exit ${details.exitCode}`));
			}
			const duration = !options.isPartial ? formatDurationMs(ctx.durationMs) : undefined;
			if (duration) headerParts.push(theme.fg("muted", duration));

			const diffs = details?.diffs ?? [];
			const content = result?.content?.flatMap((item) => item.type === "text" ? [item.text] : []).join("\n");
			const rawOutput = details?.output || (failed || !diffs.length ? content : undefined);
			const output = rawOutput ? stripAgyNoise(rawOutput) || rawOutput.trimEnd() : undefined;
			const cleanedOutput = output ? clean(output.trimEnd()) : undefined;
			const truncated = name === AGY_COMMAND_TOOL && !options.expanded && cleanedOutput !== undefined
				? parseCommandTruncation(cleanedOutput)
				: undefined;

			if (name === AGY_EDIT_TOOL && isRecord(ctx.state) && isEditCallState(ctx.state.editCall)) {
				ctx.state.editCall.setResultDiff(diffs.length > 0);
			}
			const commandFailed = failed || (typeof details?.exitCode === "number" && details.exitCode !== 0);
			const keep: "start" | "end" = name === AGY_COMMAND_TOOL && !failed && !options.expanded &&
				(!truncated || !commandFailed) ? "end" : "start";

			if (diffs.length > 0) {
				const hint = ctx.keyHint("app.tools.expand", "to expand");
				const header = headerParts.length > 0 ? headerParts.join(" · ") : undefined;
				const sections = diffs.map((item) => {
					const pathLine = item.path ? theme.fg("accent", clean(formatDisplayPath(item.path, ctx.cwd))) : undefined;
					const fullDiff = itemDiff(item);
					if (!fullDiff) return { item, pathLine };
					const diff = options.expanded ? fullDiff : focusDiffLines(fullDiff, 8);
					return { item, pathLine, diff, omitted: diff !== fullDiff };
				});
				return {
					render(width: number) {
						const lines: string[] = [];
						if (header) {
							const oneRowHeader = name === AGY_COMMAND_TOOL && !options.expanded &&
								(Boolean(truncated) || (keep === "end" && Boolean(output)));
							lines.push(...truncateToVisualLines(header, oneRowHeader ? 1 : Infinity, width, 0, "start").visualLines);
						}
						if (truncated) {
							const notice = `${theme.fg("warning", "Truncated")}${theme.fg("muted", ` · ${hint}`)}`;
							lines.push(...truncateToVisualLines(notice, 1, width, 0, "start").visualLines);
							if (truncated.body) {
								lines.push(...preview(theme.fg(failed ? "error" : "toolOutput", truncated.body), 4, "more output", keep).render(width));
							}
						} else if (output) {
							const styled = theme.fg(failed ? "error" : "toolOutput", cleanedOutput ?? "");
							if (keep === "end" && !options.expanded) {
								lines.push(...preview(styled, 4, hint, "end").render(width));
							} else {
								lines.push(...preview(styled, options.expanded ? Infinity : 4, hint, keep).render(width));
							}
						}
						for (const section of sections) {
							if (section.pathLine) {
								lines.push(...truncateToVisualLines(section.pathLine, Infinity, width, 0, "start").visualLines);
							}
							if (!section.diff) continue;
							const rendered = renderDiff(clean(section.diff), section.item.path ? { filePath: section.item.path } : undefined);
							if (options.expanded) {
								lines.push(...preview(rendered, Infinity, hint).render(width));
								continue;
							}
							const block = compactDiffPreview(rendered, width, 8);
							lines.push(...block.lines);
							if (section.omitted || block.clipped) {
								lines.push(...truncateToVisualLines(`… ${hint}`, 1, width, 0, "start").visualLines);
							}
						}
						if (lines.length === 0) {
							lines.push(...truncateToVisualLines(theme.fg("muted", "No output"), 1, width, 0, "start").visualLines);
						}
						return lines;
					},
					invalidate() {},
				};
			}

			const parts: string[] = [];
			if (headerParts.length > 0) parts.push(headerParts.join(" · "));
			if (truncated) {
				if (truncated.body) parts.push(theme.fg(failed ? "error" : "toolOutput", truncated.body));
			} else if (output) {
				parts.push(theme.fg(failed ? "error" : "toolOutput", cleanedOutput ?? ""));
			}
			if (truncated) {
				const headerOffset = headerParts.length > 0 ? 1 : 0;
				const header = headerOffset ? parts[0] : undefined;
				const body = parts.slice(headerOffset).join("\n");
				const hint = ctx.keyHint("app.tools.expand", "to expand");
				const notice = `${theme.fg("warning", "Truncated")}${theme.fg("muted", ` · ${hint}`)}`;
				return {
					render(width: number) {
						const lines: string[] = [];
						if (header) {
							lines.push(...truncateToVisualLines(header, 1, width, 0, "start").visualLines);
						}
						lines.push(...truncateToVisualLines(notice, 1, width, 0, "start").visualLines);
						if (body) lines.push(...preview(body, 4, "more output", keep).render(width));
						return lines;
					},
					invalidate() {},
				};
			}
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
