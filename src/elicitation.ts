import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { isRecord, type AcpElicitationRequest, type AcpElicitationResponse } from "./acp-wire.ts";

type Dialogs = Pick<ExtensionUIContext, "select" | "input" | "confirm">;
const cancel = { action: "cancel" } as const;
const formKeys = new Set(["$schema", "type", "title", "description", "properties", "required", "additionalProperties"]);

function validField(entry: [string, unknown]): entry is [string, Record<string, unknown>] {
	const [name, field] = entry;
	if (!name.trim() || !isRecord(field)) return false;
	const allowed = ["type", "description", "title", "default"];
	if (field.type === "string") {
		allowed.push("enum", "minLength", "maxLength");
		if (field.enum !== undefined && (!Array.isArray(field.enum) || !field.enum.length ||
			!field.enum.every((value) => typeof value === "string" && value.trim()))) return false;
		for (const size of [field.minLength, field.maxLength]) {
			if (size !== undefined && (typeof size !== "number" || !Number.isInteger(size) || size < 0)) return false;
		}
	} else if (field.type === "number" || field.type === "integer") {
		allowed.push("minimum", "maximum");
		for (const bound of [field.minimum, field.maximum]) if (bound !== undefined && !Number.isFinite(bound)) return false;
	} else if (field.type !== "boolean") return false;
	return Object.keys(field).every((key) => allowed.includes(key));
}

export async function elicit(
	request: AcpElicitationRequest,
	ctx: { hasUI: boolean; ui: Dialogs; signal?: AbortSignal } | undefined,
): Promise<AcpElicitationResponse> {
	if (!ctx?.hasUI || !ctx.signal || ctx.signal.aborted || request.url !== undefined ||
		(request.mode !== undefined && request.mode !== "form")) return cancel;
	const { ui, signal } = ctx;
	const message = request.message?.trim();
	const schema = request.requestedSchema;
	if (!message || !isRecord(schema) || schema.type !== "object" || !isRecord(schema.properties) ||
		!Object.keys(schema).every((key) => formKeys.has(key)) ||
		(schema.additionalProperties !== undefined && typeof schema.additionalProperties !== "boolean")) return cancel;
	const properties = schema.properties;
	const required = schema.required === undefined ? [] : schema.required;
	if (!Array.isArray(required) || !required.every((key) => typeof key === "string" && Object.hasOwn(properties, key))) return cancel;
	const fields = Object.entries(properties);
	if (!fields.every(validField)) return cancel;
	if (fields.length === 0) {
		const agreed = await ui.confirm("Antigravity", message, { signal });
		return agreed && !signal.aborted ? { action: "accept", content: {} } : cancel;
	}

	const answers = new Map<string, string | number | boolean>();
	for (const [key, field] of fields) {
		if (signal.aborted) return cancel;
		const label = typeof field.title === "string" ? field.title : key;
		const title = [message, label, typeof field.description === "string" ? field.description : ""].filter(Boolean).join("\n");
		// Pi 1.10 confirm returns false for both No and Esc. Only select distinguishes the two.
		if (field.type === "boolean") {
			const value = await ui.select(title, ["Yes", "No"], { signal });
			if (value !== "Yes" && value !== "No") return cancel;
			answers.set(key, value === "Yes");
			continue;
		}
		const choices = Array.isArray(field.enum) ? field.enum : undefined;
		const value = choices ? await ui.select(title, choices, { signal })
			: await ui.input(title, required.includes(key) ? String(field.type) : "Leave blank to skip", { signal });
		if (typeof value !== "string" || (choices && !choices.includes(value))) return cancel;
		if (!value.trim()) {
			if (required.includes(key)) return cancel;
			continue;
		}
		if (field.type === "string") {
			const length = [...value].length;
			if ((typeof field.minLength === "number" && length < field.minLength) ||
				(typeof field.maxLength === "number" && length > field.maxLength)) return cancel;
			answers.set(key, value);
		} else {
			const number = Number(value);
			if (!Number.isFinite(number) || !/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value.trim()) ||
				(field.type === "integer" && !Number.isSafeInteger(number)) ||
				(typeof field.minimum === "number" && number < field.minimum) ||
				(typeof field.maximum === "number" && number > field.maximum)) return cancel;
			answers.set(key, number);
		}
	}
	return signal.aborted ? cancel : { action: "accept", content: Object.fromEntries(answers) };
}
