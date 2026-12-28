import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
	acquireMarker,
	annotationText,
	betterAuthRoot,
	bunInstaller,
	type CompatError,
	type CompatResult,
	declaredPeerRange,
	display,
	expandScript,
	failureSummary,
	fetchPackument,
	type Installer,
	isListFiles,
	type Lane,
	linkMismatches,
	linkProblem,
	linkSharedPeers,
	lockedIntegrity,
	lockedVersion,
	loadMismatches,
	MARKER_NAME,
	markerPath,
	markdownText,
	matrixEntry,
	type Packument,
	parseLanes,
	parseProbeReport,
	parseRunArgs,
	parseTestCounts,
	peerFloor,
	pidAlive,
	readProbeReports,
	recoverWorkspace,
	reportFileName,
	resolveForWorkspace,
	resolveLanes,
	resolveSpec,
	restoreLinks,
	restoreWorkspace,
	rootsFromListFiles,
	type Runner,
	runCompat,
	sharedPeerProblems,
	safeWorkBase,
	sha512Integrity,
	streamingRunner,
	summaryMarkdown,
	unresolvedEntry,
	verifyInstalledTarball,
	versionAt,
	workspaceContext,
	workspaceLinks,
	workspacePeer,
} from "../.github/scripts/better-auth-compat";

const PINNED = "1.0.0";

/** Every fixture directory lives under one temporary directory, removed after the file's tests. */
const FIXTURES = mkdtempSync(join(tmpdir(), "rolebook-ba-fixtures-"));
afterAll(() => rmSync(FIXTURES, { recursive: true, force: true }));
function tempDir(prefix: string): string {
	return mkdtempSync(join(FIXTURES, prefix));
}
const BUN = process.execPath;

function write(path: string, content: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
}

/** The files of the fake better-auth release `version`: what its tarball and an install hold. */
function fakeBetterAuth(directory: string, version: string): string {
	// 1.5.0 maps its package.json export elsewhere, so resolution from a workspace misses the root.
	const exports =
		version === "1.5.0"
			? { exports: { "./package.json": "./nested/package.json", ".": "./index.js" } }
			: {};
	write(
		join(directory, "package.json"),
		JSON.stringify({ name: "better-auth", version, type: "module", main: "index.js", ...exports }),
	);
	if (version === "1.5.0") write(join(directory, "nested", "package.json"), '{"version":"1.5.0"}');
	write(join(directory, "index.js"), `export const version = ${JSON.stringify(version)};\n`);
	// Like Better Auth's Drizzle adapter: imports its optional peer drizzle-orm when it loads.
	write(join(directory, "adapter.js"), 'export { is } from "drizzle-orm";\n');
	return directory;
}

/** A fake drizzle-orm: an optional peer of Better Auth, installed in the workspace only. */
function fakeDrizzle(directory: string, version = "0.45.4"): string {
	write(
		join(directory, "package.json"),
		JSON.stringify({ name: "drizzle-orm", version, type: "module", main: "index.js" }),
	);
	write(join(directory, "index.js"), "export function is() { return true; }\n");
	return directory;
}

/** A fake registry: one real gzipped tarball per version, with its real SHA-512 integrity. */
const REGISTRY = tempDir("rolebook-ba-registry-");
const VERSIONS = ["0.9.0-canary.1", "1.0.0", "1.1.0-rc.1", "1.2.0", "1.5.0", "2.0.0-beta.1"];
const TARBALLS: Record<string, Uint8Array<ArrayBuffer>> = {};
for (const version of VERSIONS) {
	const source = join(REGISTRY, `src-${version}`);
	fakeBetterAuth(join(source, "package"), version);
	const archive = join(REGISTRY, `${version}.tgz`);
	spawnSync("tar", ["-czf", archive, "-C", source, "package"], {
		env: { ...process.env, COPYFILE_DISABLE: "1" },
	});
	TARBALLS[version] = new Uint8Array(readFileSync(archive));
}
const tarballUrl = (version: string) =>
	`https://registry.example/better-auth/-/better-auth-${version}.tgz`;
const integrityOf = (version: string) => sha512Integrity(TARBALLS[version] ?? new Uint8Array());
const PACKUMENT: Packument = {
	"dist-tags": {
		latest: "1.2.0",
		beta: "2.0.0-beta.1",
		stale: "1.1.0-rc.1",
		canary: "0.9.0-canary.1",
		odd: "1.3.0",
		untarred: "1.4.0",
		weird: "latest-ish",
	},
	versions: {
		...Object.fromEntries(
			VERSIONS.map((version) => [
				version,
				{ dist: { integrity: integrityOf(version), tarball: tarballUrl(version) } },
			]),
		),
		"1.3.0": { dist: {} },
		"1.4.0": { dist: { integrity: "sha512-x" } },
	},
};
const CONTEXT = { peerRange: ">=1.0.0 <2", pinned: PINNED };

const fetchOk = (async (url: string) => {
	if (url.endsWith("/better-auth")) return Response.json(PACKUMENT);
	const version = /better-auth-(.+)\.tgz$/.exec(url)?.[1];
	const bytes = version === undefined ? undefined : TARBALLS[version];
	return bytes === undefined ? new Response("no", { status: 404 }) : new Response(bytes);
}) as unknown as typeof fetch;

function lockLine(version: string, integrity = integrityOf(version)): string {
	return `    "better-auth": ["better-auth@${version}", "", {}, "${integrity}"],\n`;
}

const APP_TEST =
	'import { version } from "better-auth";\nimport { expect, test } from "bun:test";\ntest("loads", () => expect(typeof version).toBe("string"));\n';
const PLAIN_TEST =
	'import { expect, test } from "bun:test";\ntest("plain", () => expect(1).toBe(1));\n';

/**
 * A checkout with two workspaces linked to a "pinned" better-auth 1.0.0 inside its own
 * `node_modules`: `app` (its tests import better-auth) and `lib` (its tests import nothing). Both
 * define every required script; `test` cells are real `bun test` runs.
 */
function workspace(appTest = APP_TEST) {
	const root = realpathSync(tempDir("rolebook-ba-compat-"));
	write(join(root, "package.json"), JSON.stringify({ name: "fixture", private: true }));
	write(join(root, "bun.lock"), `{\n  "packages": {\n${lockLine(PINNED)}  }\n}\n`);
	const store = fakeBetterAuth(join(root, "node_modules", ".store", "better-auth"), PINNED);
	const drizzle = fakeDrizzle(join(root, "node_modules", ".store", "drizzle-orm"));
	const scripts = {
		test: "bun test tests && bun run extra",
		extra: "bun test extra",
		typecheck: "tsc -p tsconfig.json --noEmit",
		"typecheck:tests": "tsc -p tsconfig.tests.json",
	};
	for (const name of ["app", "lib"]) {
		const directory = join(root, "packages", name);
		write(
			join(directory, "package.json"),
			JSON.stringify({
				name,
				peerDependencies: { "better-auth": ">=1.0.0 <2" },
				scripts: name === "app" ? scripts : { ...scripts, test: "bun test tests" },
			}),
		);
		mkdirSync(join(directory, "node_modules"), { recursive: true });
		symlinkSync(store, join(directory, "node_modules", "better-auth"));
		symlinkSync(drizzle, join(directory, "node_modules", "drizzle-orm"));
		const body = name === "app" ? appTest : PLAIN_TEST;
		write(join(directory, "tests", "a.test.ts"), body);
		write(join(directory, "extra", "b.test.ts"), body);
	}
	return { root, store, drizzle, packages: ["packages/app", "packages/lib"] };
}

const fakeInstaller =
	(version: string, options: { integrity?: string; patch?: boolean } = {}): Installer =>
	async (directory) => {
		const root = fakeBetterAuth(join(directory, "node_modules", "better-auth"), version);
		if (options.patch) writeFileSync(join(root, "index.js"), "export const version = 'patched';\n");
		return { root, lockText: lockLine(version, options.integrity) };
	};

/** Real child processes for `bun test`; `tsc` answers with a file list naming `typesRoot`. */
function runnerWith(typesRoot: (cwd: string) => string | undefined): Runner {
	const real = streamingRunner(() => false);
	return async (argv, options) => {
		if (argv[0] !== "tsc") return real(argv, options);
		const root = typesRoot(options.cwd);
		const listed = root === undefined ? "" : `${realpathSync(root)}/index.d.ts\n`;
		return {
			exitCode: 0,
			stdout: `${listed}/elsewhere/lib.d.ts\nsrc/a.ts(1,1): error TS0\n`,
			stderr: "",
			pid: 1,
		};
	};
}
const linkedTypes = runnerWith((cwd) => join(cwd, "node_modules", "better-auth"));

const ENV = { ...process.env, ROLEBOOK_POSTGRES_TEST_URL: "postgresql://fixture/none" };
const quiet = () => {};

function base(root: string) {
	return {
		root,
		spec: "latest",
		env: ENV,
		fetchImpl: fetchOk,
		installer: fakeInstaller("1.2.0"),
		runner: linkedTypes,
		log: quiet,
	};
}

async function rejection(promise: Promise<unknown>): Promise<CompatError> {
	try {
		await promise;
	} catch (error) {
		return error as CompatError;
	}
	throw new Error("expected a rejection");
}

function expectInstalledState(root: string, store: string): void {
	for (const pkg of ["packages/app", "packages/lib"])
		expect(readlinkSync(join(root, pkg, "node_modules", "better-auth"))).toBe(store);
	expect(existsSync(markerPath(root))).toBe(false);
}

