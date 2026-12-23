import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { TestContext } from "node:test";
import type { Context } from "@earendil-works/pi-roam/v1";
import { type TestServer, testServer } from "@earendil-works/pi-roam/v1/testing";

/** Chord rejects overlapping plugins: the built-ins in roam/node_modules must be outside the plugin under test. */
export async function agyServer(t: TestContext, context: Context): Promise<TestServer> {
	const repo = resolve(import.meta.dirname, "../..");
	const copy = await mkdtemp(join(tmpdir(), "agy-plugin-"));
	const original = process.env;
	let server: TestServer | undefined;
	t.after(async () => {
		try {
			await server?.close(context);
		} finally {
			process.env = original;
			await rm(copy, { recursive: true, force: true });
		}
	});
	for (const name of ["package.json", "src", "roam"]) {
		await cp(join(repo, name), join(copy, name), {
			recursive: true, filter: (path) => !["node_modules", "test"].includes(basename(path)),
		});
	}
	// The runner forks the worker with the test's environment. Never forward credentials or the user's PATH.
	process.env = { HOME: copy, PATH: "/usr/bin:/bin", PI_OFFLINE: "1" };
	server = await testServer({ plugins: [copy] }, context);
	process.env.HOME = server.home;
	return server;
}

/** Install before privateSession: discovery must pick this executable, never a system installation. */
export async function installFake(server: TestServer): Promise<string> {
	const binary = join(server.home, ".local/bin/agy");
	await mkdir(dirname(binary), { recursive: true });
	// The current Node binary may have spaces in its path and the child's PATH deliberately has no Node.
	const quote = (word: string) => `'${word.replaceAll("'", "'\\''")}'`;
	const fake = join(import.meta.dirname, "fake-agy.ts");
	await writeFile(binary, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fake)} "$0" "$@"\n`, { mode: 0o700, flag: "wx" });
	return binary;
}
