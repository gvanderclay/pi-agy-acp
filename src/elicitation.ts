import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { isRecord, type AcpElicitationRequest, type AcpElicitationResponse } from "./acp-wire.ts";
import { enqueueDialog, visibleText } from "./permissions-ui.ts";

type Dialogs = Pick<ExtensionUIContext, "select" | "input" | "confirm">;
const cancel = { action: "cancel" } as const;
const formKeys = new Set(["$schema", "type", "title", "description", "properties", "required", "additionalProperties"]);

interface OptionChoice {
	value: string;
	label: string;
}

function parseOptionChoices(field: Record<string, unknown>): OptionChoice[] | undefined {
	if (Array.isArray(field.enum)) {
		if (field.enum.length === 0 || !field.enum.every((v) => typeof v === "string" && v.trim().length > 0)) {
			return undefined;
		}
		const names = Array.isArray(field.enumNames) ? field.enumNames : undefined;
		return field.enum.map((value, idx) => ({
			value,
			label: names && typeof names[idx] === "string" && names[idx].trim() ? visibleText(names[idx]) : visibleText(value),
		}));
	}
	const variants = Array.isArray(field.oneOf) ? field.oneOf : Array.isArray(field.anyOf) ? field.anyOf : undefined;
	if (!variants || variants.length === 0) return undefined;
	const choices: OptionChoice[] = [];
	for (const entry of variants) {
		if (!isRecord(entry) || typeof entry.const !== "string" || !entry.const.trim()) return undefined;
		const title = typeof entry.title === "string" && entry.title.trim() ? visibleText(entry.title) : visibleText(entry.const);
		choices.push({ value: entry.const, label: title });
	}
	return choices.length > 0 ? choices : undefined;
}

function validField(entry: [string, unknown]): entry is [string, Record<string, unknown>] {
	const [name, field] = entry;
	if (!name.trim() || !isRecord(field)) return false;
	const allowed = ["type", "description", "title", "default"];
	if (field.type === "string") {
		allowed.push("enum", "enumNames", "oneOf", "anyOf", "minLength", "maxLength", "format");
		if (field.enum !== undefined || field.oneOf !== undefined || field.anyOf !== undefined) {
			if (!parseOptionChoices(field)) return false;
		}
		for (const size of [field.minLength, field.maxLength]) {
			if (size !== undefined && (typeof size !== "number" || !Number.isInteger(size) || size < 0)) return false;
		}
	} else if (field.type === "number" || field.type === "integer") {
		allowed.push("minimum", "maximum");
		for (const bound of [field.minimum, field.maximum]) if (bound !== undefined && !Number.isFinite(bound)) return false;
	} else if (field.type === "array") {
		allowed.push("items", "minItems", "maxItems", "uniqueItems");
		if (!isRecord(field.items)) return false;
		if (!parseOptionChoices(field.items)) return false;
		for (const size of [field.minItems, field.maxItems]) {
			if (size !== undefined && (typeof size !== "number" || !Number.isInteger(size) || size < 0)) return false;
		}
	} else if (field.type !== "boolean") return false;
	return Object.keys(field).every((key) => allowed.includes(key));
}

function disambiguateLabels(choices: readonly OptionChoice[]): string[] {
	const counts = new Map<string, number>();
	for (const c of choices) counts.set(c.label, (counts.get(c.label) ?? 0) + 1);
	return choices.map((c) => ((counts.get(c.label) ?? 0) > 1 ? `${c.label} (${visibleText(c.value)})` : c.label));
}

