import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { loadReleases } from "../scripts/build";
import { readReleases } from "../scripts/releases";
import {
	externalPins,
	isAtLeast,
	linkedGuides,
	managers,
	planInstall,
	type Release,
	type Stack,
	tasks,
} from "../src/packages";

// These tests hold before and after a release. They compare the picker with the inventory and the guide
// as they are, and use made-up versions for each state that a package can be in.
const repository = join(import.meta.dir, "../../..");
const stacks = tasks.flatMap(({ stacks: list }) => list);
const releases = await loadReleases();
const releaseOf = (name: string): Release => {
	const found = releases.releases.find((release) => release.name === name);
	if (!found) throw new Error(`No release data for ${name}`);
	return found;
};

const inventory = (versions: Record<string, string | null>) => ({
	checkedOn: "2026-01-02",
	packages: Object.entries(versions).map(([name, latestPublished]) => ({ name, latestPublished })),
});
const guide = (...rows: string[]) =>
	[
		"# Installation",
		"## Packages and entry points",
		"| Package | Version | Entry points | Peers |",
		"| --- | --- | --- | --- |",
		...rows,
		"## Next",
	].join("\n");
const stackOf = (...entryPoints: string[]): Stack => ({
	id: "test",
	label: "Test",
	entryPoints,
	guide: "",
	code: "",
});

test("reads versions, entry points and peers", () => {
	const data = readReleases(
		inventory({ "@rolebook/core": "1.3.0", "@rolebook/x": "2.0.1", "@rolebook/y": null }),
		guide(
			"| `@rolebook/core` | 1.3.0 | `@rolebook/core` | None |",
			"| `@rolebook/x` | 2.0.1 | `@rolebook/x`, `/new` (from 2.1.0) | `@rolebook/core` `^1.0.0`, `pg` `^8.0.0 \\|\\| ^9.0.0`; `hono` `^5.0.0` is optional |",
			"| `@rolebook/y` | unpublished | `@rolebook/y` | `@rolebook/core` `^2.0.0` |",
		),
	);
	expect(data).toEqual({
		checkedOn: "2026-01-02",
		releases: [
			{
				name: "@rolebook/core",
				published: "1.3.0",
				entryPoints: [{ specifier: "@rolebook/core" }],
				rolebookPeers: [],
				externalPeers: [],
				optionalPeers: [],
			},
			{
				name: "@rolebook/x",
				published: "2.0.1",
				entryPoints: [
					{ specifier: "@rolebook/x" },
					{ specifier: "@rolebook/x/new", since: "2.1.0" },
				],
				rolebookPeers: [{ name: "@rolebook/core", range: "^1.0.0", satisfied: true }],
				externalPeers: [{ name: "pg", range: "^8.0.0 || ^9.0.0" }],
				optionalPeers: [{ name: "hono", range: "^5.0.0" }],
			},
			{
				name: "@rolebook/y",
				published: null,
				entryPoints: [{ specifier: "@rolebook/y" }],
				rolebookPeers: [{ name: "@rolebook/core", range: "^2.0.0", satisfied: false }],
				externalPeers: [],
				optionalPeers: [],
			},
		],
	});
});

test("refuses release data that disagrees or cannot be read", () => {
	const row = "| `@rolebook/core` | 1.3.0 | `@rolebook/core` | None |";
	const core = { "@rolebook/core": "1.3.0" };
	expect(() => readReleases(inventory({ "@rolebook/core": "1.4.0" }), guide(row))).toThrow("1.4.0");
	expect(() => readReleases(inventory({ "@rolebook/core": null }), guide(row))).toThrow("null");
	// Other line endings are read the same way, and a wrong version is still refused.
	const windows = guide(row).replaceAll("\n", "\r\n");
	expect(readReleases(inventory(core), windows)).toEqual(readReleases(inventory(core), guide(row)));
	expect(() => readReleases(inventory({ "@rolebook/core": "1.4.0" }), windows)).toThrow("1.4.0");
	expect(() => readReleases(inventory({}), guide(row))).toThrow("not in the release inventory");
	expect(() => readReleases(inventory({ ...core, "@rolebook/x": null }), guide(row))).toThrow(
		"no row for @rolebook/x",
	);
	expect(() => readReleases(inventory(core), guide(row, row))).toThrow("twice");
	expect(() =>
		readReleases(inventory(core), guide(row.replace("None", "`pg` `^8.0.0` is optional"))),
	).toThrow("required peers");
});

