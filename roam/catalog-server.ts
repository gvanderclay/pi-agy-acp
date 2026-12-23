import {
	arr, checkValue, type Ctx, EpochMs, forbidden, invalid, NO_TIME, nul, obj, oneOf, type PersonId,
	type PiRoamPrincipal, PluginError, type Static, type ThingValueAt, union, type Watchable, withCancel,
} from "@earendil-works/pi-roam/v1";
import type { ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { BASELINE_MODELS } from "../src/models.ts";
import { AgyRefresh, CatalogModel, catalogModels } from "./catalog.ts";
import { type AgyLaunch, AgyProvider } from "./contract.ts";
import { messages } from "./messages.ts";
import { agyPlugin } from "./plugin.ts";

// Never persist a raw ACP response or exception. A failed probe leaves the last good catalog intact.
export const Snapshot = obj({
	at: EpochMs,
	rows: arr(CatalogModel),
	problem: union([nul(), oneOf("signedOut", "missingCli", "invalidLocation", "probeFailed")]),
});
type Snapshot = Static<typeof Snapshot>;
export const SavedCatalog = agyPlugin.thingValue(AgyProvider, "catalog", {
	version: 1, schema: Snapshot, empty: { at: NO_TIME, rows: [], problem: null },
});

export function offered({ rows }: Snapshot) {
	return rows.length ? catalogModels(rows) : BASELINE_MODELS;
}

function failure(error: unknown): NonNullable<Snapshot["problem"]> {
	if (error instanceof PluginError) {
		if (error.code === agyPlugin.id("signed-out")) return "signedOut";
		if (error.code === agyPlugin.id("missing-cli")) return "missingCli";
		if (error.code === agyPlugin.id("invalid-location")) return "invalidLocation";
	}
	return "probeFailed";
}

/** Called only by the owner's explicit Refresh. Keep the live gate attached until the worker returns. */
export async function refreshCatalog(
	runtime: ServerRuntime,
	person: PersonId,
	approved: Watchable<AgyLaunch | null>,
	saved: ThingValueAt<Snapshot>,
	ctx: Ctx<PiRoamPrincipal>,
) {
	const watch = await approved.watch(ctx);
	const { context, cancel } = withCancel(ctx);
	try {
		const launch = watch.value;
		if (launch?.owner !== person) throw forbidden("agy: only the private session's owner can refresh");
		watch.start(async (call) => {
			if (call.kind !== "value" || !call.value) cancel("Antigravity access revoked");
		});
		let rows: CatalogModel[];
		try {
			rows = await runtime.host.root(async (root) => {
				const worker = await root.get(AgyRefresh, { session: launch.session });
				return worker.probe(launch, root);
			}, context);
			if (!rows.length || rows.length > 256 || new Set(rows.map((m) => m.id)).size !== rows.length ||
				rows.some((m) => checkValue(CatalogModel, m) !== undefined || !m.name.trim() || m.efforts.length > 6)) {
				throw new Error("Invalid model catalog");
			}
		} catch (error) {
			context.abortSignal?.throwIfAborted();
			const problem = failure(error);
			await saved.update((current) => ({ ...current, problem }), ctx);
			throw invalid("args", "agy: unable to refresh models", { message: messages.message(problem) });
		}
		context.abortSignal?.throwIfAborted();
		return await saved.update(() => ({ at: Date.now() as EpochMs, rows, problem: null }), ctx);
	} finally {
		cancel();
		await watch.stop();
	}
}
