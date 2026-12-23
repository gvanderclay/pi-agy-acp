import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context, constant } from "@earendil-works/pi-roam/v1";
import { ModelRows } from "@earendil-works/pi-roam/v1/server/providers";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { pageStandIns, standIn, standInRows, standInValue } from "@earendil-works/pi-roam/v1/testing/page";
import { type MakeState, ThingPart } from "@earendil-works/pi-roam/v1/web";
import { KindMake } from "@earendil-works/pi-roam/v1/web/kit";
import { waitFor } from "@testing-library/dom";
import { AGY_PROVIDER, AgyProvider } from "../contract.ts";
import web from "../web.tsx";

const workspace = ids.session("private-session");
const thing = ids.thing("agy", AgyProvider);
const folder = "/trusted/project";
const login = "'/home/owner/.local/bin/agy' acp --gemini-dir '/home/owner/profile' --login";

async function ownerPage(t: TestContext) {
	const settings = { folder, login, problem: null };
	const setup = standInValue<typeof settings | null>(settings);
	const models = standInRows("models", ModelRows, []);
	const page = await pageStandIns({
		as: { person: ids.person("owner"), name: "Owner", owner: true },
		tree: {
			workspace: ids.workspace("pi"), kind: ids.kind("pi.things.pi"), name: "Global",
			children: [{
				workspace, kind: SessionWorkspace.name, name: "Private", private: true,
				things: [{ thing, kind: AgyProvider.name, name: "Antigravity", ticks: ["read", "manage"] }],
			}],
		},
		serve: [models, standIn(AgyProvider, ({ self }) => ({
			setup: setup.watch(self), allowed: constant(true), models: models.list(self, "models").value,
			info: constant({
				providerType: AGY_PROVIDER, providerName: "Antigravity", method: "oauth", status: "signedIn",
				catalog: { kind: "listed" },
			} as const),
			modelsRefreshedAt: constant({ kind: "never" } as const),
			promptCache: constant({ retention: "short", warm: false } as const),
			refreshModels: async () => null,
			authorize: async () => assert.fail(),
			signInAgain: async () => assert.fail(),
			setPromptCache: async () => assert.fail(),
		}))],
		builtIns: ["things", "providers", "transcript", "preferences", "mentions"],
		facets: [{ name: "gvanderclay.agy", facet: web }],
	}, context);
	t.after(() => page.close(context));
	return { page, setup };
}

test("Make ignores suggested trust and requires the owner to type an absolute folder", async (t) => {
	const { page } = await ownerPage(t);
	const states: MakeState<unknown>[] = [];
	page.render(<KindMake kind={AgyProvider.name} workspace={workspace} blocked={false}
		prefill={{ folder: "/untrusted" }} onState={(state) => { states.push(state); }} />);
	const input = await page.screen.findByRole("textbox", { name: "Trusted project folder" });
	assert.equal((input as HTMLInputElement).value, "");
	await page.user.type(input, "relative");
	assert.equal(states.at(-1)?.kind, "missing");
	await page.user.clear(input);
	await page.user.type(input, folder);
	assert.deepEqual(states.at(-1), { kind: "ready", name: "Antigravity (ACP)", input: { folder } });
	assert.deepEqual(page.errors, []);
});

test("Settings shows the manual login, refreshes only on click and hides paths after revocation", async (t) => {
	const { page, setup } = await ownerPage(t);
	page.render(<ThingPart workspace={workspace} thing={thing} part="Settings" />);
	await page.screen.findByText(login);
	await page.screen.findByText(/not a verified list/);
	const refreshes = () => page.log.calls.filter((call) => call.method === "refreshModels");
	assert.equal(refreshes().length, 0);
	await page.user.click(await page.screen.findByRole("button", { name: "Refresh models" }));
	await waitFor(() => assert.equal(refreshes().length, 1));
	setup.set(null);
	await page.screen.findByText(/Unavailable/);
	assert.equal(page.screen.queryByText(login), null);
	assert.equal(page.screen.queryByText(folder), null);
	assert.equal(page.screen.queryByRole("button", { name: "Refresh models" }), null);
	assert.deepEqual(page.errors, []);
});