describe("version resolution", () => {
	test("reads the lockfile pin and the peer floor", () => {
		expect(lockedVersion(lockLine("1.2.0"))).toBe("1.2.0");
		expect(() => lockedVersion("{}")).toThrow(/no better-auth package entry/);
		expect(peerFloor(">=1.7.14 <1.8")).toBe("1.7.14");
		expect(peerFloor(">=1.7.14")).toBe("1.7.14");
		expect(() => peerFloor("^1.7.14")).toThrow(/lower bound/);
	});

	test("the committed peer range and lockfile resolve floor and pinned", async () => {
		const root = join(import.meta.dir, "..");
		expect(declaredPeerRange(root, ["packages/better-auth"])).toBe(">=1.7.14 <1.8");
		const { pinned } = workspaceContext(root);
		const dist = { integrity: "sha512-a", tarball: "https://r/t.tgz" };
		const packument: Packument = {
			"dist-tags": {},
			versions: { "1.7.14": { dist }, [pinned]: { dist } },
		};
		expect((await resolveForWorkspace(root, "floor", { packument })).version).toBe("1.7.14");
		expect((await resolveForWorkspace(root, "pinned", { packument })).version).toBe(pinned);
	});

	test("a workspace without a peer range is refused", () => {
		const { root } = workspace();
		write(join(root, "packages", "none", "package.json"), "{}");
		expect(() => declaredPeerRange(root, [])).toThrow(/no workspace/);
		expect(() => declaredPeerRange(root, ["packages/none"])).toThrow(/no better-auth peer range/);
	});

	test("fetches the abbreviated packument and refuses bad answers", async () => {
		let seen: { url: string; accept: string | null } | undefined;
		const recording = (async (url: string, init: RequestInit) => {
			seen = { url, accept: new Headers(init.headers).get("accept") };
			return Response.json(PACKUMENT);
		}) as unknown as typeof fetch;
		expect(await fetchPackument("https://registry.example/", recording)).toEqual(PACKUMENT);
		expect(seen).toEqual({
			url: "https://registry.example/better-auth",
			accept: "application/vnd.npm.install-v1+json",
		});
		const status = (async () => new Response("no", { status: 503 })) as unknown as typeof fetch;
		await expect(fetchPackument(undefined, status)).rejects.toThrow(/HTTP 503/);
		const empty = (async () => Response.json({})) as unknown as typeof fetch;
		await expect(fetchPackument(undefined, empty)).rejects.toThrow(/no dist-tags/);
	});

	test("resolves floor, pinned, exact versions and dist-tags, and nothing else", () => {
		expect(resolveSpec("floor", PACKUMENT, CONTEXT)).toMatchObject({
			version: "1.0.0",
			source: "floor",
			inPeerRange: true,
			tarball: tarballUrl("1.0.0"),
		});
		expect(resolveSpec("pinned", PACKUMENT, CONTEXT).source).toBe("pinned");
		expect(resolveSpec("1.2.0", PACKUMENT, CONTEXT)).toMatchObject({
			source: "exact",
			integrity: integrityOf("1.2.0"),
		});
		expect(resolveSpec("beta", PACKUMENT, CONTEXT)).toMatchObject({
			version: "2.0.0-beta.1",
			source: "dist-tag",
			inPeerRange: false,
			belowFloor: false,
			prerelease: true,
		});
		expect(resolveSpec("canary", PACKUMENT, CONTEXT)).toMatchObject({ belowFloor: true });
		expect(() => resolveSpec("next", PACKUMENT, CONTEXT)).toThrow(/dist-tag "next" does not exist/);
		expect(() => resolveSpec("^1.2.0", PACKUMENT, CONTEXT)).toThrow(/ranges are refused/);
		expect(() => resolveSpec("1.9.9", PACKUMENT, CONTEXT)).toThrow(/is not published/);
		expect(() => resolveSpec("odd", PACKUMENT, CONTEXT)).toThrow(/no published integrity/);
		expect(() => resolveSpec("untarred", PACKUMENT, CONTEXT)).toThrow(/no published tarball/);
		expect(() => resolveSpec("weird", PACKUMENT, CONTEXT)).toThrow(/not an exact version/);
	});
});

describe("an exact prerelease and the move of latest to the next minor", () => {
	const published = ["1.7.14", "1.7.29", "1.7.32", "1.8.0-beta.12", "1.8.0-beta.13", "1.8.0"];
	const context = { peerRange: ">=1.7.14 <1.8", pinned: "1.7.29" };
	/** The registry with these tags; `1.8.0` is published only once `latest` names it. */
	const registry = (tags: Readonly<Record<string, string>>): Packument => ({
		"dist-tags": tags,
		versions: Object.fromEntries(
			published
				.filter((version) => version !== "1.8.0" || tags.latest === version)
				.map((version) => [
					version,
					{ dist: { integrity: `sha512-${version}`, tarball: tarballUrl(version) } },
				]),
		),
	});
	const today = registry({ latest: "1.7.32", beta: "1.8.0-beta.13" });
	const moved = registry({ latest: "1.8.0", beta: "1.8.0-beta.13" });
	const label = (spec: string, packument: Packument) =>
		resolveLanes(
			parseLanes([spec], { prerelease: spec.startsWith("next=") ? ["next"] : [] }),
			packument,
			context,
		)[0]?.label;

	test("an exact prerelease is itself, whatever the beta tag names", () => {
		const elsewhere = registry({ latest: "1.7.32", beta: "1.8.0-beta.12" });
		for (const packument of [today, elsewhere, moved])
			expect(resolveSpec("1.8.0-beta.13", packument, context)).toMatchObject({
				version: "1.8.0-beta.13",
				source: "exact",
				integrity: "sha512-1.8.0-beta.13",
				prerelease: true,
				// A prerelease of the excluded minor is outside the range, not below its bound.
				inPeerRange: false,
				belowFloor: false,
			});
		// The tag alone is not evidence for a candidate: it can name another one.
		expect(resolveSpec("beta", elsewhere, context).version).toBe("1.8.0-beta.12");
	});

	test("a candidate that is not published is refused, never replaced by a published one", () => {
		for (const absent of ["1.8.0-beta.14", "1.8.0-rc.1", "1.8.0"])
			expect(() => resolveSpec(absent, today, context)).toThrow(
				`better-auth@${absent} (from "${absent}") is not published`,
			);
		expect(() => resolveSpec("rc", today, context)).toThrow(/dist-tag "rc" does not exist/);
		expect(label("next=1.8.0-rc.1", today)).toBe("next (1.8.0-rc.1) → unresolved");
	});

	test("when latest moves to 1.8.0, floor and pinned stay on 1.7 and the beta becomes stale", () => {
		for (const packument of [today, moved]) {
			expect(resolveSpec("floor", packument, context).version).toBe("1.7.14");
			expect(resolveSpec("pinned", packument, context).version).toBe("1.7.29");
		}
		expect(label("latest", today)).toBe("latest → 1.7.32");
		expect(label("latest", moved)).toBe("latest → 1.8.0; outside peer range >=1.7.14 <1.8");
		expect(label("next=beta", today)).toBe(
			"next (beta) → 1.8.0-beta.13; outside peer range >=1.7.14 <1.8",
		);
		expect(label("next=beta", moved)).toBe(
			"next (beta) → 1.8.0-beta.13; outside peer range >=1.7.14 <1.8; stale prerelease, older than latest 1.8.0",
		);
	});

	test("the newest 1.7 release is still run by its exact version after latest moves", () => {
		for (const packument of [today, moved])
			expect(resolveSpec("1.7.32", packument, context)).toMatchObject({
				version: "1.7.32",
				source: "exact",
				inPeerRange: true,
				prerelease: false,
			});
	});
});

describe("matrix lanes", () => {
	test("parses lanes and their flags", () => {
		expect(
			parseLanes(["floor", "next=beta", "canary"], { advisory: ["canary"], prerelease: ["next"] }),
		).toEqual([
			{ lane: "floor", spec: "floor", advisory: false, requirePrerelease: false },
			{ lane: "next", spec: "beta", advisory: false, requirePrerelease: true },
			{ lane: "canary", spec: "canary", advisory: true, requirePrerelease: false },
		]);
		expect(parseLanes(["latest"])[0]?.advisory).toBe(false);
		expect(() => parseLanes([])).toThrow(/no lanes/);
		expect(() => parseLanes(["Bad=1.0.0"])).toThrow(/invalid lane name/);
		expect(() => parseLanes(["next="])).toThrow(/has no spec/);
		expect(() => parseLanes(["a", "a"])).toThrow(/duplicate lane/);
		expect(() => parseLanes(["a"], { advisory: ["b"] })).toThrow(/no lane named "b"/);
	});

	test("labels carry the exact version, advisory status, range position and staleness", () => {
		const lanes = parseLanes(["floor", "next=beta", "canary", "latest=1.2.0", "old=stale"], {
			advisory: ["canary"],
			prerelease: ["next", "old"],
		});
		const entry = (lane: Lane | undefined) => {
			if (lane === undefined) throw new Error("missing lane");
			return matrixEntry(lane, resolveSpec(lane.spec, PACKUMENT, CONTEXT), "1.2.0");
		};
		const [floor, next, canary, latest, old] = lanes;
		expect(entry(floor).label).toBe("floor → 1.0.0");
		expect(entry(latest).label).toBe("latest → 1.2.0");
		expect(entry(next)).toMatchObject({
			version: "2.0.0-beta.1",
			label: "next (beta) → 2.0.0-beta.1; outside peer range >=1.0.0 <2",
			error: "",
		});
		expect(entry(canary)).toMatchObject({
			advisory: true,
			expectedIncompatible: true,
			label: "canary → 0.9.0-canary.1; advisory; below floor 1.0.0, expected incompatible",
		});
		expect(entry(old).label).toBe(
			"old (stale) → 1.1.0-rc.1; outside peer range >=1.0.0 <2; stale prerelease, older than latest 1.2.0",
		);
		const [stable] = parseLanes(["next=latest"], { prerelease: ["next"] });
		expect(() => entry(stable)).toThrow(/must resolve to a prerelease/);
	});

	test("a malformed latest drops only the staleness note", () => {
		const lanes = parseLanes(["next=beta", "latest"], { prerelease: ["next"] });
		const packument = {
			...PACKUMENT,
			"dist-tags": { ...PACKUMENT["dist-tags"], latest: "not-a-version" },
		};
		const [next, latest] = resolveLanes(lanes, packument, CONTEXT);
		expect(next).toMatchObject({ version: "2.0.0-beta.1", error: "" });
		expect(next?.label).not.toContain("stale");
		expect(latest?.error).toContain("not an exact version");
	});

	test("a multi-line spec is shown as one bounded line, escaped for Markdown and annotations", () => {
		expect(display("a\n\tb\u0000c   d")).toBe("a b c d");
		expect(display("x".repeat(80))).toBe(`${"x".repeat(59)}…`);
		expect(markdownText("a|b <c> `d` *e*")).toBe("a\\|b \\<c\\> \\`d\\` \\*e\\*");
		expect(annotationText("50%\r\n")).toBe("50%25%0D%0A");
		const [next] = parseLanes(["next=beta\n::warning::x|y"], { prerelease: ["next"] });
		if (next === undefined) throw new Error("missing lane");
		const entry = unresolvedEntry(next, "better-auth compat: bad\nspec 100%");
		expect(entry).toMatchObject({
			spec: "beta ::warning::x|y",
			label: "next (beta ::warning::x|y) → unresolved",
			error: "bad spec 100%",
			summary: "- next \\(beta ::warning::x\\|y\\) → unresolved: bad spec 100%",
			annotation: "lane next (beta ::warning::x|y) could not be resolved: bad spec 100%25",
		});
		const [floor] = parseLanes(["floor"]);
		if (floor === undefined) throw new Error("missing lane");
		expect(matrixEntry(floor, resolveSpec("floor", PACKUMENT, CONTEXT))).toMatchObject({
			summary: "- floor → 1.0.0",
			annotation: "",
		});
	});

	test("an unresolvable lane becomes its own failing entry and the others still resolve", () => {
		const lanes = parseLanes(["floor", "next=bta", "latest", "canary", "pre=latest"], {
			advisory: ["canary"],
			prerelease: ["pre"],
		});
		const entries = resolveLanes(lanes, PACKUMENT, CONTEXT);
		expect(entries.map((entry) => [entry.lane, entry.version, entry.error === ""])).toEqual([
			["floor", "1.0.0", true],
			["next", "", false],
			["latest", "1.2.0", true],
			["canary", "0.9.0-canary.1", true],
			["pre", "", false],
		]);
		expect(entries[1]).toMatchObject({
			label: "next (bta) → unresolved",
			error: expect.stringContaining('dist-tag "bta" does not exist'),
		});
		expect(entries[4]?.error).toContain("must resolve to a prerelease");
		const offline = resolveLanes(lanes, new Error("registry down"), CONTEXT);
		expect(offline.every((entry) => entry.error === "registry down")).toBe(true);
		const broken = resolveLanes(lanes, PACKUMENT, new Error("no bun.lock"));
		expect(broken.every((entry) => entry.error === "no bun.lock")).toBe(true);
		const [canary] = parseLanes(["canary"], { advisory: ["canary"] });
		if (canary === undefined) throw new Error("missing lane");
		expect(unresolvedEntry(canary, "better-auth compat: gone\nfor good")).toMatchObject({
			advisory: true,
			label: "canary (canary) → unresolved; advisory",
			error: "gone for good",
		});
	});
});

