import assert from "node:assert/strict";
import { test } from "node:test";
import { parseElicitationRequest } from "../src/acp-wire.ts";
import { elicit } from "../src/elicitation.ts";

function form(properties: Record<string, unknown>, required: string[] = []) {
	return parseElicitationRequest({ message: "Configure", requestedSchema: { type: "object", properties, required } });
}

const ctx = {
	hasUI: true,
	signal: new AbortController().signal,
	ui: { select: async () => "No", input: async () => "3", confirm: async () => true },
};

test("form replies distinguish explicit No from dismissal and preserve typed answers", async () => {
	const request = form({ enabled: { type: "boolean" }, count: { type: "integer", minimum: 2 }, ratio: { type: "number" } });
	assert.deepEqual(await elicit(request, ctx), { action: "accept", content: { enabled: false, count: 3, ratio: 3 } });
	assert.deepEqual(await elicit(request, { ...ctx, ui: { ...ctx.ui, select: async () => undefined } }), { action: "cancel" });
	assert.deepEqual(await elicit(form({}), ctx), { action: "accept", content: {} });
	assert.deepEqual(await elicit(form({}), { ...ctx, ui: { ...ctx.ui, confirm: async () => false } }), { action: "cancel" });
});

test("forms reject malformed, unsupported, or invalid fields without sending partial values", async () => {
	for (const request of [
		parseElicitationRequest({ mode: "url", message: "Link?", url: "https://example.com" }),
		parseElicitationRequest({ message: "Missing schema" }),
		form({}, ["missing"]), form({ nested: { type: "object" } }), form({ files: { type: "array" } }),
		form({ choice: { type: "string", enum: [] } }), form({ choice: { type: "string", enum: [1, 2] } }),
		form({ choice: { type: "string", enum: ["fast", "safe"] } }), form({ name: { type: "string", minLength: 2 } }),
		form({ count: { type: "number", maximum: 2 } }), form({ count: { type: "integer", minimum: 4 } }),
	]) assert.deepEqual(await elicit(request, ctx), { action: "cancel" });
	for (const value of ["1.1", "Infinity", "NaN", "", "0xFF", undefined]) {
		assert.deepEqual(await elicit(form({ count: { type: "integer" } }, ["count"]), {
			...ctx, ui: { ...ctx.ui, input: async () => value },
		}), { action: "cancel" });
	}
});

test("an aborted Pi dialog cancels the entire form even if the last answer arrives", async () => {
	const controller = new AbortController();
	const request = form({ enabled: { type: "boolean" }, note: { type: "string" } });
	const response = await elicit(request, {
		...ctx, signal: controller.signal,
		ui: { ...ctx.ui, input: async (_, __, opts) => {
			assert.equal(opts?.signal, controller.signal);
			controller.abort();
			return "late";
		} },
	});
	assert.deepEqual(response, { action: "cancel" });
	assert.deepEqual(await elicit(request, { ...ctx, signal: controller.signal }), { action: "cancel" });
	assert.deepEqual(await elicit(request, { ...ctx, hasUI: false }), { action: "cancel" });
});
