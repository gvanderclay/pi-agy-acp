import {
	admin, arr, bool, MessageSchema, nul, obj, PersonId, SessionId, type Static, str, union, whileFollowed,
} from "@earendil-works/pi-roam/v1";
import { ModelProvider, ProviderId, type ProviderTypeId } from "@earendil-works/pi-roam/v1/providers";
import { agyPlugin } from "./plugin.ts";

export const AGY_PROVIDER = "agy-native" as ProviderTypeId;

// Request-local routing data for the worker. Neither an API key nor a child process environment.
export const AGY_LAUNCH_ENV = "AGY_ROAM_LAUNCH";
export const AgyLaunch = obj({
	session: SessionId,
	provider: ProviderId,
	owner: PersonId,
	folder: str(),
	binary: str(),
	profile: str(),
	args: arr(str()),
});
export type AgyLaunch = Static<typeof AgyLaunch>;

export const AgyProvider = agyPlugin.thing("provider", {
	implements: ModelProvider,
	version: 1,
	make: { atLeast: admin, for: "people" },
	input: obj({ folder: str({ min: 1, max: 4096 }) }),
	state: {
		// Watch while a process is held: sharing can change without losing the provider's Use tick.
		allowed: whileFollowed(bool()),
		// Only the machine owner in the approved session receives local paths.
		setup: whileFollowed(union([nul(), obj({ folder: str(), login: str(), problem: union([nul(), MessageSchema]) })])),
	},
	ticks: {},
});
