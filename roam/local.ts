import { accessSync, constants, existsSync, lstatSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { checkValue, PluginError } from "@earendil-works/pi-roam/v1";
import { GATE_URL_ENV, installHook, type HookToolCall } from "../src/hook-gate.ts";
import { detectWorkspaceAgyConfig } from "../src/log-monitor.ts";
import { agyPlugin } from "./plugin.ts";
import { ReadParameters } from "./approval-contract.ts";
import type { ReadArgs } from "./approval.ts";
import type { AgyLaunch } from "./contract.ts";
import { agyArgs, agyBinaries, agyProfile } from "./launch.ts";

/** Called only on a launch returned by the live provider reference, never on caller-supplied options. */
export function profileHome(launch: AgyLaunch): string {
	const { profile, session, binary, args } = launch;
	const home = dirname(dirname(dirname(dirname(profile))));
	if (profile !== agyProfile(home, session) || !agyBinaries(home).includes(binary) ||
		JSON.stringify(args) !== JSON.stringify(agyArgs(profile))) throw new Error("Invalid Antigravity setup.");
	return home;
}

export function gatePaths(profile: string) {
	return { hooksPath: join(profile, "config", "hooks.json"), scriptPath: join(profile, "pi-gate-hook.mjs") };
}

/** The owner trusts the project, not an arbitrary project's hook, MCP config or executable. */
export function prepareLocal(launch: AgyLaunch) {
	const home = profileHome(launch);
	const { binary, folder, profile } = launch;
	const sensitive = [".config", ".gemini", ".pi"].map((dir) => join(home, dir));
	if (process.platform === "win32" || !existsSync(folder) || realpathSync(folder) !== folder || !statSync(folder).isDirectory() ||
		folder === home || home.startsWith(folder + sep) || folder === sep ||
		sensitive.some((dir) => folder === dir || folder.startsWith(dir + sep)) ||
		binary.startsWith(folder + sep) || detectWorkspaceAgyConfig(folder).length) {
		throw new PluginError(agyPlugin.id("invalid-location"), "Antigravity requires a trusted local project without workspace hooks or MCP servers.");
	}
	try {
		accessSync(binary, constants.X_OK);
		if (!statSync(binary).isFile() || realpathSync(binary).startsWith(folder + sep)) throw new Error();
	} catch {
		throw new PluginError(agyPlugin.id("missing-cli"), "Missing or unsafe agy executable. Install the stock Antigravity CLI outside the project.");
	}
	const paths = gatePaths(profile);
	for (const dir of [join(home, ".config"), join(home, ".config", "pi"), dirname(profile), profile, dirname(paths.hooksPath)]) {
		if (!existsSync(dir)) mkdirSync(dir, { mode: 0o700 });
		const info = lstatSync(dir);
		const insecure = dir === profile ? 0o077 : 0o022;
		if (!info.isDirectory() || (info.mode & insecure) || info.uid !== process.getuid?.()) {
			throw new Error("Antigravity needs private, owner-controlled profile directories.");
		}
	}
	for (const path of Object.values(paths)) {
		const info = lstatSync(path, { throwIfNoEntry: false });
		if (info && (!info.isFile() || info.nlink !== 1 || (info.mode & 0o022) || info.uid !== process.getuid?.())) {
			throw new Error("Unsafe Antigravity hook file.");
		}
	}
	if (existsSync(join(profile, "config", "mcp_config.json"))) throw new Error("Profile MCP servers are not supported.");
	accessSync(process.execPath, constants.X_OK);
	installHook({ ...paths, managed: true, nodePath: process.execPath });
}

/** MachineProcesses overlays its environment on the parent's, rather than replacing it. */
export function childEnv(launch: AgyLaunch, url: string): Record<string, string> {
	if (!/^http:\/\/127\.0\.0\.1:\d+\/[\w-]+$/.test(url)) throw new Error("No local Antigravity gate.");
	const env = Object.fromEntries(Object.keys(process.env).map((key) => [key, ""]));
	return {
		...env, HOME: profileHome(launch), PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LANG: "en_US.UTF-8",
		NO_PROXY: "127.0.0.1,localhost,::1", no_proxy: "127.0.0.1,localhost,::1", [GATE_URL_ENV]: url,
	};
}

/** Do not approve a projection which loses a path, command, flag or other material argument. */
export function localRead(folder: string, { toolName, args }: HookToolCall): ReadArgs | undefined {
	if (toolName !== "read_file" && toolName !== "view_file") return;
	const { Path, AbsolutePath, StartLine, EndLine, ...rest } = args;
	if (Object.keys(rest).length || (Path !== undefined && AbsolutePath !== undefined)) return;
	const path = Path ?? AbsolutePath;
	if (typeof path !== "string" || !path.startsWith(folder + sep)) return;
	if (StartLine !== undefined && typeof StartLine !== "number") return;
	if (EndLine !== undefined && typeof EndLine !== "number") return;
	const read = {
		path,
		...(StartLine !== undefined ? { offset: StartLine } : {}),
		...(EndLine !== undefined ? { limit: EndLine - (StartLine ?? 1) + 1 } : {}),
	};
	if (checkValue(ReadParameters, read) !== undefined || !safeFile(folder, path)) return;
	return read;
}

export function safeFile(folder: string, path: string): boolean {
	try {
		if (!path.startsWith(folder + sep) || realpathSync(path) !== path) return false;
		const info = statSync(path);
		return info.isFile() && info.nlink === 1;
	} catch {
		return false;
	}
}