describe("script expansion", () => {
	const scripts = {
		test: "bun test tests journey && bun run react",
		react: "bun test --preload ./cell.ts cell",
		typecheck: "tsc -p tsconfig.json --noEmit",
		loop: "bun run loop",
		shell: "bun test $DIR",
		other: "vitest run",
		listOnly: "tsc -p tsconfig.json --listFilesOnly",
		noCheck: "tsc -p tsconfig.json --NOCHECK=true",
		showConfig: "tsc --showConfig",
		build: "tsc -b",
		named: "bun test -t loads tests",
		shard: "bun test --shard=1/3 tests",
		changed: "bun test --changed tests",
		ignored: "bun test --path-ignore-patterns tests/a.test.ts tests",
		only: "bun test --only tests",
	};

	test("adds the probe to bun test (run by this Bun) and --listFiles to tsc, following bun run", () => {
		expect(expandScript(scripts, "test", "/probe.ts")).toEqual([
			{
				kind: "test",
				script: "test",
				argv: [BUN, "test", "--preload", "/probe.ts", "tests", "journey"],
			},
			{
				kind: "test",
				script: "react",
				argv: [BUN, "test", "--preload", "/probe.ts", "--preload", "./cell.ts", "cell"],
			},
		]);
		expect(expandScript(scripts, "typecheck", "/probe.ts", "/bin/bun")).toEqual([
			{
				kind: "tsc",
				script: "typecheck",
				argv: ["tsc", "-p", "tsconfig.json", "--noEmit", "--noCheck", "false", "--listFiles"],
			},
		]);
	});

	test("refuses what it cannot observe, flags that skip checking, and flags that narrow tests", () => {
		expect(() => expandScript(scripts, "missing", "/p")).toThrow(/is not defined/);
		expect(() => expandScript(scripts, "loop", "/p")).toThrow(/calls itself/);
		expect(() => expandScript(scripts, "shell", "/p")).toThrow(/shell syntax/);
		expect(() => expandScript(scripts, "other", "/p")).toThrow(/does not interpret/);
		for (const name of ["listOnly", "noCheck", "showConfig", "build"])
			expect(() => expandScript(scripts, name, "/p")).toThrow(/skips type checking/);
		for (const name of ["named", "only", "shard", "changed", "ignored"])
			expect(() => expandScript(scripts, name, "/p")).toThrow(/narrows the tests/);
	});
});

describe("load verification", () => {
	test("finds Better Auth package roots by manifest name, wherever they are installed", () => {
		const root = realpathSync(tempDir("rolebook-ba-roots-"));
		const linked = fakeBetterAuth(join(root, "node_modules", "better-auth"), "1.2.0");
		write(join(linked, "dist", "package.json"), '{"type":"module"}');
		const loose = fakeBetterAuth(join(root, "copies", "anywhere"), "1.0.0");
		write(
			join(root, "node_modules", "@better-auth", "core", "package.json"),
			'{"name":"@better-auth/core"}',
		);
		const names = new Map<string, string | null>();
		expect(betterAuthRoot(join(linked, "dist", "esm", "index.mjs"), names)).toBe(linked);
		expect(betterAuthRoot(join(linked, "dist", "other.mjs"), names)).toBe(linked);
		expect(betterAuthRoot(join(loose, "index.js"))).toBe(loose);
		expect(
			betterAuthRoot(join(root, "node_modules", "@better-auth", "core", "x.js"), names),
		).toBeUndefined();
		expect(betterAuthRoot("/no-such-root-anywhere/x.js")).toBeUndefined();
		expect(
			rootsFromListFiles(
				`${linked}/a.d.ts\n${linked}/dist/b.d.ts\nsrc/x.ts(1,1): error\n${root}/lib.d.ts\n`,
			),
		).toEqual([linked]);
	});

	test("accepts only the requested root at the requested version", () => {
		const root = tempDir("rolebook-ba-load-");
		const wanted = fakeBetterAuth(join(root, "wanted"), "1.2.0");
		const other = fakeBetterAuth(join(root, "other"), "1.0.0");
		const expected = { root: wanted, version: "1.2.0" };
		expect(loadMismatches([{ root: wanted, version: "1.2.0" }], expected)).toEqual([]);
		expect(loadMismatches([{ root: other, version: "1.0.0" }], expected)).toHaveLength(2);
		const gone = loadMismatches([{ root: join(root, "gone"), version: undefined }], expected);
		expect(gone.join("\n")).toContain("(unknown version)");
		expect(versionAt(join(root, "gone"))).toBeUndefined();
		expect(reportFileName(42)).toMatch(/^42-[0-9a-f-]{36}\.json$/);
	});

	test("probe reports must have exactly the expected shape", () => {
		expect(parseProbeReport('{"pid":7,"roots":{"/a/better-auth":"1.2.0","/b":null}}')).toEqual({
			pid: 7,
			roots: { "/a/better-auth": "1.2.0", "/b": null },
		});
		for (const text of [
			"not json",
			"[]",
			"null",
			'{"pid":7}',
			'{"pid":7,"roots":{},"extra":1}',
			'{"pid":0,"roots":{}}',
			'{"pid":"7","roots":{}}',
			'{"pid":7,"roots":[]}',
			'{"pid":7,"roots":null}',
			'{"pid":7,"roots":{"relative":"1"}}',
			'{"pid":7,"roots":{"/a":1}}',
		])
			expect(() => parseProbeReport(text), text).toThrow(/probe report/);
		expect(readProbeReports(join(tmpdir(), "rolebook-ba-no-reports-here"))).toEqual([]);
	});

	test("tsc file lists are captured without being echoed, with the child's PID", async () => {
		expect(isListFiles(["tsc", "-p", "x", "--listFiles"])).toBe(true);
		expect(isListFiles(["bun", "test"])).toBe(false);
		const result = await streamingRunner(isListFiles)(
			["sh", "-c", "echo /listed/file.d.ts; echo diagnostic >&2", "--listFiles"],
			{ cwd: tmpdir(), env: { PATH: process.env.PATH } },
		);
		expect(result).toMatchObject({
			exitCode: 0,
			stdout: "/listed/file.d.ts\n",
			stderr: "diagnostic\n",
		});
		expect(result.pid).toBeGreaterThan(0);
	});

	test("an abort stops the running child and settles only after it has exited", async () => {
		const runner = streamingRunner(() => false);
		const controller = new AbortController();
		const started = Date.now();
		const pending = runner(["sleep", "30"], {
			cwd: tmpdir(),
			env: { PATH: process.env.PATH },
			signal: controller.signal,
		});
		setTimeout(() => controller.abort(), 50);
		const result = await pending;
		expect(result.exitCode).toBe(128);
		expect(Date.now() - started).toBeLessThan(10_000);
		// The child is gone: signal 0 to its PID fails.
		expect(() => process.kill(result.pid ?? 0, 0)).toThrow();
		const aborted = AbortSignal.abort();
		const early = await runner(["sleep", "30"], {
			cwd: tmpdir(),
			env: { PATH: process.env.PATH },
			signal: aborted,
		});
		expect(early.exitCode).toBe(128);
	});

	test("a child that ignores SIGTERM is killed after the grace period", async () => {
		const runner = streamingRunner(() => false, 300);
		const controller = new AbortController();
		const started = Date.now();
		const pending = runner(
			[
				BUN,
				"-e",
				"process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000);",
			],
			{ cwd: tmpdir(), env: { PATH: process.env.PATH }, signal: controller.signal },
		);
		setTimeout(() => controller.abort(), 500);
		const result = await pending;
		expect(result.exitCode).toBe(128);
		expect(Date.now() - started).toBeLessThan(10_000);
		expect(() => process.kill(result.pid ?? 0, 0)).toThrow();
	});

	test("reads bun test counts and failed test names", () => {
		const output = [
			"(pass) a > b [1.00ms]",
			"(fail) suite > broken [2.50ms]",
			"(fail) suite > broken [2.50ms]",
			"(fail) other",
			" 3 pass",
			" 2 fail",
		].join("\n");
		expect(parseTestCounts(output)).toEqual({
			pass: 3,
			fail: 2,
			failures: ["suite > broken", "other"],
		});
		expect(parseTestCounts("")).toEqual({ pass: undefined, fail: undefined, failures: [] });
		const esc = String.fromCharCode(27);
		expect(
			parseTestCounts(
				`${esc}[31m(fail)${esc}[0m x\n${esc}[32m 4 pass${esc}[0m\n${esc}[31m 1 fail${esc}[0m\n`,
			),
		).toEqual({ pass: 4, fail: 1, failures: ["x"] });
	});

	test("the isolated lockfile records the installed tarball's integrity", () => {
		expect(lockedIntegrity(lockLine("1.2.0"), "1.2.0")).toBe(integrityOf("1.2.0"));
		expect(() => lockedIntegrity(lockLine("1.2.0"), "1.3.0")).toThrow(/no integrity/);
	});
});