test("needs a source build until every import is on npm", () => {
	const plan = (published: string | null, core = "1.3.0") =>
		planInstall(
			readReleases(
				inventory({ "@rolebook/core": core, "@rolebook/x": published }),
				guide(
					`| \`@rolebook/core\` | ${core} | \`@rolebook/core\` | None |`,
					`| \`@rolebook/x\` | ${published ?? "unpublished"} | \`@rolebook/x\`, \`/new\` (from 2.1.0) | \`@rolebook/core\` \`^1.0.0\` |`,
				),
			),
			stackOf("@rolebook/x", "@rolebook/x/new"),
			"npm",
		);
	expect(plan(null)).toMatchObject({
		from: "source",
		blockers: [{ specifier: "@rolebook/x", reason: "Not on npm yet" }],
	});
	expect(plan("2.0.9")).toMatchObject({
		from: "source",
		blockers: [{ specifier: "@rolebook/x/new", reason: "Starts in 2.1.0. npm has 2.0.9" }],
	});
	expect(plan("2.1.0", "2.0.0")).toMatchObject({
		from: "source",
		blockers: [{ specifier: "@rolebook/x" }],
	});
	expect(plan("2.1.0")).toMatchObject({
		from: "npm",
		blockers: [],
		command: "npm install @rolebook/x@2 @rolebook/core@1",
	});
});

test("compares version numbers, not text", () => {
	expect(isAtLeast("1.10.0", "1.9.0")).toBe(true);
	expect(isAtLeast("1.4.0", "1.4.0")).toBe(true);
	expect(isAtLeast("1.3.9", "1.4.0")).toBe(false);
	expect(() => isAtLeast("1.4.0-beta.1", "1.4.0")).toThrow("not a released version");
});

test("every choice names packages, peers and commands that match the release data", () => {
	for (const stack of stacks) {
		for (const { id, command } of managers) {
			const plan = planInstall(releases, stack, id);
			const names = plan.packages.map(({ name }) => name);
			// Every required peer is part of the plan, however deep.
			for (const { rolebookPeers, externalPeers } of plan.packages) {
				expect(names).toEqual(expect.arrayContaining(rolebookPeers.map(({ name }) => name)));
				expect(plan.externals.map(({ name }) => name)).toEqual(
					expect.arrayContaining(externalPeers.map(({ name }) => name)),
				);
			}
			if (plan.packages.some(({ published }) => published === null))
				expect(plan.from).toBe("source");
			if (plan.from === "source") continue;
			expect(plan.command.startsWith(`${command} @rolebook/`)).toBe(true);
			for (const { name, published } of plan.packages)
				expect(plan.command.split(" ")).toContain(`${name}@${published?.split(".")[0]}`);
		}
	}
});

test("the four AI packages are used through their own imports", () => {
	const imports = (tasks.find(({ id }) => id === "ai")?.stacks ?? []).flatMap(
		({ entryPoints }) => entryPoints,
	);
	expect([...new Set(imports)].sort()).toEqual([
		"@rolebook/ai",
		"@rolebook/ai/adapter",
		"@rolebook/core",
		"@rolebook/mcp",
		"@rolebook/tanstack-ai",
		"@rolebook/vercel-ai-sdk",
	]);
});

// A line such as "8" installs its newest release, so a very high version stands in for that one.
test("each third-party version line stays inside every documented peer range", () => {
	for (const [name, pin] of Object.entries(externalPins)) {
		const newest = [...pin.split("."), "999", "999"].slice(0, 3).join(".");
		const ranges = releases.releases
			.flatMap(({ externalPeers, optionalPeers }) => [...externalPeers, ...optionalPeers])
			.filter((peer) => peer.name === name);
		for (const { range } of ranges)
			expect(`${name} ${range} ${Bun.semver.satisfies(newest, range)}`).toBe(
				`${name} ${range} true`,
			);
	}
});

