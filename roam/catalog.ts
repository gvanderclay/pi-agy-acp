import { arr, method, obj, oneOf, Session, SessionId, type Static, str } from "@earendil-works/pi-roam/v1";
import type { AcpSessionConfig } from "../src/acp-wire.ts";
import { modelsFromSessionConfig } from "../src/models.ts";
import { AgyLaunch } from "./contract.ts";
import { agyPlugin } from "./plugin.ts";

// Only offer validated public model fields. Never persist ACP session metadata, account information or raw config.
const efforts = ["none", "low", "medium", "high", "xhigh", "max"] as const;
export const CatalogModel = obj({
	id: str({ min: 1, max: 160, pattern: "^[a-zA-Z0-9][a-zA-Z0-9._:-]*$" }),
	name: str({ min: 1, max: 256, pattern: "^[^\\p{Cc}\\p{Cf}]+$" }),
	efforts: arr(oneOf(...efforts)),
});
export type CatalogModel = Static<typeof CatalogModel>;

export const AgyRefresh = agyPlugin.remote("refresh", {
	version: 1,
	params: { session: SessionId },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	methods: { probe: method(AgyLaunch, arr(CatalogModel)) },
});

export function catalogRows(config: AcpSessionConfig): CatalogModel[] {
	const models = modelsFromSessionConfig(config);
	if (!models.length || models.length > 256 || new Set(models.map((model) => model.id)).size !== models.length) {
		throw new Error("Antigravity did not return a usable model catalog.");
	}
	return models.map(({ id, name, thinkingLevelMap }) => ({
		id, name, efforts: efforts.filter((level) => Object.values(thinkingLevelMap ?? {}).includes(level)),
	}));
}

export function catalogModels(rows: readonly CatalogModel[]) {
	return modelsFromSessionConfig({
		model: { choices: rows.map(({ id, name }) => ({ value: id, name, description: undefined })), configId: null, currentValue: undefined },
		availableModelVariants: rows.flatMap(({ id, name, efforts }) => efforts.map((level) => ({ value: `${id}-${level}`, name, description: undefined }))),
		thoughtLevel: undefined,
	});
}