describe("installed tarball verification", () => {
	const resolution = {
		version: "1.2.0",
		integrity: integrityOf("1.2.0"),
		tarball: tarballUrl("1.2.0"),
	};
	const install = () => fakeBetterAuth(join(tempDir("rolebook-ba-installed-"), "ba"), "1.2.0");
	const scratch = () => tempDir("rolebook-ba-scratch-");

	test("accepts an install that holds exactly the published tarball's files", async () => {
		await verifyInstalledTarball(install(), resolution, scratch(), fetchOk);
	});

	test("refuses a patched, extended or incomplete install whatever the lockfile says", async () => {
		const patched = install();
		writeFileSync(join(patched, "index.js"), "export const version = 'patched';\n");
		await expect(verifyInstalledTarball(patched, resolution, scratch(), fetchOk)).rejects.toThrow(
			/changed index.js/,
		);
		const extended = install();
		writeFileSync(join(extended, "extra.js"), "\n");
		await expect(verifyInstalledTarball(extended, resolution, scratch(), fetchOk)).rejects.toThrow(
			/extra extra.js/,
		);
		const incomplete = install();
		rmSync(join(incomplete, "index.js"));
		await expect(
			verifyInstalledTarball(incomplete, resolution, scratch(), fetchOk),
		).rejects.toThrow(/missing index.js/);
	});

	/** Publishes `files` as a release, installs `installed`, and returns the check of that install. */
	function published(files: Record<string, string>, installed: Record<string, string>) {
		const directory = tempDir("rolebook-ba-tree-");
		for (const [path, content] of Object.entries(files))
			write(join(directory, "source", "package", path), content);
		const root = join(directory, "installed");
		for (const [path, content] of Object.entries(installed)) write(join(root, path), content);
		const archive = join(directory, "published.tgz");
		const packed = spawnSync("tar", ["-czf", archive, "-C", join(directory, "source"), "package"], {
			env: { ...process.env, COPYFILE_DISABLE: "1" },
		});
		expect(packed.status).toBe(0);
		const bytes = new Uint8Array(readFileSync(archive));
		const serve = (async () => new Response(bytes)) as unknown as typeof fetch;
		return () =>
			verifyInstalledTarball(
				root,
				{ ...resolution, integrity: sha512Integrity(bytes) },
				scratch(),
				serve,
			);
	}
	const differences = async (check: () => Promise<void>) =>
		(await rejection(check())).message.split("differs from its published tarball: ")[1];

	test("lists missing, extra and changed files in that order, each sorted by path", async () => {
		const files = { "a.js": "a", "dir/b.js": "bb", "m.js": "m", "y.js": "y", "z.js": "z" };
		await published(files, files)();
		// The first and last published files are missing; a changed file keeps its size.
		expect(
			await differences(
				published(files, { "0.js": "", "dir/b.js": "bB", "m.js": "m", "y.js": "y", "zz.js": "" }),
			),
		).toBe("missing a.js, missing z.js, extra 0.js, extra zz.js, changed dir/b.js");
		// The first and last published files are changed.
		expect(await differences(published(files, { ...files, "a.js": "A", "z.js": "z\n" }))).toBe(
			"changed a.js, changed z.js",
		);
	});

	test("names only the first five differences, missing files before extra and changed ones", async () => {
		const files = { "a.js": "a", "b.js": "b", "c.js": "c", "d.js": "d", "e.js": "e" };
		expect(
			await differences(
				published(files, { "0.js": "", "1.js": "", "a.js": "A", "b.js": "B", "c.js": "C" }),
			),
		).toBe("missing d.js, missing e.js, extra 0.js, extra 1.js, changed a.js");
		expect(await differences(published(files, { "0.js": "" }))).toBe(
			"missing a.js, missing b.js, missing c.js, missing d.js, missing e.js",
		);
	});

	test("looks each file up without scanning the file lists", async () => {
		const count = 400;
		const files = Object.fromEntries(
			Array.from({ length: count }, (_, index) => [`f${index}.js`, String(index)]),
		);
		const check = published(files, files);
		const { includes } = Array.prototype;
		const { has } = Set.prototype;
		let scans = 0;
		let lookups = 0;
		// Only collections as large as the file lists count, not those of the runtime itself.
		Array.prototype.includes = function (...args) {
			if (this.length >= count) scans++;
			return includes.apply(this, args);
		};
		Set.prototype.has = function (value) {
			if (this.size >= count) lookups++;
			return has.call(this, value);
		};
		try {
			await check();
		} finally {
			Array.prototype.includes = includes;
			Set.prototype.has = has;
		}
		expect(scans).toBe(0);
		// One lookup per file for each of the missing, extra and changed lists.
		expect(lookups).toBe(3 * count);
	});

	test("refuses an installed entry that is a symlink, even to identical content", async () => {
		const linked = install();
		const copy = join(dirname(linked), "index-copy.js");
		writeFileSync(copy, readFileSync(join(linked, "index.js")));
		rmSync(join(linked, "index.js"));
		symlinkSync(copy, join(linked, "index.js"));
		await expect(verifyInstalledTarball(linked, resolution, scratch(), fetchOk)).rejects.toThrow(
			/index.js is not a regular file or directory/,
		);
	});

	test("refuses a tarball that does not match the published integrity, or cannot be read", async () => {
		await expect(
			verifyInstalledTarball(
				install(),
				{ ...resolution, integrity: integrityOf("1.0.0") },
				scratch(),
				fetchOk,
			),
		).rejects.toThrow(/but the registry published/);
		await expect(
			verifyInstalledTarball(
				install(),
				{ ...resolution, integrity: "sha1-abc" },
				scratch(),
				fetchOk,
			),
		).rejects.toThrow(/no sha512 integrity/);
		await expect(
			verifyInstalledTarball(
				install(),
				{ ...resolution, tarball: "https://registry.example/missing.tgz" },
				scratch(),
				fetchOk,
			),
		).rejects.toThrow(/HTTP 404/);
		const junk = new TextEncoder().encode("not a tarball");
		const serveJunk = (async () => new Response(junk)) as unknown as typeof fetch;
		await expect(
			verifyInstalledTarball(
				install(),
				{ ...resolution, integrity: `sha1-x ${sha512Integrity(junk)}` },
				scratch(),
				serveJunk,
			),
		).rejects.toThrow(/could not extract/);
	});
});

describe("work directory", () => {
	test("is refused inside the checkout or under a workspace root, before anything is written", () => {
		const { root } = workspace();
		expect(() => safeWorkBase(join(root, "packages"), root)).toThrow(/inside the checkout/);
		expect(() => safeWorkBase(root, root)).toThrow(/inside the checkout/);
		expect(existsSync(join(root, "packages", "install"))).toBe(false);
		const outer = realpathSync(tempDir("rolebook-ba-ws-"));
		write(join(outer, "package.json"), JSON.stringify({ workspaces: ["packages/*"] }));
		expect(() => safeWorkBase(join(outer, "elsewhere", "new"), root)).toThrow(
			/inside the workspace root/,
		);
		expect(existsSync(join(outer, "elsewhere"))).toBe(false);
	});

	test("resolves a base that does not exist yet to its real absolute path", () => {
		const { root } = workspace();
		const outside = tempDir("rolebook-ba-base-");
		expect(safeWorkBase(join(outside, "a", "b"), root)).toBe(join(realpathSync(outside), "a", "b"));
	});
});

