import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context, checkValue, until, Workspace } from "@earendil-works/pi-roam/v1";
import { SessionModels } from "@earendil-works/pi-roam/v1/providers";
import { makeThing, Things } from "@earendil-works/pi-roam/v1/server";
import { ids, person, within } from "@earendil-works/pi-roam/v1/testing";
import { BASELINE_MODELS } from "../../src/models.ts";
import { AGY_LAUNCH_ENV, AGY_PROVIDER, AgyLaunch, AgyProvider } from "../contract.ts";
import { agyArgs, agyProfile } from "../launch.ts";
import { agyServer, installFake } from "./fixture.ts";
import { privateSession } from "./place.ts";

test("the approved session alone sees the bootstrap catalog and authorizes a policy-bound local launch", async (t) => {
	const server = await agyServer(t, context);
	const binary = await installFake(server);
	const { workspace, session, provider: thing, folder, by, agent } = await privateSession(server, context);
	const params = { workspace, thing };
	const profile = agyProfile(server.home, session);
	const args = agyArgs(profile);
	const other = await person(server, { name: "Other" }, context);
	const party = { kind: "person", person: other.person } as const;

	await server.host.root(async (ctx) => {
		const things = await ctx.get(Things, {});
		assert.deepEqual((await things.judgedRow({ thing }, ctx))?.runs, { kind: "command", command: binary, args, folder });
		const sessionModels = await ctx.get(SessionModels, { workspace, agents: "own" });
		await until(sessionModels.complete, Boolean, within("session model picker", ctx));
		assert.ok(sessionModels.providers.value.includes(thing));
		const selected = BASELINE_MODELS[0]!;
		assert.deepEqual(await sessionModels.definition!({ provider: thing, model: ids.model(selected.id) }, ctx), selected);
		const make = (target: typeof workspace, path: string, maker = by) => makeThing(things, AgyProvider, {
			workspace: target, name: "Wrong", input: { folder: path }, by: { kind: "person", person: maker.person },
		}, ctx);
		await assert.rejects(make(await things.pi({}, ctx), folder));
		await assert.rejects(make(workspace, folder, other));
		await assert.rejects(make(workspace, "./relative"));
		await assert.rejects(make(workspace, join(folder, "missing")));
	}, context);

	await server.host.root(async (ctx) => {
		const ref = await ctx.get(AgyProvider.contract, params);
		assert.equal(ref.authorize, undefined);
		assert.equal(ref.info.value.providerType, AGY_PROVIDER);
		assert.equal(ref.promptCache.value.warm, false);
		await assert.rejects(ref.setPromptCache!({ warm: true }, ctx));
		assert.deepEqual(ref.modelsRefreshedAt.value, { kind: "never" });
		const setup = await until(ref.setup, () => true, ctx);
		assert.equal(setup?.folder, folder);
		assert.equal(setup?.login, `'${binary}' acp --gemini-dir '${profile}' --login`);
		const models = await until(ref.models, () => true, ctx);
		assert.deepEqual(models.rows.map((m) => m.model), BASELINE_MODELS.toSorted((a, b) => a.name.localeCompare(b.name)).map((m) => m.id));
	}, context, { principal: by });

	await server.host.root(async (ctx) => {
		const ref = await ctx.get(AgyProvider.contract, params);
		assert.equal(await until(ref.setup, () => true, ctx), null);
		assert.equal(ref.refreshModels, undefined);
		const auth = await ref.authorize!({}, ctx);
		const launch = JSON.parse(auth.env![AGY_LAUNCH_ENV]!);
		assert.equal(checkValue(AgyLaunch, launch), undefined);
		assert.deepEqual(launch, { provider: thing, owner: by.person, session, folder, binary, args, profile });
		assert.deepEqual(auth, { auth: {}, env: { [AGY_LAUNCH_ENV]: JSON.stringify(launch) } });

		const watch = await ref.allowed.watch(ctx);
		assert.equal(watch.value, true);
		try {
			await server.host.root(async (editor) => {
				const place = await editor.get(Workspace, { workspace });
				const global = await editor.get(Workspace, { workspace: place.info.value.parent! });
				async function denied(reason: string) {
					await until(ref.allowed, (ok) => !ok, within(reason, ctx));
					await assert.rejects(ref.authorize!({}, ctx));
					assert.deepEqual((await until(ref.models, () => true, ctx)).rows, []);
				}
				const { invite } = await place.invite!({ role: "viewer" }, editor);
				await denied("outstanding invitation");
				await place.revokeInvite!({ invite, removePeople: false }, editor);
				await until(ref.allowed, Boolean, within("invite revoked", ctx));
				await place.setRole!({ party, role: "viewer", thing: agent }, editor);
				await denied("share of just the agent thing");
				await place.unsetRole!({ party, thing: agent }, editor);
				await until(ref.allowed, Boolean, within("unshare", ctx));
				await place.setPrivate!({ private: false }, editor);
				await denied("session no longer private");
				await place.setPrivate!({ private: true }, editor);
				await until(ref.allowed, Boolean, within("private", ctx));
				await global.setRole!({ party, role: "admin" }, editor);
				await denied("inherited admin");
				await global.unsetRole!({ party }, editor);
				await until(ref.allowed, Boolean, within("admin removed", ctx));
				await global.moveThing!({ thing, from: workspace }, editor);
				await denied("moved to Global, now inherited");
			}, context, { principal: by });
		} finally {
			await watch.stop();
		}
	}, context, { principal: { kind: "worker", session } });
	assert.equal(existsSync(join(server.home, "trace.jsonl")), false);
	assert.deepEqual(server.errors, []);
});