async function promptMultiSelect(
	ui: Dialogs,
	title: string,
	choices: readonly OptionChoice[],
	signal: AbortSignal,
	minItems: number,
	maxItems: number | undefined,
	initial: readonly string[],
	hasOther: boolean,
): Promise<{ selected: string[]; otherText?: string } | undefined> {
	const selected = new Set<string>(initial.filter((v) => choices.some((c) => c.value === v)));
	let otherText: string | undefined;
	const labels = disambiguateLabels(choices);

	while (!signal.aborted) {
		const doneLabel = `Done (${selected.size}${otherText ? "+other" : ""} selected)`;
		const items = choices.map((c, idx) => `${selected.has(c.value) ? "[x]" : "[ ]"} ${labels[idx]!}`);
		const otherItemLabel = hasOther ? `${otherText ? "[x]" : "[ ]"} Other…${otherText ? ` (${otherText})` : ""}` : undefined;
		if (otherItemLabel) items.push(otherItemLabel);
		items.push(doneLabel);

		const pick = await ui.select(title, items, { signal });
		if (pick === undefined || signal.aborted) return undefined;
		if (pick === doneLabel) {
			const count = selected.size + (otherText ? 1 : 0);
			if (count < minItems) continue;
			if (maxItems !== undefined && count > maxItems) continue;
			return { selected: [...selected], ...(otherText ? { otherText } : {}) };
		}
		if (otherItemLabel && pick === otherItemLabel) {
			const entered = await ui.input(`${title}\nEnter custom value:`, otherText ?? "", { signal });
			if (signal.aborted) return undefined;
			otherText = entered?.trim() || undefined;
			continue;
		}
		const idx = items.indexOf(pick);
		if (idx >= 0 && idx < choices.length) {
			const value = choices[idx]!.value;
			if (selected.has(value)) selected.delete(value);
			else if (maxItems === undefined || selected.size + (otherText ? 1 : 0) < maxItems) selected.add(value);
		}
	}
	return undefined;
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

	return await enqueueDialog(async (): Promise<AcpElicitationResponse> => {
		if (signal.aborted) return cancel;
		const safeMessage = visibleText(message);
		if (fields.length === 0) {
			const agreed = await ui.confirm("Antigravity", safeMessage, { signal });
			return agreed && !signal.aborted ? { action: "accept", content: {} } : cancel;
		}

		// Fold optional `<key>_other` string fields into their parent enum/array field.
		const foldedOtherKeys = new Set<string>();
		const fieldMap = new Map(fields);
		for (const [key, field] of fields) {
			const hasChoices =
				(field.type === "string" && parseOptionChoices(field) !== undefined) ||
				(field.type === "array" && isRecord(field.items) && parseOptionChoices(field.items) !== undefined);
			if (!hasChoices) continue;
			const otherKey = `${key}_other`;
			const otherField = fieldMap.get(otherKey);
			// Only fold `<key>_other` for optional parent fields (or array fields that can still emit `[]`)
			// so selecting "Other…" never violates `schema.required` on a required single-select enum.
			const canFoldParent = field.type === "array" || !required.includes(key);
			if (canFoldParent && otherField && otherField.type === "string" && !required.includes(otherKey) && !parseOptionChoices(otherField)) {
				foldedOtherKeys.add(otherKey);
			}
		}

		const visibleFields = fields.filter(([key]) => !foldedOtherKeys.has(key));
		const answers = new Map<string, string | number | boolean | string[]>();
		for (let i = 0; i < visibleFields.length; i++) {
			const [key, field] = visibleFields[i]!;
			if (signal.aborted) return cancel;
			const stepPrefix = visibleFields.length > 1 ? `[${i + 1}/${visibleFields.length}] ` : "";
			const label = typeof field.title === "string" ? visibleText(field.title) : visibleText(key);
			const desc = typeof field.description === "string" ? visibleText(field.description) : "";
			const title = [safeMessage, `${stepPrefix}${label}`, desc].filter(Boolean).join("\n");

			// Pi 1.10 confirm returns false for both No and Esc. Only select distinguishes the two.
			if (field.type === "boolean") {
				const value = await ui.select(title, ["Yes", "No"], { signal });
				if (value !== "Yes" && value !== "No") return cancel;
				answers.set(key, value === "Yes");
				continue;
			}

			if (field.type === "array") {
				const choices = parseOptionChoices(field.items as Record<string, unknown>);
				if (!choices) return cancel;
				const minItems = typeof field.minItems === "number" ? field.minItems : required.includes(key) ? 1 : 0;
				const maxItems = typeof field.maxItems === "number" ? field.maxItems : undefined;
				const initial = Array.isArray(field.default) ? field.default.filter((v): v is string => typeof v === "string") : [];
				const otherKey = `${key}_other`;
				const hasOther = foldedOtherKeys.has(otherKey);
				const picked = await promptMultiSelect(ui, title, choices, signal, minItems, maxItems, initial, hasOther);
				if (!picked) return cancel;
				if (picked.selected.length > 0 || required.includes(key)) answers.set(key, picked.selected);
				if (picked.otherText) answers.set(otherKey, picked.otherText);
				continue;
			}

			const choices = parseOptionChoices(field);
			if (choices) {
				const labels = disambiguateLabels(choices);
				const otherKey = `${key}_other`;
				const hasOther = foldedOtherKeys.has(otherKey);
				const selectOptions = hasOther ? [...labels, "Other…"] : labels;
				const picked = await ui.select(title, selectOptions, { signal });
				if (typeof picked !== "string") return cancel;
				if (hasOther && picked === "Other…") {
					const custom = await ui.input(`${title}\nEnter custom value:`, "", { signal });
					if (typeof custom !== "string" || !custom.trim()) return cancel;
					answers.set(otherKey, custom.trim());
					continue;
				}
				const idx = labels.indexOf(picked);
				if (idx < 0) return cancel;
				answers.set(key, choices[idx]!.value);
				continue;
			}

			const defaultHint =
				typeof field.default === "string" || typeof field.default === "number"
					? `Default: ${field.default}`
					: required.includes(key)
						? String(field.type)
						: "Leave blank to skip";
			const value = await ui.input(title, defaultHint, { signal });
			if (typeof value !== "string") return cancel;
			if (!value.trim()) {
				if (typeof field.default === "string" && field.type === "string") {
					answers.set(key, field.default);
					continue;
				}
				if (typeof field.default === "number" && (field.type === "number" || field.type === "integer")) {
					answers.set(key, field.default);
					continue;
				}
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
	});
}
