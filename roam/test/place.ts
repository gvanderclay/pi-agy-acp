import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { type Context, sessionOf, until } from "@earendil-works/pi-roam/v1";
import { type MachineId, ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { callerKey, makeThing, makeWorkspace, OneThing, SessionAccess, Things } from "@earendil-works/pi-roam/v1/server";
import { type AgentThingId, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { owner, type TestServer } from "@earendil-works/pi-roam/v1/testing";
import { AgyProvider } from "../contract.ts";

/** Real private session on the test device, with no model yet. Install fake agy under server.home before calling. */
export async function privateSession(server: TestServer, context: Context, folder = join(server.home, "project")) {
	await mkdir(folder, { recursive: true });
	const by = await owner(server, context);
	return server.host.root(async (ctx) => {
		const things = await ctx.get(Things, {});
		const author = { kind: "person", person: by.person } as const;
		const device = await ctx.get(OneThing, { kind: ThisDevice.name });
		const machine = (await until(device.thing, (id) => id !== "", ctx)) as MachineId;
		const { workspace } = await makeWorkspace(things, SessionWorkspace, {
			workspace: await things.pi({}, ctx),
			name: "Private session",
			input: { shared: false, model: null, location: { kind: "folder", location: { machine, folder } } },
			by: author,
		}, ctx);
		const session = sessionOf(workspace);
		const access = await ctx.get(SessionAccess, { session, callerKey: callerKey(by) });
		const agent = (await until(access.answer, (answer) => answer !== null, ctx))!.agentThing as AgentThingId;
		const { thing: provider } = await makeThing(things, AgyProvider, {
			workspace, name: "Antigravity", input: { folder }, by: author,
		}, ctx);
		return { workspace, session, agent, provider, by, folder, machine };
	}, context);
}
