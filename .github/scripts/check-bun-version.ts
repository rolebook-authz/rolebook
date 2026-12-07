// Bun's line attribution changes between releases, so the same tests can pass on one Bun and miss
// a per-file coverage threshold on the next. The gates are calibrated to the Bun that CI and
// `packageManager` pin; fail early and say so instead of reporting a coverage drop on a clean tree.
const manifest = (await Bun.file(new URL("../../package.json", import.meta.url)).json()) as {
	packageManager?: string;
};
const pinned = /^bun@(\d+\.\d+\.\d+)$/.exec(manifest.packageManager ?? "")?.[1];
if (!pinned) throw new Error("package.json packageManager must pin an exact bun@x.y.z version");
if (Bun.version !== pinned) {
	console.error(
		`Bun ${Bun.version} is running, but this repository's coverage gates are calibrated to Bun ` +
			`${pinned} (packageManager in package.json, and CI). Install Bun ${pinned} to run them; ` +
			"other versions count covered lines differently.",
	);
	process.exit(1);
}
