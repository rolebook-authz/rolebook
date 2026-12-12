import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { satisfies } from "semver";
import { loadReleasePlan } from "./release-plan";

// The query workspace adopts a Core subpath before the release record updates the
// root version. Only an explicit Core bump can supply that missing peer.
export async function queryCoreVersion(root: string, selected: ReadonlySet<string>) {
	if (!selected.has("@rolebook/query-postgres")) return;
	const core = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
	const query = JSON.parse(
		readFileSync(join(root, "packages/query-postgres/package.json"), "utf8"),
	);
	const range = query.peerDependencies["@rolebook/core"];
	if (satisfies(core.version, range)) return;
	const { staging, document } = await loadReleasePlan(root);
	rmSync(staging, { recursive: true, force: true });
	const bump = document.releases.find((r) => r.name === "@rolebook/core");
	if (!bump?.explicit || bump.oldVersion !== core.version || !satisfies(bump.newVersion, range))
		throw new Error("Missing planned Core peer for query-postgres");
	return bump.newVersion;
}

// Use the files Bun actually packed. Only the version in the disposable consumer
// archive changes. The checkout and release preparation never read this archive.
export function stageCorePeer(archive: string, version: string) {
	const dir = mkdtempSync(join(dirname(archive), "core-candidate-"));
	execFileSync("tar", ["-xzf", archive, "-C", dir]);
	const path = join(dir, "package/package.json");
	const manifest = JSON.parse(readFileSync(path, "utf8"));
	if (manifest.name !== "@rolebook/core") throw new Error("Expected a Core archive");
	writeFileSync(path, JSON.stringify({ ...manifest, version }));
	const candidate = join(dir, "candidate.tgz");
	execFileSync("tar", ["-czf", candidate, "-C", dir, "package"], {
		env: { ...process.env, COPYFILE_DISABLE: "1" },
	});
	return candidate;
}
