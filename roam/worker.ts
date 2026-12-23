import { isDeepStrictEqual } from "node:util";
import {
	allow, BACKGROUND_CONTEXT, constant, contribute, defineFacet, deny, PluginError, until, untilAborted, withAbortSignal, withCancel, withTicks,
} from "@earendil-works/pi-roam/v1";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { conversationId, conversationKey } from "@earendil-works/pi-roam/v1/harness";
import { WorkerRuntime } from "@earendil-works/pi-roam/v1/worker";
import { MachineProcesses } from "@earendil-works/pi-roam/v1/worker/environments";
import {
	type HeldThing, HeldThings, type OpenHarness, SessionHarness, SessionSettings, thingHarness,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { ModelProviderCode } from "@earendil-works/pi-roam/v1/worker/providers";
import { AGY_READ } from "./approval.ts";
import { AgyRefresh } from "./catalog.ts";
import { AGY_LAUNCH_ENV, AgyProvider, type AgyLaunch } from "./contract.ts";
import { Dispatcher } from "./dispatcher.ts";
import { type Access, probeCatalog } from "./engine.ts";
import { agyPlugin } from "./plugin.ts";

const denied = () => new PluginError(agyPlugin.id("invalid-location"),
	"Antigravity requires the owner's private session, provider Use and Work in the trusted folder on This device.");

export default defineFacet((host) => {
	let discovery: Access | undefined;
	let pending: { controller: AbortController; launch: AgyLaunch } | undefined;
	host.serve(AgyRefresh, ({ session }, _principal, _admission, self) => {
		const harnesses = self.registry(SessionHarness);
		const settings = self.registry(SessionSettings);
		return {
			probe: async (launch, context) => {
				if (launch.session !== session || pending) throw denied();
				const harness = await until(harnesses, Boolean, context);
				await harness?.ready(context);
				const current = settings.value;
				const access = discovery;
				if (!current?.known || current.ended || !access || pending) throw denied();
				const controller = new AbortController();
				pending = { controller, launch };
				const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(45_000), ...(context.abortSignal ? [context.abortSignal] : [])]);
				const check = () => access(launch, conversationId(current.main), withAbortSignal(signal, context));
				try {
					await check();
					const rows = await probeCatalog(launch, check, signal);
					await check();
					return rows;
				} finally {
					pending = undefined;
				}
			},
		};
	}, { admit: (_, principal) => constant(principal.kind === "server" ? allow({}) : deny("Only the server requests discovery.")) });

	contribute(host, agyPlugin.id("worker"), (self) => {
		const runtime = self.registry(WorkerRuntime);
		const harnesses = self.registry(SessionHarness);
		const holding = self.registry(HeldThings);
		const processes = self.registry(MachineProcesses);
		let providers: readonly HeldThing<typeof AgyProvider>[] = [];
		let open: OpenHarness | undefined;
		const local = (id: string) => {
			for (const things of holding.value?.things.values() ?? []) {
				for (const machine of things) {
					if (machine.thing === id && machine.kind === ThisDevice.name && machine.granted.has("work") &&
						machine.ref.state.value.kind === "live" && machine.ref.granted.has("work")) return true;
				}
			}
			return false;
		};
		const held = (id: string) => providers.find((item) => item.thing === id && item.depth === 0 && item.granted.has("use"));
		const access: Access = async (launch, conversation, context, modelId) => {
			const harness = open;
			const provider = held(launch.provider);
			const use = provider && withTicks(provider.ref, "use");
			if (!harness || harness.closing || !use || runtime.value.ending) throw denied();
			const location = await harness.location(conversationKey(conversation), context);
			if (!location || location.folder !== launch.folder || !local(location.machine)) throw denied();
			const env = await harness.env(location, context);
			const current = await harness.durable.conversation(conversation, context);
			const agent = await current?.agent(context);
			if (!env || !agent || (modelId !== undefined && (agent.model?.provider !== launch.provider || agent.model.modelId !== modelId))) throw denied();
			// Request options are not authority. Require the live reference to confirm the entire launch.
			const binding = (await use.authorize({}, context)).env?.[AGY_LAUNCH_ENV];
			if (!binding || !isDeepStrictEqual(JSON.parse(binding), launch) || open !== harness || harness.closing ||
				!local(location.machine) || held(launch.provider)?.ref !== provider.ref) throw denied();
			context.abortSignal?.throwIfAborted();
			return {
				read: ["read", AGY_READ].every((name) => agent.tools.some((tool) => tool.name === name)),
				start: (options) => processes.value.start(env, options, context),
			};
		};
		const dispatcher = new Dispatcher(runtime.value.session, access);
		const prune = (keep: (launch: AgyLaunch) => boolean = () => false) => {
			if (pending && !keep(pending.launch)) pending.controller.abort();
			dispatcher.prune(({ launch }) => keep(launch));
		};
		self.contribute(ModelProviderCode, [{ kind: AgyProvider.name, load: async () => dispatcher.provider() }]);
		thingHarness(self, AgyProvider, (things) => {
			providers = things;
			prune((launch) => !!held(launch.provider));
			return {
				...dispatcher.part((id) => !!held(id)),
				again: () => {
					const { context, cancel } = withCancel(BACKGROUND_CONTEXT);
					for (const { thing, ref } of things) {
						const revoke = () => prune((launch) => launch.provider !== thing);
						void ref.allowed.watch(context).then((watch) => {
							if (!watch.value) revoke();
							watch.start(async (call) => {
								if (!context.abortSignal?.aborted && (call.kind !== "value" || !call.value)) revoke();
							});
						}).catch(() => { if (!context.abortSignal?.aborted) revoke(); });
					}
					return () => cancel("Antigravity providers changed");
				},
			};
		});
		self.onLive(async (context) => {
			const opened = await harnesses.watch(context);
			const heldNow = await holding.watch(context);
			let stop: (() => Promise<unknown>) | undefined;
			const follow = async () => {
				open = undefined;
				prune();
				await stop?.();
				open = harnesses.value;
				if (!open) return;
				const locations = await open.locations.watch(context);
				stop = () => locations.stop();
				locations.start(async (call) => {
					pending?.controller.abort();
					dispatcher.prune(({ conversation, launch }) => {
						const at = call.kind === "value" && call.value[conversationKey(conversation)];
						return !!at && at.folder === launch.folder && local(at.machine);
					});
				});
			};
			try {
				opened.start(follow);
				heldNow.start(async () => {
					if (!holding.value || !Array.from(holding.value.things.values()).some((list) =>
						list.some((item) => item.kind === ThisDevice.name && local(item.thing)))) prune();
				});
				await follow();
				discovery = access;
				await untilAborted(context);
			} finally {
				discovery = undefined;
				open = undefined;
				prune();
				await opened.stop();
				await heldNow.stop();
				await stop?.();
			}
		});
	});
});