describe("workspace links", () => {
	test("only a link into the workspace's own node_modules at the locked version is accepted", () => {
		const { root, store } = workspace();
		expect(workspaceLinks(root, ["packages/app"], PINNED)[0]?.target).toBe(store);
		expect(linkProblem(root, "packages/app", "1.2.0")).toContain("not the locked 1.2.0");
		expect(() => workspaceLinks(root, ["packages/app"], "1.2.0")).toThrow(/Run bun ci/);
		expect(linkProblem(root, "packages/none", PINNED)).toContain("has no node_modules/better-auth");
		mkdirSync(join(root, "packages", "copy", "node_modules", "better-auth"), { recursive: true });
		expect(linkProblem(root, "packages/copy", PINNED)).toContain("is not a link");
		const dangling = join(root, "packages", "dangling", "node_modules");
		mkdirSync(dangling, { recursive: true });
		symlinkSync(join(root, "nowhere"), join(dangling, "better-auth"));
		expect(linkProblem(root, "packages/dangling", PINNED)).toContain("dangling link");
	});

	test("a stale swap to a temporary copy of the locked version is refused", () => {
		const { root } = workspace();
		// What a killed run of the `pinned` lane leaves: the link points at a temp install of 1.0.0.
		const temp = fakeBetterAuth(join(tempDir("rolebook-ba-stale-"), "ba"), PINNED);
		const link = join(root, "packages", "app", "node_modules", "better-auth");
		rmSync(link);
		symlinkSync(temp, link);
		expect(linkProblem(root, "packages/app", PINNED)).toContain("outside the workspace install");
		expect(() => workspaceLinks(root, ["packages/app"], PINNED)).toThrow(/outside the workspace/);
	});

	test("restore reports a link it cannot put back, and a link that is not exactly its saved target", () => {
		const { root, store, packages } = workspace();
		const missing = { path: join(root, "missing", "dir", "better-auth"), target: store };
		expect(restoreLinks([missing])).toHaveLength(1);
		const links = workspaceLinks(root, packages, PINNED);
		expect(restoreWorkspace(root, packages, PINNED, [...links, missing]).join("\n")).toContain(
			"missing/dir/better-auth",
		);
		expect(restoreWorkspace(root, packages, PINNED, links)).toEqual([]);
		// Another copy of the locked version inside node_modules is the right version, not the saved link.
		const copy = fakeBetterAuth(join(root, "node_modules", ".store", "copy"), PINNED);
		const app = links[0];
		if (app === undefined) throw new Error("missing link");
		rmSync(app.path);
		symlinkSync(copy, app.path);
		expect(linkProblem(root, "packages/app", PINNED)).toBeUndefined();
		expect(linkMismatches(root, packages, PINNED, links)).toEqual([
			`${app.path} points at ${copy}, not its saved target ${store}`,
		]);
	});

	test("the marker is an exclusive lock: only one run can hold it", () => {
		const { root, packages } = workspace();
		const links = workspaceLinks(root, packages, PINNED);
		acquireMarker(root, links);
		expect(JSON.parse(readFileSync(markerPath(root), "utf8"))).toEqual({ pid: process.pid, links });
		expect(() => acquireMarker(root, links)).toThrow(/another run is active/);
		expect(basename(markerPath(root))).toBe(MARKER_NAME);
		rmSync(markerPath(root));
		const modules = join(root, "node_modules");
		chmodSync(modules, 0o555);
		try {
			expect(() => acquireMarker(root, links)).toThrow(/EACCES/);
		} finally {
			chmodSync(modules, 0o755);
		}
		expect(pidAlive(process.pid)).toBe(true);
		expect(pidAlive(2 ** 30)).toBe(false);
	});

	test("recover puts back the links a killed run recorded in its marker", () => {
		const { root, store, packages } = workspace();
		expect(recoverWorkspace(root, packages)).toEqual([]);
		const links = workspaceLinks(root, packages, PINNED);
		writeFileSync(markerPath(root), JSON.stringify({ pid: 2 ** 30, links }));
		const temp = fakeBetterAuth(join(tempDir("rolebook-ba-killed-"), "ba"), "1.2.0");
		for (const link of links) {
			rmSync(link.path);
			symlinkSync(temp, link.path);
		}
		expect(recoverWorkspace(root, packages)).toEqual([]);
		expectInstalledState(root, store);
	});

	test("recover is refused while the run that owns the marker is alive", () => {
		const { root, packages } = workspace();
		const links = workspaceLinks(root, packages, PINNED);
		writeFileSync(markerPath(root), JSON.stringify({ pid: 4242, links }));
		expect(() => recoverWorkspace(root, packages, (pid) => pid === 4242)).toThrow(
			/PID 4242\) is still running/,
		);
		expect(existsSync(markerPath(root))).toBe(true);
	});

	test("a stale marker on a healthy checkout is removed without rewriting any link", () => {
		const { root, store, packages } = workspace();
		writeFileSync(
			markerPath(root),
			JSON.stringify({ pid: 2 ** 30, links: [{ path: "/etc/passwd", target: "/tmp" }] }),
		);
		expect(recoverWorkspace(root, packages)).toEqual([]);
		expectInstalledState(root, store);
		writeFileSync(markerPath(root), "not json");
		expect(recoverWorkspace(root, packages)).toEqual([]);
		expect(existsSync(markerPath(root))).toBe(false);
	});

	test("a marker record that is not exactly the checkout's links is refused before any write", () => {
		const { root, store, packages } = workspace();
		const links = workspaceLinks(root, packages, PINNED);
		const temp = fakeBetterAuth(join(tempDir("rolebook-ba-broken-"), "ba"), "1.2.0");
		const app = join(root, "packages", "app", "node_modules", "better-auth");
		rmSync(app);
		symlinkSync(temp, app);
		const records = [
			[
				{ pid: 2 ** 30, links: [...links, { path: "/elsewhere/better-auth", target: store }] },
				/exactly/,
			],
			[{ pid: 2 ** 30, links: [links[0]] }, /no target for .*packages\/lib/],
			[{ pid: 2 ** 30, links: links.map((link) => ({ ...link, target: temp })) }, /not the locked/],
			[
				{ pid: 2 ** 30, links: links.map((link) => ({ ...link, target: "/nowhere" })) },
				/not the locked/,
			],
			["not json", /no target/],
		] as const;
		for (const [record, message] of records) {
			writeFileSync(markerPath(root), typeof record === "string" ? record : JSON.stringify(record));
			const problems = recoverWorkspace(root, packages).join("\n");
			expect(problems).toMatch(message);
			expect(problems).toContain("was kept");
			expect(readlinkSync(app)).toBe(temp);
		}
		// bun ci repairs the link, after which recover only clears the marker.
		rmSync(app);
		symlinkSync(store, app);
		expect(recoverWorkspace(root, packages)).toEqual([]);
		expectInstalledState(root, store);
	});

	test("recover reports a link that still does not verify after restoring", () => {
		const { root, store, packages } = workspace();
		const links = workspaceLinks(root, packages, PINNED);
		writeFileSync(markerPath(root), JSON.stringify({ pid: 2 ** 30, links }));
		const app = join(root, "packages", "app", "node_modules", "better-auth");
		rmSync(app);
		// The checkout's link location is no longer writable as a link: a directory sits there.
		mkdirSync(join(app, "inner"), { recursive: true });
		const problems = recoverWorkspace(root, packages).join("\n");
		expect(problems).toContain("was kept");
		rmSync(app, { recursive: true });
		symlinkSync(store, app);
	});
});

describe("isolated install", () => {
	test("installs one exact version with this Bun, from the selected registry", async () => {
		const directory = tempDir("rolebook-ba-install-");
		const calls: string[][] = [];
		const runner: Runner = async (argv, options) => {
			calls.push([...argv]);
			writeFileSync(join(options.cwd, "bun.lock"), lockLine("1.2.0"));
			return { exitCode: 0, stdout: "", stderr: "", pid: 1 };
		};
		const installed = await bunInstaller(directory, "1.2.0", runner, {
			registry: "https://registry.example",
		});
		expect(installed.root).toBe(join(directory, "node_modules", "better-auth"));
		expect(lockedIntegrity(installed.lockText, "1.2.0")).toBe(integrityOf("1.2.0"));
		expect(JSON.parse(readFileSync(join(directory, "package.json"), "utf8")).dependencies).toEqual({
			"better-auth": "1.2.0",
		});
		expect(calls[0]).toEqual([
			BUN,
			"install",
			"--ignore-scripts",
			"--save-text-lockfile",
			"--registry",
			"https://registry.example",
		]);
		const failing: Runner = async () => ({ exitCode: 1, stdout: "", stderr: "", pid: 1 });
		await expect(
			bunInstaller(directory, "1.2.0", failing, { registry: "https://r" }),
		).rejects.toThrow(/failed \(exit 1\)/);
	});

	test("the real Drizzle adapter, installed without its optional peers, loads only with the shared drizzle-orm", () => {
		// The locked Better Auth laid out as an isolated install holds it: better-auth and its
		// Drizzle adapter copied (so they resolve imports from the install), its dependencies
		// linked, and no optional peer.
		const repo = join(import.meta.dir, "..");
		const installed = realpathSync(join(repo, "packages/better-auth/node_modules/better-auth"));
		const store = dirname(installed);
		const install = tempDir("rolebook-ba-real-install-");
		const modules = join(install, "node_modules");
		const manifest = JSON.parse(readFileSync(join(installed, "package.json"), "utf8"));
		const adapter = "@better-auth/drizzle-adapter";
		expect(Object.keys(manifest.dependencies)).toContain(adapter);
		expect(manifest.peerDependenciesMeta["drizzle-orm"]).toEqual({ optional: true });
		for (const dependency of ["better-auth", ...Object.keys(manifest.dependencies)]) {
			const target = join(modules, dependency);
			mkdirSync(dirname(target), { recursive: true });
			const source = realpathSync(join(store, dependency));
			if (dependency === "better-auth" || dependency === adapter)
				spawnSync("cp", ["-R", source, target]);
			else symlinkSync(source, target);
		}
		const load = () =>
			spawnSync(
				BUN,
				[
					"-e",
					`await import("better-auth/adapters/drizzle"); console.log(Bun.resolveSync("drizzle-orm", ${JSON.stringify(join(modules, adapter))}));`,
				],
				{ cwd: install, encoding: "utf8" },
			);
		const without = load();
		expect(without.status).not.toBe(0);
		expect(without.stderr).toContain("Cannot find package 'drizzle-orm'");
		const shared = workspacePeer(repo, ["packages/better-auth"], "drizzle-orm");
		linkSharedPeers(install, [shared]);
		const withPeer = load();
		expect(withPeer.stderr).toBe("");
		expect(withPeer.status).toBe(0);
		// The adapter resolves the very copy the workspace resolves: one drizzle-orm at runtime.
		expect(realpathSync(withPeer.stdout.trim())).toBe(
			realpathSync(Bun.resolveSync("drizzle-orm", join(repo, "packages/better-auth"))),
		);
	});
});

