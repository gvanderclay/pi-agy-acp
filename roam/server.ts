import { constants } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import {
	callerKeyOf, constant, type Ctx, defineFacet, forbidden, type IdOf, invalid, InviteLinks, NO_THING, nul, obj,
	PersonId, type PiRoamPrincipal, SessionId, sessionOf, ShareList, type Static, str, union, until, whileFollowed,
	Workspace, WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { type ModelProviderInfo, type ModelsRefreshedAt, PromptCache } from "@earendil-works/pi-roam/v1/providers";
import {
	Gives, OneThing, People, RolePersons, runBlock, sameRuns, ServerRuntime, serveRequestTypes,
	ThingBlocks, type ThingRuns, Things, thingServer,
} from "@earendil-works/pi-roam/v1/server";
import {
	modelDefinition, ModelDefinitions, modelInfo, ModelRows, modelRows, setPromptCache,
} from "@earendil-works/pi-roam/v1/server/providers";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { offered, refreshCatalog, SavedCatalog, Snapshot } from "./catalog-server.ts";
import { ReadApproval } from "./approval-contract.ts";
import { AGY_LAUNCH_ENV, AGY_PROVIDER, AgyLaunch, AgyProvider } from "./contract.ts";
import { agyArgs, agyBinaries, agyProfile } from "./launch.ts";
import { messages } from "./messages.ts";
import { agyPlugin } from "./plugin.ts";

const Prepared = obj({ session: SessionId, owner: PersonId, folder: str(), binary: str(), profile: str() });
const Binding = union([nul(), Prepared]);
const Launch = agyPlugin.thingValue(AgyProvider, "launch", { version: 1, schema: Binding, empty: null });
const Cache = agyPlugin.thingValue(AgyProvider, "prompt-cache", {
	version: 1, schema: PromptCache, empty: { retention: "short", warm: false },
});

// Server-only objects: private paths must not be delivered to every holder of the interface.
const AgyId = str<IdOf<typeof AgyProvider>>();
const Stored = agyPlugin.local("stored", {
	version: 1, params: { thing: AgyId }, members: { launch: Binding, snapshot: Snapshot, rows: ModelRows },
});
const PrivateSession = agyPlugin.local("private-session", {
	version: 1, params: { workspace: WorkspaceId }, members: { home: str(), owner: whileFollowed(union([PersonId, nul()])) },
});
const Account = agyPlugin.local("account", {
	version: 1,
	params: { workspace: WorkspaceId, thing: AgyId },
	members: { approved: whileFollowed(union([nul(), AgyLaunch])), rows: ModelRows },
});


function runsOf({ folder, binary, profile }: Static<typeof Prepared>): Extract<ThingRuns, { kind: "command" }> {
	return { kind: "command", command: binary, args: agyArgs(profile), folder };
}

async function binaryAt(home: string): Promise<string> {
	const candidates = agyBinaries(home);
	for (const path of candidates) {
		try {
			await access(path, constants.X_OK);
			if ((await stat(path)).isFile()) return path;
		} catch { /* Not installed here. */ }
	}
	// Still permit setup before installation, without searching the user's PATH later.
	return candidates[0]!;
}

async function trustedFolder(folder: string): Promise<string> {
	if (isAbsolute(folder) && folder === folder.trim() && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(folder)) {
		try {
			const path = await realpath(folder);
			if (path !== "/" && path === resolve(folder) && (await stat(path)).isDirectory()) return path;
		} catch { /* Report a bad folder, not an OS error containing paths. */ }
	}
	throw invalid("args", "agy: expected a real, absolute project folder", { message: messages.message("badFolder") });
}

function manualLogin({ binary, profile }: AgyLaunch): string {
	const quote = (word: string) => `'${word.replaceAll("'", "'\\''")}'`;
	return `${quote(binary)} acp --gemini-dir ${quote(profile)} --login`;
}

function denied() {
	return forbidden("agy: requires the machine owner's private session on This device", {
		message: messages.message("privateOnly"),
	});
}

// Launches are immutable. A recovery only needs to compare the row with the value written before make committed.
async function recover(thing: IdOf<typeof AgyProvider>, ctx: Ctx<PiRoamPrincipal>) {
	const things = await ctx.get(Things, {});
	const row = await things.judgedRow({ thing }, ctx);
	if (row === null) return;
	const launch = (await ctx.get(Stored, { thing })).launch.value;
	if (launch && row.runs && sameRuns(row.runs, runsOf(launch))) return;
	const { token } = await things.markRuns({ thing }, ctx);
	await things.settleRuns({
		thing, token,
		current: launch ? { kind: "known", runs: runsOf(launch) } : { kind: "unknown", why: "No Antigravity setup" },
	}, ctx);
}

export default defineFacet((host, self) => {
	serveRequestTypes(self, [ReadApproval]);
	host.serve(Stored, ({ thing }, object) => {
		const snapshot = SavedCatalog.at(object, thing).value;
		return {
			launch: Launch.at(object, thing).value,
			snapshot,
			rows: modelRows(object, object.derive([snapshot], ([latest]) => offered(latest).map(modelInfo))),
		};
	});
	host.serve(PrivateSession, ({ workspace }, object) => {
		// Private alone isn't sufficient: inherited Admin passes it. ShareList covers inherited roles and
		// elevations; RolePersons also includes grants on individual things (e.g. the session agent).
		const info = object.get(Workspace, { workspace }).info;
		const roles = object.get(ShareList, { workspace, thing: NO_THING }).list;
		const people = object.get(RolePersons, { workspace }).persons;
		const links = object.get(InviteLinks, { workspace }).list;
		return {
			home: constant(object.registry(ServerRuntime).value.home),
			owner: object.derive([info, roles, people, links], ([place, shares, persons, invites]) => {
				if (!place.present || !place.private || place.kind !== SessionWorkspace.name) return null;
				if (invites.rows.length || persons.length !== 1) return null;
				const sole = persons[0]!;
				if (!shares.rows.some(({ owner, party }) => owner && party.kind === "person" && party.person === sole)) return null;
				for (const { party } of shares.rows) {
					if (party.kind === "person" && party.person === sole) continue;
					if (party.kind === "agent" && party.session === workspace) continue;
					return null;
				}
				return sole;
			}),
		};
	});
	host.serve(Account, ({ workspace, thing }, object) => {
		const { launch: stored, snapshot } = object.get(Stored, { thing });
		const { owner, home } = object.get(PrivateSession, { workspace });
		const policy = object.get(ThingBlocks, { thing, kind: AgyProvider.name }).judged;
		const device = object.get(OneThing, { kind: ThisDevice.name }).thing;
		const callerKey = callerKeyOf({ kind: "agent", session: sessionOf(workspace) });
		const grants = object.get(Gives, { workspace, callerKey }).answers;
		const approved = object.derive(
			[stored, owner, home, policy, device, grants],
			([launch, sole, root, judged, machine, answers]) => {
				if (!launch || launch.session !== workspace || launch.owner !== sole) return null;
				const provider = answers[thing];
				if (provider?.depth !== 0 || !provider.ticks.includes("use")) return null;
				if (!answers[machine]?.ticks.includes("work")) return null;
				if (!agyBinaries(root).includes(launch.binary) || launch.profile !== agyProfile(root, launch.session)) return null;
				const runs = runsOf(launch);
				if (runBlock(judged, runs) !== undefined) return null;
				return { ...launch, provider: thing, args: runs.args };
			},
		);
		const models = object.derive([approved, snapshot], ([ok, latest]) => ok ? offered(latest).map(modelInfo) : []);
		return { approved, rows: modelRows(object, models) };
	});
	thingServer(host, AgyProvider, {
		values: [Launch, Cache, SavedCatalog],
		policy: { restrict: { runs: {
			prepared: Prepared,
			prepare: async ({ folder }, { by, workspace }, ctx) => {
				const { person } = await (await ctx.get(People, {})).owner({}, ctx);
				if (by.kind !== "person" || by.person !== person) throw denied();
				const place = await ctx.get(PrivateSession, { workspace });
				if (await until(place.owner, () => true, ctx) !== person) throw denied();
				const session = sessionOf(workspace);
				const home = place.home.value;
				return {
					session, owner: person, folder: await trustedFolder(folder),
					binary: await binaryAt(home), profile: agyProfile(home, session),
				};
			},
			runsOf, recover,
		} } },
		making: async ({ by, kept, thing, prepared, workspace }, ctx) => {
			if (kept !== null || !prepared || by.kind !== "person") throw denied();
			if (prepared.owner !== by.person || prepared.session !== workspace) throw denied();
			const place = await ctx.get(PrivateSession, { workspace });
			if (await until(place.owner, () => true, ctx) !== by.person) throw denied();
			await Launch.start(thing, prepared, ctx);
		},
		implement: ({ thing, workspace, caller, granted, self: object }) => {
			// SessionModels reads public model metadata as the server at PI_WORKSPACE, not through a session.
			// It gets no launch or authorization. All other holds check access at the actual place of use.
			const account = caller.kind === "server" ? undefined : object.get(Account, { workspace, thing });
			const approved = account?.approved ?? constant(null);
			const cache = Cache.at(object, thing);
			const stored = object.get(Stored, { thing });
			const saved = SavedCatalog.at(object, thing);
			const runtime = object.registry(ServerRuntime);
			let refreshing = false;
			return {
				allowed: object.derive([approved], ([launch]) => launch !== null),
				setup: object.derive([approved, stored.snapshot], ([launch, { problem }]) => {
					if (!launch || caller.kind !== "person" || caller.person !== launch.owner) return null;
					return {
						folder: launch.folder, login: manualLogin(launch), problem: problem && messages.message(problem),
					};
				}),
				// Roam has no external-auth enum. This denotes the local CLI route, not a verified Google login.
				info: object.derive([stored.snapshot], ([{ problem }]): ModelProviderInfo => ({
					providerType: AGY_PROVIDER, providerName: "Antigravity (ACP)", method: "oauth",
					status: problem === "signedOut" ? "signInAgain" : "signedIn", catalog: { kind: "listed" },
				})),
				models: object.list("models", account?.rows ?? stored.rows).value,
				modelsRefreshedAt: object.derive([stored.snapshot], ([{ at }]): ModelsRefreshedAt =>
					at ? { kind: "refreshed", at } : { kind: "never" }),
				authorize: async (_args, ctx) => {
					const launch = await until(approved, () => true, ctx);
					if (!launch || caller.kind !== "agent" || caller.session !== launch.session || !granted.has("use")) {
						throw denied();
					}
					return { auth: {}, env: { [AGY_LAUNCH_ENV]: JSON.stringify(launch) } };
				},
				signInAgain: async () => { throw invalid("args", "agy: sign in manually using the command in Settings"); },
				refreshModels: async (_args, ctx) => {
					if (caller.kind !== "person" || !granted.has("manage")) throw denied();
					if (refreshing) throw invalid("args", "agy: refresh in progress");
					refreshing = true;
					try {
						return await refreshCatalog(runtime.value, caller.person, approved, saved, ctx);
					} finally {
						refreshing = false;
					}
				},
				promptCache: cache.value,
				setPromptCache: async (change, ctx) => {
					const launch = await until(approved, () => true, ctx);
					if (caller.kind !== "person" || caller.person !== launch?.owner) throw denied();
					if (change.warm) throw invalid("args", "agy: cache warming is disabled");
					return setPromptCache(cache, change, ctx);
				},
			};
		},
	});
	self.contribute(ModelDefinitions, [{
		kind: AgyProvider.name,
		definition: async (provider, model, ctx) => {
			// Roam has selected our kind's definition source for this provider.
			const stored = await ctx.get(Stored, { thing: provider as IdOf<typeof AgyProvider> });
			const found = offered(stored.snapshot.value).find(({ id }) => id === model);
			return found && modelDefinition(found);
		},
	}]);
});