test("a peer that an imported entry point needs is in the install command", () => {
	for (const stack of stacks) {
		const optional = stack.entryPoints.flatMap((specifier) => {
			const name = specifier.split("/").slice(0, 2).join("/");
			const framework = specifier.split("/").at(-1);
			return releaseOf(name).optionalPeers.filter((peer) => peer.name === framework);
		});
		const planned = planInstall(releases, stack, "npm").externals.map(({ name }) => name);
		expect(planned).toEqual(expect.arrayContaining(optional.map(({ name }) => name)));
	}
});

const transpiler = new Bun.Transpiler({ loader: "ts" });
/** The import statements of the code, as pairs of a module and one imported name. */
const importsOf = (code: string) =>
	[...code.matchAll(/import \{([^}]+)\} from "([^"]+)"/g)].flatMap(([, names = "", from = ""]) =>
		names
			.split(",")
			.map((name) => name.trim())
			.filter((name) => name !== "")
			.map((name) => ({ from, name })),
	);

/** The names that the source of an entry point exports, following `export * from`. */
async function exportsOf(file: string): Promise<Set<string>> {
	const text = await readFile(file, "utf8");
	const names = new Set(transpiler.scan(text).exports);
	for (const [, path = ""] of text.matchAll(/export \* from "(\.[^"]+)"/g)) {
		const base = join(file, "..", path.replace(/\.js$/, ""));
		const next = [`${base}.ts`, `${base}.tsx`].find((candidate) => existsSync(candidate));
		if (next) for (const name of await exportsOf(next)) names.add(name);
	}
	return names;
}

test("every import in the starting code exists and is accounted for", async () => {
	const directories = new Map<string, string>();
	const { packages } = JSON.parse(
		await readFile(join(repository, ".github/ci/release-inventory.json"), "utf8"),
	) as { packages: { name: string; directory: string }[] };
	for (const { name, directory } of packages) directories.set(name, directory);

	for (const stack of stacks) {
		const imports = importsOf(stack.code);
		const modules = [...new Set(imports.map(({ from }) => from))];
		expect(modules.length).toBeGreaterThan(0);
		const { externals } = planInstall(releases, stack, "npm");
		for (const { from, name } of imports) {
			if (!from.startsWith("@rolebook/")) {
				expect(externals.map((external) => external.name)).toContain(from);
				continue;
			}
			expect(stack.entryPoints).toContain(from);
			const packageName = from.split("/").slice(0, 2).join("/");
			const directory = join(repository, directories.get(packageName) ?? "missing");
			const { exports } = JSON.parse(await readFile(join(directory, "package.json"), "utf8")) as {
				exports: Record<string, { import: string | { default: string } }>;
			};
			const entry = exports[from.replace(packageName, ".")]?.import;
			const built = typeof entry === "object" ? entry.default : entry;
			if (built === undefined) throw new Error(`${from} is not exported`);
			const source = join(directory, built.replace("/dist/", "/src/").replace(/\.js$/, ""));
			const file = [`${source}.ts`, `${source}.tsx`].find((candidate) => existsSync(candidate));
			if (file === undefined) throw new Error(`No source for ${from}`);
			expect([from, name, (await exportsOf(file)).has(name)]).toEqual([from, name, true]);
		}
	}
});

test("every guide exists", () => {
	expect(linkedGuides).toEqual(expect.arrayContaining(stacks.map(({ guide: page }) => page)));
	for (const page of linkedGuides) {
		const file = join(repository, "docs/site", page);
		expect([page, existsSync(`${file}.mdx`) || existsSync(join(file, "index.mdx"))]).toEqual([
			page,
			true,
		]);
	}
});

test("the first example runs", async () => {
	const example = tasks[0]?.stacks[0]?.code ?? "";
	const child = Bun.spawn([process.execPath, "run", "-"], {
		cwd: import.meta.dir,
		stdin: new Blob([example]),
		stdout: "pipe",
	});
	expect(await new Response(child.stdout).text()).toBe("ALLOWED\n");
	expect(await child.exited).toBe(0);
});
