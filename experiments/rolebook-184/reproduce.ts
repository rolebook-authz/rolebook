/**
 * ROLEBOOK-184 reproducer. Run from anywhere in the repository, after `bun ci`:
 *
 *   bun experiments/rolebook-184/reproduce.ts
 *
 * It first packs every published package from an unpatched copy of the committed tree and checks
 * that no trace of the experiments ships. Then it applies ROLEBOOK-175's patch and, on top of it,
 * derived-point.patch to a second copy, and runs both experiments' checks there. The checkout itself
 * is never changed. README.md beside this file explains the experiment and the patch.
 */
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { checkPatchedCopy, type Experiment, extractHead, reproduce, run } from "../reproducer";
import { STRICT_POINT } from "../rolebook-175/experiment";

const DERIVED_POINT: Experiment = {
	ticket: "ROLEBOOK-184",
	patch: join(import.meta.dir, "derived-point.patch"),
	adds: "src/internal/derived-point.ts",
	names:
		/compileDerivedPoint|createDerivedPointAuthorizer|prepareDerived|prepareResource|preparedResource|derived-point|derived-values|rolebook-derived|PointPreparation|PointFactPreparation|PointCandidate|capturedRoots|analyzeStrict/,
	suite: "tests/v4-derived-point.test.ts",
	tests: join(import.meta.dir, "derived-point.tests.txt"),
};
const EXPERIMENTS = [STRICT_POINT, DERIVED_POINT];

interface Manifest {
	readonly name: string;
	readonly private?: boolean;
	readonly workspaces?: readonly string[];
}

const readManifest = (directory: string) =>
	JSON.parse(readFileSync(join(directory, "package.json"), "utf8")) as Manifest;

/** Builds and packs what would be published today, and looks for the experiments in it. */
async function checkPublishedPacks(): Promise<void> {
	const production = await extractHead("production");
	await run(["bun", "ci", "--offline"], production);
	await run(["bun", "run", "build"], production);
	await run(["bun", "run", "build:packages"], production);
	await run(["bun", "run", "pack:check"], production);

	const dist = readdirSync(join(production, "dist"), { recursive: true, withFileTypes: true });
	for (const entry of dist.filter((file) => file.isFile())) {
		const file = join(entry.parentPath, entry.name);
		for (const { names } of EXPERIMENTS) {
			const name = names.exec(`${entry.name}\n${readFileSync(file, "utf8")}`)?.[0];
			if (name !== undefined) throw new Error(`${file} mentions ${name}`);
		}
	}

	const directories = [production];
	for (const pattern of readManifest(production).workspaces ?? [])
		for (const file of new Bun.Glob(`${pattern}/package.json`).scanSync(production))
			directories.push(join(production, file, ".."));
	let packs = 0;
	for (const directory of directories) {
		const { name, private: unpublished } = readManifest(directory);
		if (unpublished) continue;
		const listing = await run(["bun", "pm", "pack", "--dry-run", "--ignore-scripts"], directory);
		const files = [...listing.matchAll(/^packed \S+ (.+)$/gm)].map((line) => line[1] as string);
		if (!files.some((file) => file.startsWith("dist/"))) throw new Error(`${name} packs no dist/`);
		const leaked = files.find((file) =>
			/strict-policy|derived-(point|values)|experiments\//.test(file),
		);
		if (leaked !== undefined) throw new Error(`${name} would publish ${leaked}`);
		packs++;
	}
	rmSync(production, { recursive: true, force: true, maxRetries: 3 });
	console.log(`\n${packs} published packs and Core's dist/ hold nothing of the experiments`);
}

await reproduce(DERIVED_POINT.ticket, async () => {
	await checkPublishedPacks();
	await checkPatchedCopy(EXPERIMENTS);
});
