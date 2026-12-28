import assert from "node:assert/strict";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import {
	generateDiffString,
	initTheme,
	type Theme,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { AGY_EDIT_TOOL, type ApprovedToolDetails } from "../src/approval.ts";
import { approvalRenderers } from "../src/tool-renderers.ts";

initTheme("dark");

const stubTheme = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
} as unknown as Theme;

type RenderCtx = Parameters<NonNullable<ToolDefinition["renderCall"]>>[2];

function makeCtx(
	args: unknown,
	overrides: Partial<RenderCtx> = {},
): RenderCtx {
	return {
		args,
		expanded: false,
		isError: false,
		cwd: "/work",
		toolCallId: "edit-call-1",
		state: {},
		lastComponent: undefined,
		argsComplete: true,
		executionStarted: true,
		isPartial: false,
		showImages: false,
		outputPad: 1,
		durationMs: 1200,
		invalidate() {},
		keyHint: (_key, action) => `ctrl+o ${action}`,
		keyText: () => "ctrl+o",
		...overrides,
	};
}

const plain = (lines: readonly string[]) =>
	lines.map((line) => stripVTControlCharacters(line).trimEnd()).join("\n");

test("collapsed agy_edit renderResult focuses on the changed lines even with duration, path, and leading context", () => {
	const before = Array.from({ length: 40 }, (_, i) => `const line${i + 1} = ${i + 1};`);
	const after = [...before];
	before[19] = 'const answer = "before";';
	after[19] = 'const answer = "after";';
	const precomputed = generateDiffString(before.join("\n"), after.join("\n")).diff;

	const renderers = approvalRenderers(AGY_EDIT_TOOL);
	const args = { path: "/work/src/example.ts" };
	const details: ApprovedToolDetails = {
		path: "/work/src/example.ts",
		diffs: [{ path: "/work/src/example.ts", diff: precomputed }],
	};
	const component = renderers.renderResult!(
		{ content: [{ type: "text", text: "Edited /work/src/example.ts" }], details },
		{ expanded: false, isPartial: false },
		stubTheme,
		makeCtx(args, { durationMs: 1200 }),
	);
	const rendered = plain(component.render(100));
	assert.match(rendered, /1\.2s/);
	assert.match(rendered, /src\/example\.ts/);
	assert.match(rendered, /-20 const answer = "before";/);
	assert.match(rendered, /\+20 const answer = "after";/);
});

test("collapsed agy_edit renderCall focuses on changed lines when oldText has 6 leading context lines", () => {
	const sharedPrefix = [
		"function demo() {",
		"  const a = 1;",
		"  const b = 2;",
		"  const c = 3;",
		"  const d = 4;",
		"  const e = 5;",
	];
	const oldText = [...sharedPrefix, '  return "old";', "}"].join("\n");
	const newText = [...sharedPrefix, '  return "new";', "}"].join("\n");

	const renderers = approvalRenderers(AGY_EDIT_TOOL);
	const args = { path: "/work/src/demo.ts", oldText, newText };
	const component = renderers.renderCall!(args, stubTheme, makeCtx(args));
	const rendered = plain(component.render(100));
	assert.match(rendered, /Agy edit src\/demo\.ts/);
	assert.match(rendered, /-7\s+return "old";/);
	assert.match(rendered, /\+7\s+return "new";/);
});

test("agy_edit renderResult still renders legacy details.diffs entries with oldText/newText", () => {
	const renderers = approvalRenderers(AGY_EDIT_TOOL);
	const args = { path: "/work/src/legacy.ts" };
	const details: ApprovedToolDetails = {
		path: "/work/src/legacy.ts",
		diffs: [{ path: "/work/src/legacy.ts", oldText: "const legacy = 1;", newText: "const legacy = 2;" }],
	};
	const component = renderers.renderResult!(
		{ content: [{ type: "text", text: "Edited /work/src/legacy.ts" }], details },
		{ expanded: false, isPartial: false },
		stubTheme,
		makeCtx(args),
	);
	const rendered = plain(component.render(100));
	assert.match(rendered, /-1 const legacy = 1;/);
	assert.match(rendered, /\+1 const legacy = 2;/);
});

test("settled agy_edit does not duplicate the diff across renderCall and renderResult", () => {
	const renderers = approvalRenderers(AGY_EDIT_TOOL);
	const state: Record<string, unknown> = {};
	const args = { path: "/work/src/once.ts", oldText: "const v = 1;", newText: "const v = 2;" };

	const callComp = renderers.renderCall!(args, stubTheme, makeCtx(args, { state }));
	const pendingCallText = plain(callComp.render(100));
	assert.match(pendingCallText, /-1 const v = 1;/);
	assert.match(pendingCallText, /\+1 const v = 2;/);

	const finalDiff = generateDiffString("line1\nline2\nconst v = 1;", "line1\nline2\nconst v = 2;").diff;
	const resultComp = renderers.renderResult!(
		{
			content: [{ type: "text", text: "Edited /work/src/once.ts" }],
			details: { path: "/work/src/once.ts", diffs: [{ path: "/work/src/once.ts", diff: finalDiff }] },
		},
		{ expanded: false, isPartial: false },
		stubTheme,
		makeCtx(args, { state, durationMs: 800 }),
	);
	const settledCallText = plain(callComp.render(100));
	const settledResultText = plain(resultComp.render(100));
	const combined = `${settledCallText}\n${settledResultText}`;

	// Final diff with real line number appears once across the combined card.
	assert.equal(combined.match(/const v = 1;/g)?.length, 1);
	assert.equal(combined.match(/const v = 2;/g)?.length, 1);
	assert.match(combined, /-3 const v = 1;/);
	assert.match(combined, /\+3 const v = 2;/);
	assert.match(settledCallText, /Agy edit src\/once\.ts/);
});
