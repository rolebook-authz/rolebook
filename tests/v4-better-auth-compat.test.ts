import { describe, expect, test } from "bun:test";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	betterAuthRoot,
	bunInstaller,
	type CompatResult,
	declaredPeerRange,
	expandScript,
	fetchPackument,
	type Installer,
	type Lane,
	isListFiles,
	lockedIntegrity,
	lockedVersion,
	loadMismatches,
	matrixEntry,
	type Packument,
	parseLanes,
	parseRunArgs,
	parseTestCounts,
	peerFloor,
	reportFileName,
	resolveForWorkspace,
	resolveSpec,
	restoreLinks,
	rootsFromListFiles,
	type Runner,
	runCompat,
	streamingRunner,
	summaryMarkdown,
	takeProbeReports,
	versionAt,
	workspaceLinks,
} from "../.github/scripts/better-auth-compat";

const PINNED = "1.0.0";
const integrityOf = (version: string) => `sha512-${Buffer.from(version).toString("base64")}`;
const PACKUMENT: Packument = {
	"dist-tags": { latest: "1.2.0", beta: "2.0.0-beta.1", canary: "0.9.0-canary.1", odd: "1.3.0" },
	versions: {
		"0.9.0-canary.1": { dist: { integrity: integrityOf("0.9.0-canary.1") } },
		"1.0.0": { dist: { integrity: integrityOf("1.0.0") } },
		"1.2.0": { dist: { integrity: integrityOf("1.2.0") } },
		"2.0.0-beta.1": { dist: { integrity: integrityOf("2.0.0-beta.1") } },
		"1.3.0": { dist: {} },
	},
};
const CONTEXT = { peerRange: ">=1.0.0 <2", pinned: PINNED };

function write(path: string, content: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
}

function fakeBetterAuth(directory: string, version: string): string {
	write(
		join(directory, "package.json"),
		JSON.stringify({ name: "better-auth", version, type: "module", main: "index.js" }),
	);
	write(join(directory, "index.js"), `export const version = ${JSON.stringify(version)};\n`);
	return directory;
}

function lockLine(version: string, integrity = integrityOf(version)): string {
	return `    "better-auth": ["better-auth@${version}", "", {}, "${integrity}"],\n`;
}

const fetchOk = (async () => Response.json(PACKUMENT)) as unknown as typeof fetch;

/**
 * A workspace with two packages linked to a "pinned" better-auth 1.0.0: `app` (tests import
 * better-auth) and `lib` (tests import nothing). `test` scripts are real `bun test` runs.
 */
function workspace(appTest = 'import { version } from "better-auth";') {
	const root = mkdtempSync(join(tmpdir(), "rolebook-ba-compat-"));
	write(join(root, "package.json"), JSON.stringify({ name: "fixture", private: true }));
	write(join(root, "bun.lock"), `{\n  "packages": {\n${lockLine(PINNED)}  }\n}\n`);
	const store = fakeBetterAuth(join(root, "store", "better-auth"), PINNED);
	const scripts = {
		test: "bun test tests && bun run extra",
		extra: "bun test extra",
		typecheck: "tsc -p tsconfig.json --noEmit",
	};
	for (const name of ["app", "lib"]) {
		const directory = join(root, "packages", name);
		write(
			join(directory, "package.json"),
			JSON.stringify({
				name,
				peerDependencies: { "better-auth": ">=1.0.0 <2" },
				scripts: name === "app" ? scripts : { test: "bun test tests" },
			}),
		);
		mkdirSync(join(directory, "node_modules"), { recursive: true });
		symlinkSync(store, join(directory, "node_modules", "better-auth"));
		const body =
			name === "app"
				? `${appTest}\nimport { expect, test } from "bun:test";\ntest("loads", () => expect(typeof version).toBe("string"));\n`
				: 'import { expect, test } from "bun:test";\ntest("plain", () => expect(1).toBe(1));\n';
		write(join(directory, "tests", "a.test.ts"), body);
		write(join(directory, "extra", "b.test.ts"), body);
	}
	return { root, store, packages: ["packages/app", "packages/lib"] };
}