describe("compatibility runs", () => {
	test("refuses to start without PostgreSQL, with a marker, or with a required script missing", async () => {
		const { root, store } = workspace();
		await expect(runCompat({ ...base(root), env: { PATH: process.env.PATH } })).rejects.toThrow(
			/ROLEBOOK_POSTGRES_TEST_URL is not set/,
		);
		writeFileSync(markerPath(root), "{}");
		const held = await rejection(runCompat({ ...base(root), packages: ["packages/app"] }));
		expect(held.message).toMatch(/another run is active/);
		expect(held.swapped).toBeFalsy();
		expect(failureSummary({ spec: "latest", error: held })).toContain(
			"Workspace: links not moved by this run",
		);
		rmSync(markerPath(root));
		const manifest = join(root, "packages", "lib", "package.json");
		const parsed = JSON.parse(readFileSync(manifest, "utf8"));
		delete parsed.scripts["typecheck:tests"];
		writeFileSync(manifest, JSON.stringify(parsed));
		await expect(
			runCompat({ ...base(root), packages: ["packages/app", "packages/lib"] }),
		).rejects.toThrow(/packages\/lib does not define the required script\(s\) typecheck:tests/);
		expectInstalledState(root, store);
	});

	test("a work directory inside the checkout is refused before anything is written", async () => {
		const { root, store } = workspace();
		await expect(
			runCompat({ ...base(root), packages: ["packages/app"], workDir: join(root, "packages") }),
		).rejects.toThrow(/inside the checkout/);
		expect(readdirSync(join(root, "packages")).sort()).toEqual(["app", "lib"]);
		expect(readlinkSync(join(root, "packages/app/node_modules/better-auth"))).toBe(store);
	});

	test("runs every cell against the requested version, proves it, and restores the links", async () => {
		const { root, store, packages } = workspace();
		const lines: string[] = [];
		let swappedTo: string | undefined;
		let markerSeen = false;
		const result = await runCompat({
			...base(root),
			lane: "latest",
			packages,
			mustLoadAtRuntime: ["packages/app"],
			runner: async (argv, options) => {
				swappedTo ??= readlinkSync(join(root, "packages/app/node_modules/better-auth"));
				markerSeen ||= existsSync(markerPath(root));
				return linkedTypes(argv, options);
			},
			log: (line) => lines.push(line),
		});
		expect(lines[0]).toContain('"latest" resolved to 1.2.0');
		expect(swappedTo).toBe(result.installed);
		expect(markerSeen).toBe(true);
		expect(result.ok).toBe(true);
		expect(result.steps.map((step) => [step.package, step.script, step.loaded])).toEqual([
			["packages/app", "typecheck", "types: 1.2.0"],
			["packages/app", "typecheck:tests", "types: 1.2.0"],
			["packages/app", "test", "runtime: 1.2.0"],
			["packages/app", "extra", "runtime: 1.2.0"],
			["packages/lib", "typecheck", "types: 1.2.0"],
			["packages/lib", "typecheck:tests", "types: 1.2.0"],
			["packages/lib", "test", "no better-auth module loaded at runtime"],
		]);
		expect(result.steps[2]).toMatchObject({ exitCode: 0, pass: 1, fail: 0, problems: [] });
		expectInstalledState(root, store);
		expect(existsSync(result.installed)).toBe(false);
		const summary = summaryMarkdown(result);
		expect(summary).toContain("### Better Auth 1.2.0 (lane latest): PASS");
		expect(summary).toContain("| packages/app | test | 0 | 1 | 0 | ✓ runtime: 1.2.0 |");
	});

	test("Better Auth's adapter loads the workspace's own copy of its optional peer drizzle-orm", async () => {
		// The isolated install holds better-auth alone; its adapter imports drizzle-orm when it loads.
		const { root, store, drizzle } = workspace(
			[
				'import { is } from "better-auth/adapter.js";',
				'import { is as workspaceIs } from "drizzle-orm";',
				'import { expect, test } from "bun:test";',
				'test("one drizzle-orm", () => expect(is).toBe(workspaceIs));',
				"",
			].join("\n"),
		);
		const lines: string[] = [];
		let shared: string | undefined;
		const result = await runCompat({
			...base(root),
			packages: ["packages/app"],
			scripts: ["test"],
			runner: async (argv, options) => {
				const installed = readlinkSync(join(root, "packages/app/node_modules/better-auth"));
				const peer = join(dirname(installed), "drizzle-orm");
				if (existsSync(peer)) shared ??= readlinkSync(peer);
				return linkedTypes(argv, options);
			},
			log: (line) => lines.push(line),
		});
		expect(result.steps.map((step) => [step.exitCode, step.pass, step.fail])).toEqual([
			[0, 1, 0],
			[0, 1, 0],
		]);
		expect(result.ok).toBe(true);
		expect(shared).toBe(drizzle);
		expect(lines).toContain(
			`Shared the workspace's drizzle-orm@0.45.4 (${drizzle}) with the isolated install`,
		);
		expectInstalledState(root, store);
	});

	test("a shared peer is refused unless the workspaces resolve exactly one copy of their own", async () => {
		const missing = workspace();
		rmSync(join(missing.root, "packages/lib/node_modules/drizzle-orm"));
		// A workspace that resolves no copy is fine while another one does.
		expect(workspacePeer(missing.root, missing.packages, "drizzle-orm").target).toBe(
			missing.drizzle,
		);
		rmSync(join(missing.root, "packages/app/node_modules/drizzle-orm"));
		await expect(runCompat({ ...base(missing.root), packages: missing.packages })).rejects.toThrow(
			/no workspace in this run resolves drizzle-orm/,
		);
		// Refused before the marker is taken.
		expectInstalledState(missing.root, missing.store);

		const two = workspace();
		const other = fakeDrizzle(join(two.root, "node_modules", ".store", "drizzle-orm-2"));
		rmSync(join(two.root, "packages/lib/node_modules/drizzle-orm"));
		symlinkSync(other, join(two.root, "packages/lib/node_modules/drizzle-orm"));
		expect(() => workspacePeer(two.root, two.packages, "drizzle-orm")).toThrow(
			/resolve different copies of drizzle-orm/,
		);

		const outside = workspace();
		const foreign = fakeDrizzle(tempDir("rolebook-ba-foreign-"));
		for (const pkg of outside.packages) {
			rmSync(join(outside.root, pkg, "node_modules", "drizzle-orm"));
			symlinkSync(foreign, join(outside.root, pkg, "node_modules", "drizzle-orm"));
		}
		expect(() => workspacePeer(outside.root, outside.packages, "drizzle-orm")).toThrow(
			/outside the workspace install/,
		);

		const misnamed = workspace();
		write(join(misnamed.drizzle, "package.json"), JSON.stringify({ name: "other", version: "1" }));
		expect(() => workspacePeer(misnamed.root, misnamed.packages, "drizzle-orm")).toThrow(
			/is not the drizzle-orm package/,
		);
	});

	test("an isolated install that already holds a shared peer is refused before any swap", async () => {
		const { root, store, drizzle } = workspace();
		const installer: Installer = async (directory, version, runner, options) => {
			const installed = await fakeInstaller("1.2.0")(directory, version, runner, options);
			fakeDrizzle(join(directory, "node_modules", "drizzle-orm"));
			return installed;
		};
		const error = await rejection(
			runCompat({ ...base(root), packages: ["packages/app"], installer }),
		);
		expect(error.message).toMatch(/already holds drizzle-orm/);
		expect(error.swapped).toBe(false);
		expectInstalledState(root, store);
		// A dependency that declares a range excluding the workspace's copy fails the same way.
		const rangedInstaller: Installer = async (directory, version, runner, options) => {
			const installed = await fakeInstaller("1.2.0")(directory, version, runner, options);
			write(
				join(directory, "node_modules", "adapter", "package.json"),
				JSON.stringify({ name: "adapter", peerDependencies: { "drizzle-orm": "^1.0.0" } }),
			);
			return installed;
		};
		const excluded = await rejection(
			runCompat({ ...base(root), packages: ["packages/app"], installer: rangedInstaller }),
		);
		expect(excluded.message).toMatch(
			/adapter at .* declares drizzle-orm "\^1\.0\.0", which excludes/,
		);
		expect(excluded.swapped).toBe(false);
		expectInstalledState(root, store);
		// A dangling link counts as an entry too.
		const directory = tempDir("rolebook-ba-dangling-");
		mkdirSync(join(directory, "node_modules"));
		symlinkSync(join(directory, "gone"), join(directory, "node_modules", "drizzle-orm"));
		const peer = { peer: "drizzle-orm", target: drizzle, version: "0.45.4" };
		expect(() => linkSharedPeers(directory, [peer])).toThrow(/already holds drizzle-orm/);
		// A copy nested under another package, or in Bun's store, would shadow the link.
		const peers = [peer];
		const nested = tempDir("rolebook-ba-nested-");
		fakeDrizzle(join(nested, "node_modules", "better-auth", "node_modules", "drizzle-orm"));
		expect(sharedPeerProblems(nested, peers)).toEqual([
			expect.stringMatching(
				/already holds drizzle-orm at .*better-auth\/node_modules\/drizzle-orm/,
			),
		]);
		const stored = tempDir("rolebook-ba-stored-");
		fakeDrizzle(
			join(stored, "node_modules", ".bun", "drizzle-orm@1.0.0", "node_modules", "drizzle-orm"),
		);
		expect(sharedPeerProblems(stored, peers)).toHaveLength(1);
		// A declared peer range decides whether the workspace's version may be shared.
		const ranged = tempDir("rolebook-ba-ranged-");
		const declare = (name: string, range: unknown) =>
			write(
				join(ranged, "node_modules", ".bun", "x@1", "node_modules", name, "package.json"),
				JSON.stringify({ name, version: "1.0.0", peerDependencies: { "drizzle-orm": range } }),
			);
		declare("better-auth", "^0.45.2 || >=1.0.0-rc.1 <2.0.0");
		declare("@better-auth/drizzle-adapter", "^0.45.2");
		expect(sharedPeerProblems(ranged, peers)).toEqual([]);
		declare("@better-auth/drizzle-adapter", ">=1.0.0 <2.0.0");
		expect(sharedPeerProblems(ranged, peers)).toEqual([
			expect.stringMatching(
				/@better-auth\/drizzle-adapter at .* declares drizzle-orm ">=1\.0\.0 <2\.0\.0", which excludes the workspace's drizzle-orm@0\.45\.4/,
			),
		]);
		// npm reads space-separated comparators as "all of them".
		declare("@better-auth/drizzle-adapter", "^1.0.0 *");
		expect(sharedPeerProblems(ranged, peers)).toHaveLength(1);
		declare("@better-auth/drizzle-adapter", 7);
		expect(sharedPeerProblems(ranged, peers)).toHaveLength(1);
		expect(sharedPeerProblems(tempDir("rolebook-ba-empty-"), peers)).toEqual([]);
		// An aliased copy is recognised by its manifest name.
		const aliased = tempDir("rolebook-ba-aliased-");
		fakeDrizzle(join(aliased, "node_modules", "orm-v1"), "1.0.0");
		expect(sharedPeerProblems(aliased, peers)).toEqual([
			expect.stringMatching(/already holds drizzle-orm at .*orm-v1/),
		]);
		// A store entry or package linked out of the install is refused; one linked inside is not.
		const outside = tempDir("rolebook-ba-outside-");
		const cache = tempDir("rolebook-ba-cache-");
		mkdirSync(join(cache, "entry", "node_modules"), { recursive: true });
		mkdirSync(join(outside, "node_modules", ".bun", "kept@1", "node_modules", "kept"), {
			recursive: true,
		});
		symlinkSync(join(cache, "entry"), join(outside, "node_modules", ".bun", "x@1"));
		symlinkSync(
			join(outside, "node_modules", ".bun", "kept@1", "node_modules", "kept"),
			join(outside, "node_modules", "kept"),
		);
		expect(sharedPeerProblems(outside, peers)).toEqual([
			expect.stringMatching(/x@1 links out of the isolated install/),
		]);
		// A manifest a package ships outside any node_modules is a fixture, not an installed package.
		const fixture = tempDir("rolebook-ba-fixture-");
		write(join(fixture, "node_modules", "better-auth", "package.json"), '{"name":"better-auth"}');
		fakeDrizzle(join(fixture, "node_modules", "better-auth", "test", "fixtures", "drizzle"));
		write(
			join(fixture, "node_modules", "better-auth", "test", "fixtures", "app", "package.json"),
			JSON.stringify({ name: "app", peerDependencies: { "drizzle-orm": "^1.0.0" } }),
		);
		expect(sharedPeerProblems(fixture, peers)).toEqual([]);
		// A package manifest that cannot be read is a problem, not a pass.
		write(join(fixture, "node_modules", "broken", "package.json"), "{");
		expect(sharedPeerProblems(fixture, peers)).toEqual([
			expect.stringMatching(/broken\/package\.json in the isolated install could not be inspected/),
		]);
		// A package root linked straight to a directory outside any node_modules is read there.
		const direct = tempDir("rolebook-ba-direct-");
		write(
			join(direct, ".cache", "adapter", "package", "package.json"),
			JSON.stringify({ name: "adapter", peerDependencies: { "drizzle-orm": "^1.0.0" } }),
		);
		mkdirSync(join(direct, "node_modules", "@better-auth"), { recursive: true });
		symlinkSync(
			join(direct, ".cache", "adapter", "package"),
			join(direct, "node_modules", "@better-auth", "drizzle-adapter"),
		);
		expect(sharedPeerProblems(direct, peers)).toEqual([
			expect.stringMatching(/@better-auth\/drizzle-adapter at .* declares drizzle-orm "\^1\.0\.0"/),
		]);
		// A link that cannot be resolved and a folder that cannot be listed are problems too.
		const unreadable = tempDir("rolebook-ba-unreadable-");
		mkdirSync(join(unreadable, "node_modules", "closed"), { recursive: true });
		symlinkSync(join(unreadable, "node_modules", "b"), join(unreadable, "node_modules", "a"));
		symlinkSync(join(unreadable, "node_modules", "a"), join(unreadable, "node_modules", "b"));
		chmodSync(join(unreadable, "node_modules", "closed"), 0o000);
		try {
			const found = sharedPeerProblems(unreadable, peers);
			expect(found).toHaveLength(4);
			for (const entry of ["a: ELOOP", "b: ELOOP", "closed: EACCES", "package.json: EACCES"])
				expect(
					found.filter((problem) =>
						problem.includes(
							`${entry.split(": ")[0]} in the isolated install could not be inspected: ${entry.split(": ")[1]}`,
						),
					),
				).toHaveLength(1);
			for (const problem of found)
				expect(problem).toContain("in the isolated install could not be inspected");
		} finally {
			chmodSync(join(unreadable, "node_modules", "closed"), 0o700);
		}
		// A store inside the install but outside node_modules is still read.
		const cached = tempDir("rolebook-ba-cached-");
		const entry = join(cached, ".cache", "links", "adapter@2");
		write(
			join(entry, "node_modules", "adapter", "package.json"),
			JSON.stringify({ name: "adapter", peerDependencies: { "drizzle-orm": "^1.0.0 *" } }),
		);
		mkdirSync(join(cached, "node_modules", ".bun"), { recursive: true });
		symlinkSync(entry, join(cached, "node_modules", ".bun", "adapter@2"));
		symlinkSync(join(entry, "node_modules", "adapter"), join(cached, "node_modules", "adapter"));
		expect(sharedPeerProblems(cached, peers)).toEqual([
			expect.stringMatching(/adapter at .* declares drizzle-orm "\^1\.0\.0 \*"/),
		]);
		// A scoped peer gets its scope directory.
		linkSharedPeers(directory, [{ ...peer, peer: "@scope/peer" }]);
		expect(readlinkSync(join(directory, "node_modules", "@scope", "peer"))).toBe(drizzle);
	});

	test("a test that loads the pinned copy fails the run even though it passes", async () => {
		const { root, store } = workspace();
		const pinnedCopy = join(store, "index.js");
		write(
			join(root, "packages/app/tests/a.test.ts"),
			`import { version } from ${JSON.stringify(pinnedCopy)};\nimport { expect, test } from "bun:test";\ntest("loads", () => expect(version).toBe("1.0.0"));\n`,
		);
		const workDir = tempDir("rolebook-ba-keep-");
		const result = await runCompat({
			...base(root),
			spec: "1.2.0",
			packages: ["packages/app"],
			scripts: ["test"],
			workDir,
			keep: true,
		});
		expect(result.ok).toBe(false);
		expect(result.steps[0]).toMatchObject({ exitCode: 0, pass: 1 });
		expect(result.steps[0]?.problems.join("\n")).toContain("not 1.2.0");
		expectInstalledState(root, store);
		// --keep leaves the private run directory inside the chosen base.
		expect(readdirSync(workDir)).toHaveLength(1);
		expect(summaryMarkdown(result)).toContain("FAIL");
	});

	test("a cell that executes no test fails, even though bun test exits 0", async () => {
		const { root } = workspace(
			'import { test } from "bun:test";\nimport { version } from "better-auth";\ntest.skip("not run", () => console.log(version));\n',
		);
		const result = await runCompat({
			...base(root),
			packages: ["packages/app"],
			scripts: ["test"],
		});
		expect(result.ok).toBe(false);
		expect(result.steps[0]).toMatchObject({ exitCode: 0, pass: 0, fail: 0 });
		expect(result.steps[0]?.problems).toContain("this cell executed no test");
	});

	test("every runtime cell of a must-load workspace must load better-auth", async () => {
		const { root } = workspace(PLAIN_TEST);
		const result = await runCompat({
			...base(root),
			packages: ["packages/app"],
			scripts: ["test"],
			mustLoadAtRuntime: ["packages/app"],
		});
		expect(result.ok).toBe(false);
		expect(result.steps.map((step) => step.problems[0])).toEqual([
			"packages/app tests must load better-auth at runtime; this cell loaded none",
			"packages/app tests must load better-auth at runtime; this cell loaded none",
		]);
	});

	test("missing, foreign and summary-less reports, and tsc without declarations, are unverified", async () => {
		const { root } = workspace();
		const real = streamingRunner(() => false);
		const runner: Runner = async (argv, options) => {
			if (argv[0] === "tsc") return { exitCode: 0, stdout: "", stderr: "", pid: 1 };
			if (argv.includes("extra")) {
				const ran = await real(argv, options);
				return { ...ran, pid: (ran.pid ?? 0) + 1 };
			}
			if (argv.includes("tests")) return { exitCode: 0, stdout: "", stderr: "", pid: 1 };
			return real(argv, options);
		};
		const result = await runCompat({ ...base(root), packages: ["packages/app"], runner });
		expect(result.ok).toBe(false);
		const problems = result.steps.map((step) => step.problems.join(" | "));
		expect(problems[0]).toContain("tsc read no better-auth declarations");
		expect(problems[2]).toContain("printed no pass/fail summary");
		expect(problems[2]).toContain("found 0");
		expect(problems[3]).toContain("the probe report came from PID");
	});

	test("an install of the wrong version, integrity or content is refused before any swap", async () => {
		const { root, store } = workspace();
		const runs = [
			[fakeInstaller("1.0.0"), /holds better-auth 1.0.0, not 1.2.0/],
			[fakeInstaller("1.2.0", { integrity: "sha512-forged" }), /recorded integrity sha512-forged/],
			[fakeInstaller("1.2.0", { patch: true }), /differs from its published tarball/],
		] as const;
		for (const [installer, message] of runs) {
			const error = await rejection(
				runCompat({ ...base(root), packages: ["packages/app"], installer }),
			);
			expect(error.message).toMatch(message);
			expect(error.restoreProblems).toEqual([]);
			expectInstalledState(root, store);
		}
	});

	test("a workspace whose own resolution misses the install is refused, and the links come back", async () => {
		const { root, store } = workspace();
		const error = await rejection(
			runCompat({
				...base(root),
				spec: "1.5.0",
				packages: ["packages/app"],
				installer: fakeInstaller("1.5.0"),
			}),
		);
		expect(error.message).toMatch(
			/packages\/app: loaded better-auth from .*nested, not the requested install/,
		);
		expect(error.restoreProblems).toEqual([]);
		expectInstalledState(root, store);
	});

	test("a step that edits a committed manifest fails the run, and the links still come back", async () => {
		const { root, store } = workspace();
		const manifest = join(root, "packages/app/package.json");
		const result = await runCompat({
			...base(root),
			packages: ["packages/app"],
			scripts: ["typecheck"],
			runner: async (argv, options) => {
				if (argv[0] === "tsc") writeFileSync(manifest, `${readFileSync(manifest, "utf8")}\n`);
				return linkedTypes(argv, options);
			},
		});
		expect(result.ok).toBe(false);
		expect(result.restored).toBe(false);
		expect(result.restoreProblems[0]).toContain("changed during the run");
		expect(result.restoreProblems.at(-1)).toContain("was kept");
		expect(readlinkSync(join(root, "packages/app/node_modules/better-auth"))).toBe(store);
		// The links verify, so recover only clears the kept marker.
		expect(recoverWorkspace(root, ["packages/app"])).toEqual([]);
		expectInstalledState(root, store);
	});

	test("a cleanup stage that throws does not stop the later stages, and every error is reported", async () => {
		const { root, store } = workspace();
		const manifest = join(root, "packages/app/package.json");
		const workDir = tempDir("rolebook-ba-stages-");
		const result = await runCompat({
			...base(root),
			packages: ["packages/app"],
			scripts: ["typecheck"],
			workDir,
			runner: async (argv, options) => {
				if (argv[0] === "tsc") {
					writeFileSync(markerPath(root), JSON.stringify({ pid: 2 ** 30, links: [] }));
					rmSync(manifest);
				}
				return linkedTypes(argv, options);
			},
		});
		const problems = result.restoreProblems.join("\n");
		expect(problems).toContain("comparing the committed manifests: ");
		expect(problems).toContain("was kept");
		expect(readdirSync(workDir)).toEqual([]);
		expect(readlinkSync(join(root, "packages/app/node_modules/better-auth"))).toBe(store);
	});

	test("the marker is released only by its owner", async () => {
		const { root } = workspace();
		const result = await runCompat({
			...base(root),
			packages: ["packages/app"],
			scripts: ["typecheck"],
			runner: async (argv, options) => {
				if (argv[0] === "tsc")
					writeFileSync(markerPath(root), JSON.stringify({ pid: 2 ** 30, links: [] }));
				return linkedTypes(argv, options);
			},
		});
		expect(result.restoreProblems).toEqual([
			`releasing the marker: better-auth compat: ${markerPath(root)} belongs to PID ${2 ** 30}, not this run; it was kept`,
		]);
		expect(existsSync(markerPath(root))).toBe(true);
	});

	test("two runs started together: the second is refused by the first one's marker", async () => {
		const { root, store } = workspace();
		const options = { ...base(root), packages: ["packages/app"], scripts: ["typecheck"] };
		const [first, second] = await Promise.allSettled([runCompat(options), runCompat(options)]);
		expect(first.status).toBe("fulfilled");
		expect(second.status).toBe("rejected");
		expect(second.status === "rejected" && String(second.reason)).toContain(
			"another run is active",
		);
		expectInstalledState(root, store);
	});

	test("a required script must run checks of its own kind", async () => {
		const { root, store } = workspace();
		const manifest = join(root, "packages/app/package.json");
		const original = readFileSync(manifest, "utf8");
		const scripts = JSON.parse(original).scripts;
		for (const [name, body, message] of [
			["test", "tsc -p tsconfig.json", /"test" must run only bun test, but it runs tsc/],
			["typecheck", "bun test tests", /"typecheck" must run only tsc, but it runs bun test/],
		] as const) {
			writeFileSync(
				manifest,
				JSON.stringify({ ...JSON.parse(original), scripts: { ...scripts, [name]: body } }),
			);
			await expect(runCompat({ ...base(root), packages: ["packages/app"] })).rejects.toThrow(
				message,
			);
		}
		writeFileSync(manifest, original);
		expectInstalledState(root, store);
	});

	test("forced colour output still yields the pass/fail totals", async () => {
		const { root } = workspace();
		const result = await runCompat({
			...base(root),
			env: { ...ENV, FORCE_COLOR: "1" },
			packages: ["packages/app"],
			scripts: ["test"],
		});
		expect(result.ok).toBe(true);
		expect(result.steps[0]).toMatchObject({ pass: 1, fail: 0 });
	});

	test("the registry fetches and the install see the abort signal", async () => {
		const { root, store } = workspace();
		const seen: (AbortSignal | undefined)[] = [];
		const watching = (async (url: string, init?: RequestInit) => {
			seen.push(init?.signal ?? undefined);
			return fetchOk(url);
		}) as unknown as typeof fetch;
		const controller = new AbortController();
		const error = await rejection(
			runCompat({
				...base(root),
				packages: ["packages/app"],
				fetchImpl: watching,
				signal: controller.signal,
				installer: async (directory, version, runner, options) => {
					expect(options).toEqual({
						registry: "https://registry.npmjs.org",
						signal: controller.signal,
					});
					const installed = await fakeInstaller(version)(directory, version, runner, options);
					controller.abort(new Error("stopped before the swap"));
					return installed;
				},
			}),
		);
		expect(seen).toEqual([controller.signal, controller.signal]);
		expect(error.message).toBe("stopped before the swap");
		expect(error.swapped).toBe(false);
		expectInstalledState(root, store);
	});

	test("an interruption stops the child, then restores, verifies and cleans up like any other end", async () => {
		const { root, store } = workspace();
		const controller = new AbortController();
		const workDir = tempDir("rolebook-ba-abort-");
		const real = streamingRunner(() => false);
		let child: number | undefined;
		const error = await rejection(
			runCompat({
				...base(root),
				packages: ["packages/app"],
				workDir,
				signal: controller.signal,
				runner: async (argv, options) => {
					if (argv[0] === "tsc") {
						setTimeout(() => controller.abort(new Error("interrupted by SIGTERM")), 50);
						const ran = await real(["sleep", "30"], options);
						child = ran.pid;
						return ran;
					}
					return linkedTypes(argv, options);
				},
			}),
		);
		expect(error.message).toBe("interrupted by SIGTERM");
		expect(error.restoreProblems).toEqual([]);
		expect(() => process.kill(child ?? 0, 0)).toThrow();
		expectInstalledState(root, store);
		expect(readdirSync(workDir)).toEqual([]);
		expect(failureSummary({ spec: "latest", lane: "latest", error })).toContain(
			"Workspace restored: yes",
		);
	});
});

