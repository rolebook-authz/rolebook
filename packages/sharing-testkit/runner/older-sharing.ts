/**
 * Runs a script against an `@rolebook/sharing` that has the audit-reader port but not yet the mark of
 * an unsupported store, as a peer range allows. Internal, like the contract in `audit-reader.ts`.
 *
 * The script runs in a process of its own, because a replaced module stays replaced for every other
 * test file in the process. It is given the built Sharing without the export, so an adapter that
 * imported it by name would not link.
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/** What a script prints, as one line of JSON. */
export interface OlderSharingRefusal {
	/** `typeof` the missing export, as the script sees it. */
	readonly mark: string;
	readonly name: string;
	readonly message: string;
	readonly marked: boolean;
}

export function refusalWithOlderSharing(script: URL): OlderSharingRefusal {
	const preload = fileURLToPath(new URL("./older-sharing-preload.ts", import.meta.url));
	const ran = spawnSync(process.execPath, ["--preload", preload, fileURLToPath(script)], {
		encoding: "utf8",
		timeout: 30_000,
	});
	if (ran.status !== 0) throw new Error(`The script failed:\n${ran.stdout}\n${ran.stderr}`);
	return JSON.parse(ran.stdout) as OlderSharingRefusal;
}
