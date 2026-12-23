import { isAbsolute, join } from "node:path";

/** This device only. Never take executable names from the workspace, PATH, or the request. */
export function agyBinaries(home: string): string[] {
	if (!isAbsolute(home)) throw new Error("Expected an absolute home folder");
	return [join(home, ".local", "bin", "agy"), "/opt/homebrew/bin/agy", "/usr/local/bin/agy"];
}

export function agyProfile(home: string, session: string): string {
	if (!isAbsolute(home) || !/^[a-zA-Z0-9_-]+$/.test(session)) throw new Error("Invalid Antigravity profile");
	return join(home, ".config", "pi", "agy-roam", session);
}

export function agyArgs(profile: string): string[] {
	return ["acp", "--process-per-session", "--gemini-dir", profile, "--sandbox"];
}