describe("run arguments and summaries", () => {
	test("parses run options", () => {
		expect(
			parseRunArgs([
				"canary",
				"--lane",
				"canary",
				"--advisory",
				"--work-dir",
				"/w",
				"--keep",
				"--summary-file",
				"/s.md",
				"--registry",
				"https://r",
			]),
		).toEqual({
			spec: "canary",
			lane: "canary",
			advisory: true,
			workDir: "/w",
			keep: true,
			summaryFile: "/s.md",
			registry: "https://r",
		});
		expect(() => parseRunArgs([])).toThrow(/is required/);
		expect(() => parseRunArgs(["a", "b"])).toThrow(/unexpected argument b/);
		expect(() => parseRunArgs(["a", "--lane"])).toThrow(/needs a value/);
		expect(() => parseRunArgs(["a", "--nope"])).toThrow(/unknown option/);
	});

	test("an advisory failure, restore problems and long failure lists are spelled out", () => {
		const resolution = resolveSpec("canary", PACKUMENT, CONTEXT);
		const result: CompatResult = {
			resolution,
			lane: undefined,
			advisory: true,
			installed: "/x",
			steps: [
				{
					package: "packages/app",
					script: "test",
					command: "bun test",
					exitCode: 1,
					failures: Array.from({ length: 52 }, (_, index) => `t${index}`),
					loaded: "runtime: 0.9.0-canary.1",
					problems: [],
				},
			],
			restored: false,
			restoreProblems: ["link"],
			problems: ["run-level"],
			ok: false,
		};
		const summary = summaryMarkdown(result);
		expect(summary).toContain("### Better Auth 0.9.0-canary.1: FAIL (advisory)");
		expect(summary).toContain("below the floor 1.0.0, expected incompatible");
		expect(summary).toContain("Advisory lane");
		expect(summary).toContain("- ✗ run-level");
		expect(summary).toContain("Workspace restored: NO: link");
		expect(summary).toContain("| packages/app | test | 1 | - | - |");
		expect(summary).toContain("… and 2 more");
	});

	test("an early failure still produces a summary, with any restore problems", () => {
		const error = Object.assign(new Error("better-auth compat: dist-tag gone"), {
			restoreProblems: ["a link"],
		});
		expect(failureSummary({ spec: "canary", lane: "canary", advisory: true, error })).toBe(
			"### Better Auth canary (lane canary): ERROR (advisory)\n\n- better-auth compat: dist-tag gone\n- Workspace restored: NO: a link\n",
		);
		expect(failureSummary({ spec: "1.2.0", error: "plain" })).toContain(
			"### Better Auth 1.2.0: ERROR\n\n- plain\n- Workspace: links not moved by this run",
		);
		const swapped = Object.assign(new Error("x"), { swapped: true, restoreProblems: [] });
		expect(failureSummary({ spec: "a|b\n<i>", error: swapped })).toBe(
			"### Better Auth a\\|b \\<i\\>: ERROR\n\n- x\n- Workspace restored: yes\n",
		);
	});
});