test("manual refresh opens no prompt, replaces the baseline and retains stale models after a failed probe", async (t) => {
	const server = await agyServer(t, context);
	const binary = await installFake(server);
	const { workspace, provider: thing, by } = await privateSession(server, context);
	const trace = join(server.home, "trace.jsonl");
	await server.host.root(async (ctx) => {
		const row = await (await ctx.get(Things, {})).judgedRow({ thing }, ctx);
		assert.ok(row?.runs?.kind === "command" && row.runs.command === binary);
	}, context);
	await server.host.root(async (ctx) => {
		const ref = await ctx.get(AgyProvider.contract, { workspace, thing });
		assert.equal((await until(ref.models, () => true, ctx)).rows.length, BASELINE_MODELS.length);
		assert.equal(existsSync(trace), false);
		await ref.refreshModels!({}, ctx);
		const refreshed = await until(ref.modelsRefreshedAt, (v) => v.kind === "refreshed", within("refreshed models", ctx));
		const { rows } = await until(ref.models, (v) => v.rows.length === 1, within("model rows updated", ctx));
		assert.equal(rows[0]!.model, "gemini-4-neon");
		assert.equal(rows[0]!.reasoning, false);
		const log = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
		assert.deepEqual(log.flatMap(({ method }) => method ?? []), ["initialize", "session/new", "session/close"]);

		await unlink(binary);
		await assert.rejects(ref.refreshModels!({}, ctx), /unable to refresh/);
		const setup = await until(ref.setup, (s) => !!s?.problem, within("missing CLI", ctx));
		assert.equal(setup?.problem?.key, "missingCli");
		assert.deepEqual(ref.modelsRefreshedAt.value, refreshed);
		assert.deepEqual((await until(ref.models, () => true, ctx)).rows, rows);
	}, context, { principal: by });
	await server.host.root(async (ctx) => {
		const list = await ctx.get(SessionModels, { workspace, agents: "own" });
		await until(list.complete, Boolean, within("picker after refresh", ctx));
		const definition = (model: string) => list.definition!({ provider: thing, model: ids.model(model) }, ctx);
		assert.partialDeepStrictEqual(await definition("gemini-4-neon"), { id: "gemini-4-neon", reasoning: false });
		await assert.rejects(definition("gemini-4-carbon"));
	}, context);
	assert.deepEqual(server.errors, []);
});
