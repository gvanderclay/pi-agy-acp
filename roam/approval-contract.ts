import { admin, bool, int, obj, opt, str } from "@earendil-works/pi-roam/v1";
import { agyPlugin } from "./plugin.ts";

// No truncation or hidden control characters in the question the owner answers.
const path = str({ min: 1, max: 4096, pattern: "^[^\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}]+$" });
const line = int({ min: 1, max: Number.MAX_SAFE_INTEGER });
export const ReadParameters = obj({ path, offset: opt(line), limit: opt(line) });

export const ReadApproval = agyPlugin.request("approve-read", {
	version: 1,
	input: obj({ folder: path, read: ReadParameters }),
	answer: obj({ allow: bool() }),
	answeredBy: { atLeast: admin }, // The worker additionally addresses only the provider owner.
	raisedBy: "agents",
	workerRaise: true,
	notice: false, // Wake the parked tool, never start another turn.
	lasts: 5 * 60_000,
	title: "Antigravity file read",
	describe: ({ folder, read }) => {
		const start = read.offset === undefined ? "" : `, starting at line ${read.offset}`;
		const limit = read.limit === undefined ? "" : `, up to ${read.limit} lines`;
		return `Allow Antigravity to read ${JSON.stringify(read.path)} once${start}${limit}?\nWorking folder: ${JSON.stringify(folder)}`;
	},
	waiting: "Waiting for the owner to approve the read",
});