/** A GitHub Actions expression, spelled without a literal template placeholder. */
const gha = (body: string) => `$\{{ ${body} }}`;

describe("the compatibility workflow", () => {
	const root = join(import.meta.dir, "..");
	const text = readFileSync(join(root, ".github/workflows/better-auth-compat.yml"), "utf8");
	const workflow = Bun.YAML.parse(text) as {
		on: Record<string, unknown>;
		jobs: Record<
			string,
			{
				"runs-on"?: string[];
				if?: string;
				strategy?: { "fail-fast"?: boolean; matrix?: string };
				"continue-on-error"?: string;
				env?: Record<string, string>;
				services?: Record<string, { image?: string }>;
				steps: Array<{ name?: string; if?: string; run?: string; env?: Record<string, string> }>;
			}
		>;
	};

	test("runs manually only on the configured self-hosted Linux runner", () => {
		expect(Object.keys(workflow.on)).toEqual(["workflow_dispatch"]);
		const ci = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
		expect(ci).not.toContain("better-auth-compat");
		expect(workflow.jobs.resolve?.if).toBe(gha("vars.BETTER_AUTH_COMPAT_RUNNER_LABEL != ''"));
		expect(Object.keys(workflow.jobs)).toEqual(["resolve", "compat"]);
		for (const job of Object.values(workflow.jobs))
			expect(job["runs-on"]).toEqual([
				"self-hosted",
				"linux",
				gha("vars.BETTER_AUTH_COMPAT_RUNNER_LABEL"),
			]);
	});

	test("resolves the five lanes and runs each one on PostgreSQL without cancelling the others", () => {
		const resolve = workflow.jobs.resolve?.steps.map((step) => step.run ?? "").join("\n") ?? "";
		for (const lane of [
			"--lane floor",
			"--lane pinned",
			"--lane latest",
			`--lane "next=$\{NEXT_SPEC}"`,
			"--lane canary",
		])
			expect(resolve).toContain(lane);
		expect(resolve).toContain("--prerelease next --advisory canary");
		expect(resolve).toContain("bun -e");
		expect(resolve).not.toContain("node -e");
		expect(workflow.jobs.resolve?.steps.find((step) => step.env?.NEXT_SPEC)?.env?.NEXT_SPEC).toBe(
			gha("vars.BETTER_AUTH_COMPAT_NEXT || 'beta'"),
		);
		const compat = workflow.jobs.compat;
		expect(compat?.strategy?.["fail-fast"]).toBe(false);
		expect(compat?.strategy?.matrix).toBe(gha("fromJSON(needs.resolve.outputs.matrix)"));
		expect(compat?.["continue-on-error"]).toBe(gha("matrix.advisory"));
		expect(compat?.env?.ROLEBOOK_REQUIRE_POSTGRES).toBe("1");
		expect(compat?.services?.postgres?.image).toMatch(
			/^\$\{\{ matrix\.error == '' && 'postgres:18-alpine@sha256:[0-9a-f]{64}' \|\| '' \}\}$/,
		);
		const unresolved = compat?.steps[0];
		expect(unresolved?.if).toBe(gha("matrix.error != ''"));
		expect(unresolved?.env).toEqual({
			SUMMARY: gha("matrix.summary"),
			ANNOTATION: gha("matrix.annotation"),
		});
		expect(unresolved?.run).toContain("printf '::error::%s\\n' \"$ANNOTATION\"");
		expect(unresolved?.run).toContain("GITHUB_STEP_SUMMARY");
		expect(unresolved?.run).toContain("exit 1");
		const runs = compat?.steps.map((step) => step.run ?? "").join("\n") ?? "";
		expect(runs).toContain("ROLEBOOK_POSTGRES_TEST_URL=");
		expect(runs).toContain("provision-postgres.sh");
		expect(runs).toContain('better-auth-compat-cli.ts "$@"');
	});
});