const fakeInstaller =
	(version: string, integrity = integrityOf(version)): Installer =>
	async (directory) => ({
		root: fakeBetterAuth(join(directory, "node_modules", "better-auth"), version),
		lockText: lockLine(version, integrity),
	});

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
		};
	};
}

const ENV = { ...process.env, ROLEBOOK_POSTGRES_TEST_URL: "postgresql://fixture/none" };
const quiet = () => {};

describe("version resolution", () => {
	test("reads the lockfile pin and the peer floor", () => {
		expect(lockedVersion(lockLine("1.7.29"))).toBe("1.7.29");
		expect(() => lockedVersion("{}")).toThrow(/no better-auth package entry/);
		expect(peerFloor(">=1.7.14 <1.8")).toBe("1.7.14");
		expect(peerFloor(">=1.7.14")).toBe("1.7.14");
		expect(() => peerFloor("^1.7.14")).toThrow(/lower bound/);
	});

	test("the committed peer range and lockfile resolve floor and pinned", async () => {
		const root = join(import.meta.dir, "..");
		const range = declaredPeerRange(root, ["packages/better-auth"]);
		expect(range).toBe(">=1.7.14 <1.8");
		const pinned = lockedVersion(readFileSync(join(root, "bun.lock"), "utf8"));
		const packument: Packument = {
			"dist-tags": {},
			versions: {
				"1.7.14": { dist: { integrity: "sha512-a" } },
				[pinned]: { dist: { integrity: "sha512-b" } },
			},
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
		expect(resolveSpec("canary", PACKUMENT, CONTEXT)).toMatchObject({
			version: "0.9.0-canary.1",
			belowFloor: true,
		});
		expect(() => resolveSpec("next", PACKUMENT, CONTEXT)).toThrow(/dist-tag "next" does not exist/);
		expect(() => resolveSpec("^1.2.0", PACKUMENT, CONTEXT)).toThrow(/ranges are refused/);
		expect(() => resolveSpec("1.9.9", PACKUMENT, CONTEXT)).toThrow(/is not published/);
		expect(() => resolveSpec("odd", PACKUMENT, CONTEXT)).toThrow(/no published integrity/);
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

	test("labels carry the exact version, advisory status and range position", () => {
		const [floor, next, canary, latest] = parseLanes(
			["floor", "next=beta", "canary", "latest=1.2.0"],
			{
				advisory: ["canary"],
				prerelease: ["next"],
			},
		);
		const entry = (lane: Lane | undefined) => {
			if (lane === undefined) throw new Error("missing lane");
			return matrixEntry(lane, resolveSpec(lane.spec, PACKUMENT, CONTEXT));
		};
		expect(entry(floor).label).toBe("floor → 1.0.0");
		expect(entry(latest).label).toBe("latest → 1.2.0");
		expect(entry(next)).toMatchObject({
			version: "2.0.0-beta.1",
			label: "next (beta) → 2.0.0-beta.1; outside peer range >=1.0.0 <2",
			inPeerRange: false,
		});
		expect(entry(canary)).toMatchObject({
			advisory: true,
			expectedIncompatible: true,
			label: "canary → 0.9.0-canary.1; advisory; below floor 1.0.0, expected incompatible",
		});
		const [stable] = parseLanes(["next=latest"], { prerelease: ["next"] });
		expect(() => entry(stable)).toThrow(/must resolve to a prerelease/);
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
	};

	test("adds the probe to bun test and --listFiles to tsc, following bun run", () => {
		expect(expandScript(scripts, "test", "/probe.ts")).toEqual([
			{
				kind: "test",
				script: "test",
				argv: ["bun", "test", "--preload", "/probe.ts", "tests", "journey"],
			},
			{
				kind: "test",
				script: "react",
				argv: ["bun", "test", "--preload", "/probe.ts", "--preload", "./cell.ts", "cell"],
			},
		]);
		expect(expandScript(scripts, "typecheck", "/probe.ts")).toEqual([
			{
				kind: "tsc",
				script: "typecheck",
				argv: ["tsc", "-p", "tsconfig.json", "--noEmit", "--listFiles"],
			},
		]);
	});

	test("refuses what it cannot observe", () => {
		expect(() => expandScript(scripts, "missing", "/p")).toThrow(/is not defined/);
		expect(() => expandScript(scripts, "loop", "/p")).toThrow(/calls itself/);
		expect(() => expandScript(scripts, "shell", "/p")).toThrow(/shell syntax/);
		expect(() => expandScript(scripts, "other", "/p")).toThrow(/does not interpret/);
	});
});

describe("load verification", () => {
	test("finds Better Auth package roots by manifest name, wherever they are installed", () => {
		const base = realpathSync(mkdtempSync(join(tmpdir(), "rolebook-ba-roots-")));
		const linked = fakeBetterAuth(join(base, "node_modules", "better-auth"), "1.2.0");
		write(join(linked, "dist", "package.json"), '{"type":"module"}');
		const loose = fakeBetterAuth(join(base, "copies", "anywhere"), "1.0.0");
		write(
			join(base, "node_modules", "@better-auth", "core", "package.json"),
			'{"name":"@better-auth/core"}',
		);
		const names = new Map<string, string | null>();
		expect(betterAuthRoot(join(linked, "dist", "esm", "index.mjs"), names)).toBe(linked);
		expect(betterAuthRoot(join(linked, "dist", "other.mjs"), names)).toBe(linked);
		expect(betterAuthRoot(join(loose, "index.js"))).toBe(loose);
		expect(
			betterAuthRoot(join(base, "node_modules", "@better-auth", "core", "x.js"), names),
		).toBeUndefined();
		expect(betterAuthRoot("/no-such-root-anywhere/x.js")).toBeUndefined();
		expect(
			rootsFromListFiles(
				`${linked}/a.d.ts\n${linked}/dist/b.d.ts\nsrc/x.ts(1,1): error\n${base}/lib.d.ts\n`,
			),
		).toEqual([linked]);
	});

	test("accepts only the requested root at the requested version", () => {
		const base = mkdtempSync(join(tmpdir(), "rolebook-ba-load-"));
		const wanted = fakeBetterAuth(join(base, "wanted"), "1.2.0");
		const other = fakeBetterAuth(join(base, "other"), "1.0.0");
		const expected = { root: wanted, version: "1.2.0" };
		expect(loadMismatches([{ root: wanted, version: "1.2.0" }], expected)).toEqual([]);
		expect(loadMismatches([{ root: other, version: "1.0.0" }], expected)).toHaveLength(2);
		const gone = loadMismatches([{ root: join(base, "gone"), version: undefined }], expected);
		expect(gone.join("\n")).toContain("(unknown version)");
		expect(versionAt(join(base, "gone"))).toBeUndefined();
		expect(takeProbeReports(join(base, "no-reports"))).toEqual([]);
		expect(reportFileName(42)).toMatch(/^42-[0-9a-f-]{36}\.json$/);
	});

	test("tsc file lists are captured without being echoed", async () => {
		expect(isListFiles(["tsc", "-p", "x", "--listFiles"])).toBe(true);
		expect(isListFiles(["bun", "test"])).toBe(false);
		const result = await streamingRunner(isListFiles)(
			["sh", "-c", "echo /listed/file.d.ts; echo diagnostic >&2", "--listFiles"],
			{ cwd: tmpdir(), env: { PATH: process.env.PATH } },
		);
		expect(result).toEqual({
			exitCode: 0,
			stdout: "/listed/file.d.ts\n",
			stderr: "diagnostic\n",
		});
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
	});

	test("the installed tarball's integrity comes from the isolated lockfile", () => {
		expect(lockedIntegrity(lockLine("1.2.0"), "1.2.0")).toBe(integrityOf("1.2.0"));
		expect(() => lockedIntegrity(lockLine("1.2.0"), "1.3.0")).toThrow(/no integrity/);
	});
});

describe("workspace links", () => {
	test("refuse a workspace that is not in its installed state", () => {
		const { root, store } = workspace();
		expect(workspaceLinks(root, ["packages/app"], PINNED)[0]?.target).toBe(store);
		expect(() => workspaceLinks(root, ["packages/app"], "1.2.0")).toThrow(/not the locked 1.2.0/);
		expect(() => workspaceLinks(root, ["packages/none"], PINNED)).toThrow(/run bun ci first/);
		mkdirSync(join(root, "packages", "copy", "node_modules", "better-auth"), { recursive: true });
		expect(() => workspaceLinks(root, ["packages/copy"], PINNED)).toThrow(/is not a link/);
	});

	test("restore reports a link it cannot put back", () => {
		const base = mkdtempSync(join(tmpdir(), "rolebook-ba-restore-"));
		const problems = restoreLinks([
			{ path: join(base, "missing", "dir", "better-auth"), target: base },
		]);
		expect(problems).toHaveLength(1);
	});
});

describe("isolated install", () => {
	test("installs one exact version outside the workspace and returns its lockfile", async () => {
		const directory = mkdtempSync(join(tmpdir(), "rolebook-ba-install-"));
		const calls: string[][] = [];
		const runner: Runner = async (argv, options) => {
			calls.push([...argv]);
			writeFileSync(join(options.cwd, "bun.lock"), lockLine("1.2.0"));
			return { exitCode: 0, stdout: "", stderr: "" };
		};
		const installed = await bunInstaller(directory, "1.2.0", runner);
		expect(installed.root).toBe(join(directory, "node_modules", "better-auth"));
		expect(lockedIntegrity(installed.lockText, "1.2.0")).toBe(integrityOf("1.2.0"));
		expect(JSON.parse(readFileSync(join(directory, "package.json"), "utf8")).dependencies).toEqual({
			"better-auth": "1.2.0",
		});
		expect(calls[0]?.slice(0, 2)).toEqual(["bun", "install"]);
		const failing: Runner = async () => ({ exitCode: 1, stdout: "", stderr: "" });
		await expect(bunInstaller(directory, "1.2.0", failing)).rejects.toThrow(/failed \(exit 1\)/);
	});
});

describe("compatibility runs", () => {
	test("a missing PostgreSQL URL fails before anything is installed", async () => {
		const { root } = workspace();
		await expect(
			runCompat({ root, spec: "latest", env: { PATH: process.env.PATH }, log: quiet }),
		).rejects.toThrow(/ROLEBOOK_POSTGRES_TEST_URL is not set/);
	});

	test("runs every step against the requested version, proves it, and restores the links", async () => {
		const { root, store, packages } = workspace();
		const lines: string[] = [];
		let swappedTo: string | undefined;
		const result = await runCompat({
			root,
			spec: "latest",
			lane: "latest",
			packages,
			mustLoadAtRuntime: ["packages/app"],
			env: ENV,
			fetchImpl: fetchOk,
			installer: fakeInstaller("1.2.0"),
			runner: runnerWith((cwd) => join(cwd, "node_modules", "better-auth")),
			log: (line) => lines.push(line),
			onSwapped: () => {
				swappedTo = readlinkSync(join(root, "packages/app/node_modules/better-auth"));
			},
		});
		expect(lines[0]).toContain('"latest" resolved to 1.2.0');
		expect(swappedTo).toBe(result.installed);
		expect(result.ok).toBe(true);
		expect(result.problems).toEqual([]);
		expect(result.steps.map((step) => [step.package, step.script, step.loaded])).toEqual([
			["packages/app", "typecheck", "types: 1.2.0"],
			["packages/app", "test", "runtime: 1.2.0"],
			["packages/app", "extra", "runtime: 1.2.0"],
			["packages/lib", "test", "no better-auth module loaded at runtime"],
		]);
		expect(result.steps[1]).toMatchObject({ exitCode: 0, pass: 1, fail: 0 });
		for (const pkg of packages)
			expect(readlinkSync(join(root, pkg, "node_modules", "better-auth"))).toBe(store);
		expect(existsSync(dirname(dirname(result.installed)))).toBe(false);
		const summary = summaryMarkdown(result);
		expect(summary).toContain("### Better Auth 1.2.0 (lane latest): PASS");
		expect(summary).toContain("| packages/app | test | 0 | 1 | 0 | ✓ runtime: 1.2.0 |");
	});

	test("a test that loads the pinned copy fails the run even though it passes", async () => {
		const { root, store } = workspace();
		const bypass = `import { version } from ${JSON.stringify(join(store, "index.js"))};`;
		write(
			join(root, "packages/app/tests/a.test.ts"),
			`${bypass}\nimport { expect, test } from "bun:test";\ntest("loads", () => expect(version).toBe("1.0.0"));\n`,
		);
		const workDir = mkdtempSync(join(tmpdir(), "rolebook-ba-keep-"));
		const result = await runCompat({
			root,
			spec: "1.2.0",
			packages: ["packages/app"],
			scripts: ["test"],
			workDir,
			env: ENV,
			fetchImpl: fetchOk,
			installer: fakeInstaller("1.2.0"),
			runner: runnerWith(() => undefined),
			log: quiet,
		});
		expect(result.ok).toBe(false);
		expect(result.steps[0]).toMatchObject({ exitCode: 0, pass: 1 });
		expect(result.steps[0]?.loadProblems.join("\n")).toContain("not 1.2.0");
		expect(readlinkSync(join(root, "packages/app", "node_modules", "better-auth"))).toBe(store);
		expect(existsSync(workDir)).toBe(true);
		expect(summaryMarkdown(result)).toContain("FAIL");
	});

	test("unverifiable steps fail: no probe report, no runtime load, no type declarations", async () => {
		const { root } = workspace("const version = 'none';");
		const real = streamingRunner(() => false);
		const runner: Runner = async (argv, options) => {
			if (argv[0] === "tsc") return { exitCode: 0, stdout: "", stderr: "" };
			if (argv.includes("extra")) return { exitCode: 0, stdout: "", stderr: "" };
			return real(argv, options);
		};
		const result = await runCompat({
			root,
			spec: "latest",
			packages: ["packages/app"],
			mustLoadAtRuntime: ["packages/app"],
			env: ENV,
			fetchImpl: fetchOk,
			installer: fakeInstaller("1.2.0"),
			runner,
			log: quiet,
		});
		expect(result.ok).toBe(false);
		expect(result.steps.map((step) => step.loaded)).toEqual([
			"unverified",
			"no better-auth module loaded at runtime",
			"unverified",
		]);
		expect(result.steps[2]?.loadProblems[0]).toContain("expected one probe report");
		expect(result.problems[0]).toContain("runtime version is unverified");
		expect(summaryMarkdown(result)).toContain("✗ packages/app: no bun test process");
	});

	test("an install of the wrong version or with the wrong integrity is refused before any swap", async () => {
		const { root, store } = workspace();
		const link = join(root, "packages/app/node_modules/better-auth");
		const base = {
			root,
			spec: "latest",
			packages: ["packages/app"],
			env: ENV,
			fetchImpl: fetchOk,
			log: quiet,
		};
		await expect(runCompat({ ...base, installer: fakeInstaller("1.0.0") })).rejects.toThrow(
			/holds better-auth 1.0.0, not 1.2.0/,
		);
		await expect(
			runCompat({ ...base, installer: fakeInstaller("1.2.0", "sha512-forged") }),
		).rejects.toThrow(/registry published/);
		expect(readlinkSync(link)).toBe(store);
		expect(lstatSync(link).isSymbolicLink()).toBe(true);
	});

	test("a step that edits a committed manifest fails the run, and the links still come back", async () => {
		const { root, store } = workspace();
		const manifest = join(root, "packages/app/package.json");
		const runner: Runner = async (argv) => {
			if (argv[0] === "tsc") writeFileSync(manifest, `${readFileSync(manifest, "utf8")}\n`);
			return { exitCode: 1, stdout: "", stderr: " 0 pass\n 1 fail\n" };
		};
		let restoreEarly: (() => string[]) | undefined;
		const result = await runCompat({
			root,
			spec: "latest",
			packages: ["packages/app"],
			scripts: ["typecheck"],
			env: ENV,
			fetchImpl: fetchOk,
			installer: fakeInstaller("1.2.0"),
			runner,
			log: quiet,
			onSwapped: (restore) => {
				restoreEarly = restore;
			},
		});
		expect(restoreEarly?.()).toEqual([]);
		expect(result.ok).toBe(false);
		expect(result.restored).toBe(false);
		expect(result.restoreProblems[0]).toContain("changed during the run");
		expect(readlinkSync(join(root, "packages/app/node_modules/better-auth"))).toBe(store);
	});
});

describe("run arguments and summary", () => {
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
					loadProblems: [],
				},
			],
			restored: false,
			restoreProblems: ["link"],
			problems: [],
			ok: false,
		};
		const summary = summaryMarkdown(result);
		expect(summary).toContain("### Better Auth 0.9.0-canary.1: FAIL (advisory)");
		expect(summary).toContain("below the floor 1.0.0, expected incompatible");
		expect(summary).toContain("Advisory lane");
		expect(summary).toContain("Workspace restored: NO: link");
		expect(summary).toContain("| packages/app | test | 1 | - | - |");
		expect(summary).toContain("… and 2 more");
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
				strategy?: { "fail-fast"?: boolean; matrix?: string };
				"continue-on-error"?: string;
				env?: Record<string, string>;
				services?: Record<string, { image?: string }>;
				steps: Array<{ run?: string; env?: Record<string, string> }>;
			}
		>;
	};

	test("runs on a schedule or by hand only, outside the pull request gate", () => {
		expect(Object.keys(workflow.on).sort()).toEqual(["schedule", "workflow_dispatch"]);
		const ci = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
		expect(ci).not.toContain("better-auth-compat");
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
		expect(workflow.jobs.resolve?.steps.find((step) => step.env?.NEXT_SPEC)?.env?.NEXT_SPEC).toBe(
			gha("vars.BETTER_AUTH_COMPAT_NEXT || 'beta'"),
		);
		const compat = workflow.jobs.compat;
		expect(compat?.strategy?.["fail-fast"]).toBe(false);
		expect(compat?.strategy?.matrix).toBe(gha("fromJSON(needs.resolve.outputs.matrix)"));
		expect(compat?.["continue-on-error"]).toBe(gha("matrix.advisory"));
		expect(compat?.env?.ROLEBOOK_REQUIRE_POSTGRES).toBe("1");
		expect(compat?.services?.postgres?.image).toMatch(/^postgres:18-alpine@sha256:[0-9a-f]{64}$/);
		const runs = compat?.steps.map((step) => step.run ?? "").join("\n") ?? "";
		expect(runs).toContain("ROLEBOOK_POSTGRES_TEST_URL=");
		expect(runs).toContain("provision-postgres.sh");
		expect(runs).toContain('better-auth-compat-cli.ts "$@"');
	});
});
