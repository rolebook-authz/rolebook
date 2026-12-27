import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readReport } from "../.github/scripts/docker-verification";
import {
	assertIsolated,
	inspectSurroundings,
	isolationFaults,
	type Surroundings,
} from "../scripts/release/published/container/isolation";
import { assertNpm, installFailure } from "../scripts/release/published/container/npm";
import { type ChildResult, runChild } from "../scripts/release/published/container/process";
import { SLSA_PROVENANCE } from "../scripts/release/published/container/provenance";
import {
	assertNode,
	CheckError,
	readRequest,
	runTask,
	type Target,
} from "../scripts/release/published/container/task";
import {
	planTree,
	readTree,
	requireLocations,
	type TreeBuilder,
} from "../scripts/release/published/container/tree";
import {
	Docker,
	type Execute,
	readTaskResult,
	runArguments,
} from "../scripts/release/published/docker";
import {
	checkDecisions,
	checkInstalled,
	checkLock,
	checkQuickstart,
	checkRecord,
	checkRoots,
	externalPins,
	parseArguments,
	parseInventory,
	quickstartExample,
	rootExports,
	rootsDependencies,
	tarballUrl,
} from "../scripts/release/published/plan";
import { aggregate, REASONS, type Reason } from "../scripts/release/published/reasons";
import { type Network, readLatest, readNpmTarball } from "../scripts/release/published/registry";
import { type Host, verifyPublished } from "../scripts/release/published/run";
import {
	githubRecords,
	respondFrom,
	runSdkStage,
	VERSION,
} from "./published-consumers/fake-sdk-release";

const root = join(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const readme = read("README.md");
const runtimes = read(".github/ci/runtimes.json");
const matrix = read(".github/ci/package-consumers.json");
const inventoryText = read(".github/ci/release-inventory.json");

const temporary: string[] = [];
function directory(): string {
	const path = realpathSync(mkdtempSync(join(tmpdir(), "rolebook-published-test-")));
	temporary.push(path);
	return path;
}
afterEach(() => {
	for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true });
});

const done = (stdout = "", change: Partial<ChildResult> = {}): ChildResult => ({
	status: 0,
	signal: null,
	stdout,
	stderr: "",
	timedOut: false,
	truncated: false,
	...change,
});
const integrityOf = (text: string) =>
	`sha512-${createHash("sha512").update(text).digest("base64")}`;
const record = (name: string, version: string) => ({
	name,
	version,
	repository: { url: "git+https://github.com/rolebook-authz/rolebook.git" },
	dist: {
		tarball: tarballUrl(name, version),
		integrity: integrityOf(name),
		attestations: { provenance: { predicateType: SLSA_PROVENANCE } },
	},
});

describe("published check inputs", () => {
	test("takes the npm selection without an SDK version", () => {
		expect(parseArguments(["--only", "npm"])).toEqual({ ecosystem: "npm" });
		expect(parseArguments(["--", "--only", "npm"])).toEqual({ ecosystem: "npm" });
		for (const argv of [
			[],
			["--only"],
			["npm"],
			["--only", "npm", "--only", "npm"],
			["--only", "npm", "--sdk-version", "0.1.0"],
		])
			expect(() => parseArguments(argv)).toThrow("INVALID_USAGE");
	});

	test("takes every recorded release and explains each exclusion", () => {
		const { published, excluded } = parseInventory(inventoryText);
		const packages: { name: string; latestPublished: string | null }[] =
			JSON.parse(inventoryText).packages;
		expect(published).toEqual(
			packages.flatMap(({ name, latestPublished }) =>
				latestPublished ? [{ name, version: latestPublished }] : [],
			),
		);
		expect(published.length + excluded.length).toBe(packages.length);
		expect(excluded.every(({ reason }) => reason === "no recorded release")).toBe(true);
		// Every published root has a declared runtime value, so none can be skipped silently.
		expect(rootExports(published, matrix)).toHaveLength(published.length);
	});

	test("refuses an empty, duplicated, unscoped or malformed inventory", () => {
		const change = (edit: (inventory: any) => void) => {
			const copy = JSON.parse(inventoryText);
			edit(copy);
			return () => parseInventory(JSON.stringify(copy));
		};
		for (const broken of [
			() => parseInventory("{"),
			() => parseInventory("null"),
			change((copy) => {
				copy.packages = [];
			}),
			change((copy) => copy.packages.push(copy.packages[0])),
			change((copy) => {
				copy.packages[1].name = "rolebook";
			}),
			change((copy) => {
				copy.packages[1].latestPublished = "^1.0.0";
			}),
			change((copy) => {
				delete copy.packages[1].latestPublished;
			}),
			change((copy) => {
				copy.packages[0].latestPublished = null;
			}),
			change((copy) => {
				copy.registry = "https://registry.example.com";
			}),
			change((copy) => {
				copy.repository = "https://github.com/example/rolebook";
			}),
		])
			expect(broken).toThrow("INVENTORY_INVALID");
	});

	test("takes the README example unchanged, and refuses a missing or ambiguous one", () => {
		const example = quickstartExample(readme);
		expect(readme).toContain(`\`\`\`ts\n${example}\`\`\``);
		const fence = `\`\`\`ts\n${example}\`\`\`\n`;
		for (const broken of [
			"",
			readme.replace("## Quick start", "## Start"),
			readme.replace(fence, ""),
			readme.replace(fence, fence + fence),
			`${readme}\n## Quick start\n\n${fence}`,
			readme.replace('from "@rolebook/core"', 'from "rolebook"'),
		])
			expect(() => quickstartExample(broken)).toThrow("README_EXAMPLE_INVALID");
	});

	test("uses exact peer pins and refuses a conflicting, missing or incompatible one", () => {
		const pins = externalPins(runtimes, matrix);
		expect([...pins.values()].every((version) => /^\d+\.\d+\.\d+$/.test(version))).toBe(true);
		const conflict = JSON.stringify({ externalDependencies: { x: { react: "1.0.0" } } });
		expect(() => externalPins(conflict, matrix)).toThrow("PIN_INVALID");
		expect(() => externalPins("{}", '{"externalPeers":{"pg":"^8.0.0"}}')).toThrow("PIN_INVALID");

		const published = [{ name: "@rolebook/core", version: "1.3.0" }];
		const plan = (peerDependencies: Record<string, string>, optional: string[] = []) =>
			rootsDependencies(
				published,
				new Map([
					[
						"@rolebook/core",
						{
							peerDependencies,
							peerDependenciesMeta: Object.fromEntries(
								optional.map((peer) => [peer, { optional: true }]),
							),
						},
					],
				]),
				'{"externalDependencies":{"@rolebook/core":{"nanostores":"1.5.5"}}}',
				new Map([["pg", "8.23.1"]]),
			);
		expect(plan({ pg: "^8.0.0", hono: "^4.0.0" }, ["hono"])).toEqual({
			"@rolebook/core": "1.3.0",
			nanostores: "1.5.5",
			pg: "8.23.1",
		});
		expect(() => plan({ pg: "^9.0.0" })).toThrow("PIN_INVALID");
		expect(() => plan({ hono: "^4.0.0" })).toThrow("PIN_INVALID");
		expect(() => rootExports(published, '{"exports":{}}')).toThrow("ROOT_EXPORT_UNDECLARED");
	});

	test("plans the AI packages with one exact version of each framework, once they are released", () => {
		const inventory = JSON.parse(inventoryText);
		const names = ["ai", "vercel-ai-sdk", "tanstack-ai", "mcp"];
		for (const entry of inventory.packages)
			if (names.includes(entry.name.slice("@rolebook/".length))) entry.latestPublished = "1.0.0";
		const { published } = parseInventory(JSON.stringify(inventory));
		const manifests = new Map(
			inventory.packages.map(({ name, directory }: { name: string; directory: string }) => [
				name,
				JSON.parse(read(join(directory, "package.json"))),
			]),
		);
		const dependencies = rootsDependencies(
			published,
			manifests as Map<string, any>,
			runtimes,
			externalPins(runtimes, matrix),
		);
		expect(dependencies).toMatchObject({
			"@rolebook/ai": "1.0.0",
			"@rolebook/mcp": "1.0.0",
			"@rolebook/tanstack-ai": "1.0.0",
			"@rolebook/vercel-ai-sdk": "1.0.0",
			"@tanstack/ai": "1.16.0",
			ai: "7.1.20",
			zod: "4.6.7",
		});
		expect(Object.values(dependencies).every((version) => /^\d+\.\d+\.\d+$/.test(version))).toBe(
			true,
		);
		const roots = new Map(rootExports(published, matrix).map(({ name, value }) => [name, value]));
		expect(names.map((name) => roots.get(`@rolebook/${name}`))).toEqual([
			"createToolSession",
			"guardTools",
			"guardTanStackTools",
			"guardMcpHandlers",
		]);
	});

	test("refuses registry drift from the recorded release", () => {
		const recorded = { name: "@rolebook/core", version: "1.3.0" };
		const good = record(recorded.name, recorded.version);
		expect(checkRecord(recorded, good)).toEqual({
			...recorded,
			integrity: good.dist.integrity,
		});
		for (const broken of [
			null,
			{ ...good, name: "rolebook" },
			{ ...good, version: "1.4.0" },
			{ ...good, repository: { url: "git+https://github.com/example/rolebook.git" } },
			{ ...good, dist: undefined },
			...[
				{ tarball: "https://registry.example.com/@rolebook/core/-/core-1.3.0.tgz" },
				{ tarball: tarballUrl(recorded.name, "1.2.0") },
				{ integrity: "sha1-AAAA" },
				{ integrity: `${good.dist.integrity} ${good.dist.integrity}` },
				{ attestations: undefined },
			].map((dist) => ({ ...good, dist: { ...good.dist, ...dist } })),
		])
			expect(() => checkRecord(recorded, broken as any)).toThrow("REGISTRY_RECORD_MISMATCH");
	});

	test("orders exit codes by seriousness", () => {
		expect(aggregate([])).toBe(0);
		expect(aggregate([0, 3])).toBe(3);
		expect(aggregate([3, 0, 2])).toBe(2);
		expect(aggregate([2, 3, 1, 0])).toBe(1);
	});
});

describe("registry reads", () => {
	function network(...responses: (Response | Error)[]) {
		const requests: { url: string; init: RequestInit }[] = [];
		const waits: number[] = [];
		const value: Network = {
			signal: new AbortController().signal,
			fetch: async (url, init) => {
				requests.push({ url, init });
				const next = responses.shift();
				if (!next) throw new Error("Unexpected request");
				if (next instanceof Error) throw next;
				return next;
			},
			delay: async (ms) => waits.push(ms),
		};
		return { value, requests, waits };
	}
	const latest = (...responses: (Response | Error)[]) => {
		const host = network(...responses);
		return { ...host, result: readLatest("@rolebook/core", host.value) };
	};

	test("reads the fixed origin without credentials or redirects", async () => {
		const { result, requests } = latest(Response.json({ name: "@rolebook/core" }));
		expect(await result).toEqual({ name: "@rolebook/core" });
		expect(requests[0]?.url).toBe("https://registry.npmjs.org/%40rolebook%2Fcore/latest");
		expect(requests[0]?.init).toMatchObject({ redirect: "manual", credentials: "omit" });
		expect(requests[0]?.init.headers).toBeUndefined();
	});

	test("refuses a redirect, a missing package, bad JSON and an oversized body at once", async () => {
		for (const [response, reason] of [
			[
				new Response(null, { status: 302, headers: { location: "https://example.com/" } }),
				"REGISTRY_REFUSED",
			],
			[new Response(null, { status: 403 }), "REGISTRY_REFUSED"],
			[new Response(null, { status: 404 }), "REGISTRY_NOT_FOUND"],
			[new Response("{"), "REGISTRY_RECORD_MISMATCH"],
			[new Response(new Uint8Array(1024 * 1024 + 1)), "REGISTRY_REFUSED"],
			[new Error("certificate has expired"), "REGISTRY_REFUSED"],
		] as const) {
			const { result, waits } = latest(response);
			await expect(result).rejects.toMatchObject({ reason, subject: "@rolebook/core" });
			expect(waits).toEqual([]);
		}
	});

	test("retries transient faults twice and then stays inconclusive", async () => {
		const reset = () => Object.assign(new Error("reset"), { code: "ECONNRESET" });
		const recovered = latest(new Response(null, { status: 503 }), reset(), Response.json({}));
		expect(await recovered.result).toEqual({});
		expect(recovered.waits).toEqual([1000, 2000]);
		const down = latest(new Response(null, { status: 429 }), reset(), reset());
		await expect(down.result).rejects.toMatchObject({ reason: "REGISTRY_UNAVAILABLE" });
		expect(REASONS.REGISTRY_UNAVAILABLE).toBe(2);
	});

	test("checks the bytes of the npm tool against the pin", async () => {
		const tool = { version: "11.17.0", integrity: integrityOf("npm") };
		const good = network(new Response("npm"));
		expect((await readNpmTarball(tool, good.value)).toString()).toBe("npm");
		expect(good.requests[0]?.url).toBe("https://registry.npmjs.org/npm/-/npm-11.17.0.tgz");
		await expect(readNpmTarball(tool, network(new Response("other")).value)).rejects.toThrow(
			"TOOL_INTEGRITY_MISMATCH",
		);
	});
});

describe("published install", () => {
	const core: Target = {
		name: "@rolebook/core",
		version: "1.3.0",
		integrity: integrityOf("@rolebook/core"),
	};
	const dependencies = { "@rolebook/core": "1.3.0", pg: "8.23.1" };
	const locked = (name: string, version: string) => ({
		version,
		resolved: tarballUrl(name, version),
		integrity: integrityOf(name),
	});
	const lock = (packages: Record<string, unknown> = {}, change: Record<string, unknown> = {}) =>
		JSON.stringify({
			lockfileVersion: 3,
			packages: {
				"": { dependencies },
				"node_modules/@rolebook/core": locked("@rolebook/core", "1.3.0"),
				"node_modules/pg": locked("pg", "8.23.1"),
				...packages,
			},
			...change,
		});

	test("accepts registry packages under their own names, nested ones included", () => {
		checkLock(lock(), dependencies, [core]);
		checkLock(
			lock({ "node_modules/pg/node_modules/@types/node": locked("@types/node", "26.0.0") }),
			dependencies,
			[core],
		);
	});

	test("refuses links, aliases, other origins, bad paths and unrequested packages", () => {
		const pg = locked("pg", "8.23.1");
		for (const packages of [
			{ "node_modules/pg": { ...pg, link: true } },
			{ "node_modules/pg": { ...pg, inBundle: true } },
			{ "node_modules/pg": { ...pg, name: "other" } },
			{ "node_modules/pg": { ...pg, resolved: "https://registry.example.com/pg/-/pg-8.23.1.tgz" } },
			{ "node_modules/pg": { ...pg, resolved: "file:../pg.tgz" } },
			{ "node_modules/pg": { ...pg, resolved: tarballUrl("other", "8.23.1") } },
			{ "node_modules/pg": { ...pg, integrity: undefined } },
			{ "node_modules/pg": { ...pg, integrity: "sha1-AAAA" } },
			{ "node_modules/pg": locked("pg", "8.23.0") },
			{ "node_modules/pg": undefined },
			{ "node_modules/@rolebook/core": undefined },
			{ "node_modules/@rolebook/sharing": locked("@rolebook/sharing", "2.1.0") },
			{ "node_modules/pg/node_modules/@rolebook/core": locked("@rolebook/core", "1.3.0") },
			{ "../outside": pg },
			{ "node_modules/../pg": pg },
			{ "packages/core": { version: "1.3.0" } },
			{ "": { dependencies: { ...dependencies, extra: "1.0.0" } } },
			{ "": { dependencies: { ...dependencies, pg: "^8.23.1" } } },
		])
			expect(() => checkLock(lock(packages), dependencies, [core])).toThrow("LOCK_INVALID");
		expect(() => checkLock("{", dependencies, [core])).toThrow("LOCK_INVALID");
		expect(() => checkLock(lock({}, { lockfileVersion: 1 }), dependencies, [core])).toThrow(
			"LOCK_INVALID",
		);
	});

	test("refuses the unrelated unscoped rolebook package at every depth", () => {
		for (const path of ["node_modules/rolebook", "node_modules/pg/node_modules/rolebook"]) {
			const text = lock({ [path]: locked("rolebook", "1.0.0") });
			expect(() => checkLock(text, dependencies, [core])).toThrow("LOCK_INVALID");
		}
	});

	test("refuses a locked release that differs from the registry's", () => {
		for (const change of [{ integrity: integrityOf("other") }, { version: "1.2.0" }])
			expect(() => checkLock(lock(), dependencies, [{ ...core, ...change }])).toThrow(
				"INTEGRITY_MISMATCH",
			);
	});

	test("classifies failed installs without hiding a peer conflict", () => {
		const failed = (code: string) =>
			installFailure(done(JSON.stringify({ error: { code } }), { status: 1 }));
		expect(installFailure(done())).toBeUndefined();
		for (const [code, reason, exit] of [
			["ERESOLVE", "PEER_CONFLICT", 1],
			["EINTEGRITY", "INTEGRITY_MISMATCH", 1],
			["ENOTCACHED", "CACHE_INCOMPLETE", 1],
			["E404", "INSTALL_FAILED", 1],
			["E502", "REGISTRY_UNAVAILABLE", 2],
			["ENOTFOUND", "REGISTRY_UNAVAILABLE", 2],
		] as const) {
			expect(failed(code)).toBe(reason);
			expect(REASONS[reason]).toBe(exit);
		}
		expect(installFailure(done("not JSON", { status: 1 }))).toBe("INSTALL_FAILED");
		expect(installFailure(done("", { status: null, timedOut: true }))).toBe("STAGE_TIMEOUT");
		expect(installFailure(done("", { truncated: true }))).toBe("INSTALL_FAILED");
	});

	test("requires the installed tree to be the locked one, inside the consumer", () => {
		const packages: Record<string, { version?: string; optional?: boolean }> = {
			"": {},
			"node_modules/@rolebook/core": { version: "1.3.0" },
			"node_modules/pg": { version: "8.23.1" },
			"node_modules/pg/node_modules/split2": { version: "4.2.0" },
			"node_modules/other-platform": { version: "1.0.0", optional: true },
		};
		const install = (change: (path: string) => void = () => {}) => {
			const path = directory();
			for (const [location, { version, optional }] of Object.entries(packages)) {
				if (!location || optional) continue;
				mkdirSync(join(path, location, "dist"), { recursive: true });
				const name = location.slice(location.lastIndexOf("node_modules/") + 13);
				writeFileSync(join(path, location, "package.json"), JSON.stringify({ name, version }));
			}
			change(path);
			return () => readTree(path, packages);
		};
		expect(install()().sort()).toEqual([
			"node_modules/@rolebook/core",
			"node_modules/pg",
			"node_modules/pg/node_modules/split2",
		]);
		const manifest = (value: object) => (path: string) =>
			writeFileSync(join(path, "node_modules/pg/package.json"), JSON.stringify(value));
		for (const broken of [
			manifest({ name: "pg", version: "8.0.0" }),
			manifest({ name: "other", version: "8.23.1" }),
			manifest([]),
			(path: string) => writeFileSync(join(path, "node_modules/pg/package.json"), "{"),
			(path: string) => rmSync(join(path, "node_modules/pg/package.json")),
			(path: string) => mkdirSync(join(path, "node_modules/extra")),
			// Without a version, it matches the version that the lock does not have.
			(path: string) => {
				mkdirSync(join(path, "node_modules/extra"));
				writeFileSync(join(path, "node_modules/extra/package.json"), '{"name":"extra"}');
			},
			(path: string) => mkdirSync(join(path, "node_modules/@rolebook/extra")),
			(path: string) =>
				mkdirSync(join(path, "node_modules/@rolebook/core/node_modules/pg"), {
					recursive: true,
				}),
			(path: string) => symlinkSync(tmpdir(), join(path, "node_modules/linked")),
			(path: string) =>
				symlinkSync(join(root, "README.md"), join(path, "node_modules/pg/dist/README.md")),
		])
			expect(install(broken)).toThrow("INSTALL_TREE_INVALID");
	});

	describe("installed locations", () => {
		const packages = {
			"node_modules/pg": { version: "8.23.1" },
			"node_modules/pg/node_modules/split2": { version: "4.2.0" },
			"node_modules/split2": { version: "5.0.0" },
			"node_modules/native-here": { version: "1.0.0", optional: true },
			"node_modules/native-there": { version: "1.0.0", optional: true },
		};
		const all = Object.keys(packages);
		const acquired = all.filter((path) => path !== "node_modules/native-there");
		const without = (path: string) => acquired.filter((entry) => entry !== path);

		test("accepts optional omissions at acquisition and then fixes the whole set", () => {
			expect(checkInstalled(packages, acquired)).toEqual(acquired);
			expect(checkInstalled(packages, all)).toEqual(all);
			requireLocations(acquired.toReversed(), acquired);
		});

		test("refuses a missing required package, an extra one and malformed evidence", () => {
			for (const path of acquired.slice(0, 3))
				expect(() => checkInstalled(packages, without(path))).toThrow("INSTALL_TREE_INVALID");
			for (const broken of [
				undefined,
				null,
				acquired.length,
				{ length: 4 },
				[],
				[...acquired, acquired[0]],
				[...acquired, "node_modules/extra"],
				[...acquired, "node_modules/pg/node_modules/native-here"],
				[...acquired, "toString"],
				[...acquired, null],
				[...acquired, ["node_modules/native-there"]],
			])
				expect(() => checkInstalled(packages, broken)).toThrow("INSTALL_TREE_INVALID");
		});

		test("refuses another set of the same size, at any depth", () => {
			for (const [gone, instead] of [
				["node_modules/native-here", "node_modules/native-there"],
				["node_modules/split2", "node_modules/native-there"],
				["node_modules/pg/node_modules/split2", "node_modules/pg/node_modules/pg"],
				["node_modules/pg", "node_modules/pg/node_modules/split2"],
			] as const) {
				const other = [...without(gone), instead];
				expect(other).toHaveLength(acquired.length);
				expect(() => requireLocations(other, acquired)).toThrow("INSTALL_TREE_INVALID");
			}
			for (const broken of [
				undefined,
				acquired.length,
				without("node_modules/native-here"),
				all,
				[...acquired, acquired[0]],
				[...acquired, null],
			])
				expect(() => requireLocations(broken, acquired)).toThrow("INSTALL_TREE_INVALID");
			// Nothing was recorded, so nothing can match.
			expect(() => requireLocations(acquired, [])).toThrow("INSTALL_TREE_INVALID");
		});

		test("compares acquisition with npm's own plan, and calls a gap inconclusive", async () => {
			const planner = (nodes: { location: string; inert?: boolean }[]) =>
				class {
					async buildIdealTree() {
						return {
							inventory: new Set(
								nodes.map(({ location, inert = false }) => ({
									location,
									name: location.slice(location.lastIndexOf("/") + 1),
									inert,
								})),
							),
						};
					}
				} as TreeBuilder;
			const plan = (Arborist: TreeBuilder) =>
				planTree("/project", packages, Arborist, { cache: "", npm: "", registry: "" });
			const nodes = ["", ...all].map((location) => ({
				location,
				inert: location === "node_modules/native-there",
			}));
			const planned = await plan(planner(nodes));
			expect(planned).toEqual(acquired);
			requireLocations(acquired, planned, "INSTALL_INCOMPLETE");
			// npm hid a failure to unpack the package for this platform.
			expect(() =>
				requireLocations(without("node_modules/native-here"), planned, "INSTALL_INCOMPLETE"),
			).toThrow(new CheckError("INSTALL_INCOMPLETE", "native-here"));
			// A package that npm should have left out is extra, not missing.
			expect(() => requireLocations(all, planned, "INSTALL_INCOMPLETE")).toThrow(
				"INSTALL_TREE_INVALID",
			);
			const unlocked = [...nodes, { location: "node_modules/unlocked", inert: true }];
			await expect(plan(planner(unlocked))).rejects.toMatchObject({
				reason: "INSTALL_INCOMPLETE",
				subject: "unlocked",
			});
			expect(REASONS.INSTALL_INCOMPLETE).toBe(2);
		});
	});

	test("requires the pinned Node", () => {
		assertNode("24.22.2", "v24.22.2");
		expect(() => assertNode("24.22.2", "v24.24.0")).toThrow("TOOL_VERSION_MISMATCH");
	});
});

describe("first decision", () => {
	const fakeCore = (check: string) =>
		`export const definePolicy = (policy) => policy;
		export const trustedResource = (resource) => resource;
		export const createAuthorizer = () => ({ bind: () => ({ check: ${check} }) });`;
	/** Runs the consumer programs against a local stand-in, never against a published package. */
	async function consume(file: string, prepare: (path: string) => void) {
		const path = directory();
		cpSync(join(root, "scripts/release/published/consumer"), path, { recursive: true });
		writeFileSync(join(path, "quickstart.mts"), quickstartExample(readme));
		prepare(path);
		const result = await runChild(process.execPath, [file], {
			cwd: path,
			env: { PATH: process.env.PATH ?? "" },
			timeoutMs: 20_000,
			maxOutputBytes: 64 * 1024,
		});
		return { ...result, stdout: result.stdout.replaceAll(path, "/consumer") };
	}
	const install =
		(name: string, source: string, version = "1.3.0") =>
		(path: string) => {
			const target = join(path, "node_modules", name);
			mkdirSync(target, { recursive: true });
			writeFileSync(
				join(target, "package.json"),
				JSON.stringify({ name, version, type: "module", exports: "./index.js" }),
			);
			writeFileSync(join(target, "index.js"), source);
		};

	test("the README example and the separate program pass against this checkout's Core", async () => {
		const local = (path: string) => {
			const target = join(path, "node_modules/@rolebook/core");
			mkdirSync(target, { recursive: true });
			cpSync(join(root, "dist"), join(target, "dist"), { recursive: true });
			writeFileSync(join(target, "package.json"), read("package.json"));
		};
		const [quickstart, decisions] = await Promise.all([
			consume("quickstart.mts", local),
			consume("decisions.mjs", local),
		]);
		checkQuickstart(quickstart);
		checkDecisions(decisions);
	});

	test("detects wrong booleans for direct project grants even when both codes are correct", async () => {
		const source = `export const definePolicy = (policy) => policy;
		export const trustedResource = (resource) => resource;
		export const createAuthorizer = () => ({
			bind: ({ assignments: [{ scope }] }) => ({
				check({ permission }) {
					const read = permission === "project:read";
					const direct = scope.resource.type === "project" && scope.appliesTo === "self";
					return { allowed: direct ? !read : read, code: read ? "ALLOWED" : "NOT_GRANTED" };
				},
			}),
		});`;
		const prepare = install("@rolebook/core", source);
		checkQuickstart(await consume("quickstart.mts", prepare));
		const result = await consume("decisions.mjs", prepare);
		expect(result.status).toBe(0);
		expect(() => checkDecisions(result)).toThrow("DECISION_FAILED");
	});

	test("a Core that always allows, always denies or does not load fails both checks", async () => {
		const broken = [
			fakeCore('() => ({ allowed: true, code: "ALLOWED" })'),
			fakeCore('() => ({ allowed: false, code: "NOT_GRANTED" })'),
			"export const definePolicy = 1;",
		];
		await Promise.all(
			broken.map(async (source) => {
				const [quickstart, decisions] = await Promise.all([
					consume("quickstart.mts", install("@rolebook/core", source)),
					consume("decisions.mjs", install("@rolebook/core", source)),
				]);
				expect(() => checkQuickstart(quickstart)).toThrow("QUICKSTART_FAILED");
				expect(() => checkDecisions(decisions)).toThrow("DECISION_FAILED");
			}),
		);
	});

	test("requires the exact output, empty stderr, both booleans and the installed module", () => {
		const output = "ALLOWED\nNOT_GRANTED\n";
		checkQuickstart(done(output));
		for (const result of [
			undefined,
			done(output.trimEnd()),
			done(`${output}\n`),
			done("NOT_GRANTED\nALLOWED\n"),
			done(output, { stderr: "warning" }),
			done(output, { status: 1 }),
			done(output, { timedOut: true }),
		])
			expect(() => checkQuickstart(result)).toThrow("QUICKSTART_FAILED");

		const decisions = {
			read: { allowed: true, code: "ALLOWED" },
			edit: { allowed: false, code: "NOT_GRANTED" },
			module: "/consumer/node_modules/@rolebook/core/dist/index.js",
		};
		checkDecisions(done(JSON.stringify(decisions)));
		for (const change of [
			{ read: { allowed: "true", code: "ALLOWED" } },
			{ edit: { allowed: true, code: "NOT_GRANTED" } },
			{ edit: { allowed: false, code: "DENIED" } },
			{ module: "/checkout/dist/index.js" },
			{ module: "/consumer/node_modules/@rolebook/core-other/index.js" },
		])
			expect(() => checkDecisions(done(JSON.stringify({ ...decisions, ...change })))).toThrow(
				"DECISION_FAILED",
			);
	});

	test("imports each root and refuses a missing export, version or outside module", async () => {
		const published = [
			{ name: "@rolebook/core", version: "1.3.0" },
			{ name: "@rolebook/sharing", version: "2.1.0" },
		];
		const roots = (sharing: (path: string) => void) =>
			consume("roots.mjs", (path) => {
				install("@rolebook/core", "export const definePolicy = () => {};")(path);
				sharing(path);
				writeFileSync(
					join(path, "roots.json"),
					JSON.stringify([
						{ name: "@rolebook/core", value: "definePolicy" },
						{ name: "@rolebook/sharing", value: "defineSharing" },
					]),
				);
			});
		const good = "export const defineSharing = {};";
		const outside = (path: string) => {
			const elsewhere = directory();
			install("@rolebook/sharing", good, "2.1.0")(elsewhere);
			symlinkSync(
				join(elsewhere, "node_modules/@rolebook/sharing"),
				join(path, "node_modules/@rolebook/sharing"),
			);
		};
		checkRoots(await roots(install("@rolebook/sharing", good, "2.1.0")), published);
		const failures = await Promise.all(
			[
				install("@rolebook/sharing", "export const other = 1;", "2.1.0"),
				install("@rolebook/sharing", good, "2.0.0"),
				install("@rolebook/sharing", "throw new Error('broken');", "2.1.0"),
				install("@rolebook/sharing", `console.log("noise");${good}`, "2.1.0"),
				() => {},
				outside,
			].map(roots),
		);
		for (const result of failures)
			expect(() => checkRoots(result, published)).toThrow("ROOT_IMPORT_FAILED");
		expect(() => checkRoots(done("[]"), published)).toThrow("ROOT_IMPORT_FAILED");
	});
});

describe("isolation", () => {
	const status = ["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"]
		.map((set) => `${set}:\t0000000000000000`)
		.concat("NoNewPrivs:\t1")
		.join("\n");
	const mount = (path: string) => `1 2 0:1 / ${path} ro - ext4 disk ro`;
	const isolated: Surroundings = {
		uid: 1000,
		status,
		mounts: ["/", "/proc", "/dev/shm", "/etc/hosts", "/tmp", "/inputs", "/consumer"]
			.map(mount)
			.join("\n"),
		interfaces: ["lo"],
		env: ["PATH", "HOME", "HOSTNAME", "NODE_VERSION", "YARN_VERSION"],
		dockerSocket: false,
		writable: [],
		reachable: [],
	};

	test("names every way the consumer's surroundings can be open", () => {
		expect(isolationFaults(isolated)).toEqual([]);
		const faults: [string, Partial<Surroundings>][] = [
			["root user", { uid: 0 }],
			["capabilities", { status: status.replace(/CapBnd:.*/, "CapBnd:\t00000000a80425fb") }],
			["capabilities", { status: "NoNewPrivs:\t1" }],
			["new privileges", { status: status.replace("NoNewPrivs:\t1", "NoNewPrivs:\t0") }],
			["mounts", { mounts: `${isolated.mounts}\n${mount("/checkout")}` }],
			["mounts", { mounts: mount("/") }],
			["network interfaces", { interfaces: ["lo", "eth0"] }],
			["environment", { env: ["PATH", "NPM_TOKEN"] }],
			["Docker socket", { dockerSocket: true }],
			["writable inputs", { writable: ["/inputs"] }],
			["network access", { reachable: ["tcp"] }],
		];
		for (const [fault, change] of faults)
			expect(isolationFaults({ ...isolated, ...change })).toEqual([fault]);
	});

	test("gives a network only to acquisition and writes only where a stage must", () => {
		const args = (script: "acquire" | "install" | "execute") =>
			runArguments("run", "1000:1000", {
				id: script,
				script,
				timeoutMs: 1,
				mounts: [
					{ source: "/scratch/in", target: "/inputs" },
					{ source: "/scratch/out", target: "/consumer", writable: true },
				],
			});
		expect(args("acquire")).toContain("--network=bridge");
		for (const script of ["install", "execute"] as const)
			expect(args(script)).toContain("--network=none");
		for (const script of ["acquire", "install", "execute"] as const) {
			const line = args(script).join(" ");
			for (const flag of [
				"--user=1000:1000",
				"--cap-drop=ALL",
				"--security-opt=no-new-privileges=true",
				"--read-only",
				"--pull=never",
				"--mount=type=bind,source=/scratch/in,target=/inputs,readonly",
			])
				expect(line).toContain(flag);
			expect(line).toMatch(/ node:24\.22\.2-bookworm-slim@sha256:[0-9a-f]{64} /);
			expect(line).not.toMatch(/privileged|docker\.sock|--env=(?!HOME=)/);
		}
	});

	test("probes writes, sockets and connections from inside", async () => {
		const path = directory();
		writeFileSync(join(path, "status"), status);
		writeFileSync(join(path, "mountinfo"), isolated.mounts);
		const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
		const probe = {
			process: path,
			sockets: [join(path, "status")],
			readOnly: [path, join(path, "absent")],
			address: { host: "127.0.0.1", port: server.port },
			resolve: async () => {},
		};
		try {
			expect(await inspectSurroundings(probe)).toMatchObject({
				status,
				dockerSocket: true,
				writable: [path],
				reachable: ["tcp", "dns"],
			});
			await expect(assertIsolated(probe)).rejects.toThrow("ISOLATION_UNPROVEN");
		} finally {
			server.stop(true);
		}
		const closed = await inspectSurroundings({
			...probe,
			sockets: [],
			resolve: () => Promise.reject(new Error("no network")),
		});
		expect(closed).toMatchObject({ dockerSocket: false, reachable: [] });
	});

	test("prints a stage result without the text of an unexpected error", async () => {
		const lines: string[] = [];
		const write = spyOn(process.stdout, "write").mockImplementation((line) => {
			lines.push(String(line));
			return true;
		});
		try {
			await runTask(async () => 1);
			for (const error of [
				new CheckError("PEER_CONFLICT", "pg"),
				new CheckError("STAGE_TIMEOUT"),
				new Error("private text"),
			])
				await runTask(async () => {
					throw error;
				});
		} finally {
			write.mockRestore();
		}
		expect(lines.map((line) => JSON.parse(line))).toEqual([
			{ ok: true, value: 1 },
			{ ok: false, reason: "PEER_CONFLICT", subject: "pg" },
			{ ok: false, reason: "STAGE_TIMEOUT" },
			{ ok: false, reason: "STAGE_CRASHED" },
		]);
	});

	test("reads the request and requires the pinned npm", async () => {
		const path = directory();
		writeFileSync(join(path, "request.json"), '{"node":"24.22.2"}');
		expect(readRequest(join(path, "request.json")).node).toBe("24.22.2");
		const cli = join(path, "npm-cli.js");
		writeFileSync(cli, 'console.log("11.17.0");');
		await assertNpm("11.17.0", cli);
		await expect(assertNpm("11.19.1", cli)).rejects.toThrow("TOOL_VERSION_MISMATCH");
	});

	test("accepts only a well-formed stage result", () => {
		expect(readTaskResult(done('{"ok":true,"value":3}\n'))).toBe(3);
		const refused = '{"ok":false,"reason":"PEER_CONFLICT","subject":"pg"}';
		expect(() => readTaskResult(done(refused))).toThrow("PEER_CONFLICT");
		expect(() => readTaskResult(done("", { timedOut: true }))).toThrow("STAGE_TIMEOUT");
		for (const result of [
			done(""),
			done("null"),
			done('{"ok":false,"reason":"private text"}'),
			done('{"ok":true}', { status: 125 }),
			done('{"ok":true}', { truncated: true }),
		])
			expect(() => readTaskResult(result)).toThrow("STAGE_CRASHED");
	});

	test("ends a child and its descendants on timeout, excess output and abort", async () => {
		const cwd = join(directory(), "child's working directory");
		mkdirSync(cwd);
		const options = { cwd, env: { PATH: process.env.PATH ?? "" }, maxOutputBytes: 1024 };
		// Keep the directory out of the shell program, even when it contains quotes.
		writeFileSync(join(cwd, "parent.sh"), "(sleep 1; touch survivor) & echo started; sleep 20\n");
		const stop = new AbortController();
		const aborted = runChild("sleep", ["20"], {
			...options,
			timeoutMs: 20_000,
			signal: stop.signal,
		});
		stop.abort(new Error("stopped"));
		const [slow, loud] = await Promise.all([
			runChild("sh", ["./parent.sh"], { ...options, timeoutMs: 200 }),
			runChild("yes", [], { ...options, timeoutMs: 20_000 }),
			expect(aborted).rejects.toThrow("stopped"),
		]);
		expect(slow).toMatchObject({ timedOut: true, status: null, stdout: "started\n" });
		expect(loud.truncated).toBe(true);
		expect(loud.stdout.length).toBeLessThanOrEqual(1024);
		await Bun.sleep(1200);
		expect(existsSync(join(cwd, "survivor"))).toBe(false);
		await expect(
			runChild("sh", [], { ...options, timeoutMs: 1000, signal: stop.signal }),
		).rejects.toThrow("stopped");
		await expect(runChild("./absent", [], { ...options, timeoutMs: 1000 })).rejects.toMatchObject({
			code: "ENOENT",
		});
	});
});

describe("a published check run", () => {
	const inventory = parseInventory(inventoryText).published;
	const npm = { version: "11.17.0", integrity: integrityOf("npm") };
	const commit = "c".repeat(40);
	const id = "d".repeat(64);
	type Script = "acquire" | "install" | "execute";
	const nested = "node_modules/pg/node_modules/nested";
	const native = "node_modules/native-here";
	const elsewhere = "node_modules/native-there";
	/** Locked for the second consumer besides its own dependencies. */
	const transitive: Record<string, { version: string; optional?: boolean; os?: string[] }> = {
		[nested]: { version: "1.0.0" },
		[native]: { version: "1.0.0", optional: true },
		[elsewhere]: { version: "1.0.0", optional: true, os: ["aix"] },
	};

	/** Answers git, tar and Docker commands. Nothing reaches a daemon, a registry or a package. */
	function rehearsal(
		options: {
			status?: string;
			host?: Partial<Host>;
			docker?: (
				args: readonly string[],
			) => ChildResult | Error | undefined | Promise<ChildResult | undefined>;
			stage?: (consumer: string, script: Script) => ChildResult | undefined;
			respond?: (url: string) => Response | undefined | Promise<Response | undefined>;
			proofs?: unknown;
			signed?: (signed: Target[]) => unknown;
			/** Changes the locations that a stage of the second consumer reports. */
			installed?: (locations: string[], script: Script) => unknown;
		} = {},
	) {
		const scratch = directory();
		const calls: { command: string; args: readonly string[]; env: Record<string, string> }[] = [];
		let interrupt = () => {};
		let containers = 1;
		const stage = (args: readonly string[]) => {
			const [, consumer = "", script = ""] =
				/-(core|roots)-(acquire|install|execute)$/.exec(
					args.find((arg) => arg.startsWith("--name=")) ?? "",
				) ?? [];
			const override = options.stage?.(consumer, script as Script);
			if (override) return override;
			const source = (target: string) =>
				args.flatMap((arg) => {
					const found = /^--mount=type=bind,source=(.+),target=([^,]+)/.exec(arg);
					return found?.[2] === target ? [found[1] ?? ""] : [];
				})[0] ?? "";
			const inputs = source("/inputs");
			const request = JSON.parse(readFileSync(join(inputs, "request.json"), "utf8"));
			const report = (locations: string[]) =>
				consumer === "roots" && options.installed
					? options.installed(locations, script as Script)
					: locations;
			if (script === "acquire") {
				const { dependencies } = JSON.parse(
					readFileSync(join(inputs, "consumer/package.json"), "utf8"),
				);
				const locked = Object.entries({
					...Object.fromEntries(
						Object.entries(dependencies as Record<string, string>).map(([name, version]) => [
							`node_modules/${name}`,
							{ version },
						]),
					),
					...(consumer === "roots" ? transitive : {}),
				}).map(([path, entry]) => {
					const name = path.slice(path.lastIndexOf("node_modules/") + 13);
					const integrity = integrityOf(name);
					return { path, name, entry, integrity };
				});
				const signed = locked.map(({ name, entry, integrity }) => ({
					name,
					version: entry.version,
					integrity,
				}));
				mkdirSync(join(source("/work"), "project"));
				writeFileSync(
					join(source("/work"), "project/package-lock.json"),
					JSON.stringify({
						lockfileVersion: 3,
						packages: {
							"": { dependencies },
							...Object.fromEntries(
								locked.map(({ path, name, entry, integrity }) => [
									path,
									{ ...entry, resolved: tarballUrl(name, entry.version), integrity },
								]),
							),
						},
					}),
				);
				return done(
					JSON.stringify({
						ok: true,
						value: {
							signed: options.signed?.(signed) ?? signed,
							packages:
								options.proofs ??
								request.targets.map((target: Target) => ({ ...target, sourceCommit: commit })),
							installed: report(
								locked.map(({ path }) => path).filter((path) => path !== elsewhere),
							),
						},
					}),
				);
			}
			// The offline install finds what it was told to reproduce.
			if (script === "install")
				return done(JSON.stringify({ ok: true, value: report(request.installed) }));
			const outputs: Record<string, string> = {
				quickstart: "ALLOWED\nNOT_GRANTED\n",
				decisions: JSON.stringify({
					read: { allowed: true, code: "ALLOWED" },
					edit: { allowed: false, code: "NOT_GRANTED" },
					module: "/consumer/node_modules/@rolebook/core/dist/index.js",
				}),
				roots: JSON.stringify(
					inventory.map(({ name, version }) => ({
						name,
						version,
						module: `/consumer/node_modules/${name}/dist/index.js`,
						type: "function",
					})),
				),
			};
			return done(
				JSON.stringify({
					ok: true,
					value: Object.fromEntries(
						request.programs.map((program: { id: string }) => [
							program.id,
							done(outputs[program.id]),
						]),
					),
				}),
			);
		};
		const execute: Execute = async (command, args, { env, signal }) => {
			calls.push({ command, args, env });
			if (command === "git") return done(args[0] === "rev-parse" ? commit : (options.status ?? ""));
			if (command === "tar") return done();
			const answer = await options.docker?.(args);
			if (answer instanceof Error) throw answer;
			if (signal?.aborted) throw signal.reason;
			if (answer) return answer;
			if (args[0] === "context") return done("unix:///var/run/docker.sock\n");
			if (args[0] === "version") return done("linux\n");
			if (args[0] === "ps") return done(containers > 0 ? `${id}\n` : "");
			if (args[0] === "rm") containers = 0;
			if (args[0] === "run") return stage(args);
			return done();
		};
		const host: Host = {
			root,
			platform: "linux",
			bun: Bun.version,
			uid: 1234,
			gid: 1234,
			env: {
				PATH: "/bin",
				HOME: "/home/operator",
				NPM_TOKEN: "secret-token",
				GITHUB_TOKEN: "secret-token",
				DOCKER_CONFIG: "/home/operator/.docker",
			},
			temporary: scratch,
			freeBytes: () => 100 * 1024 ** 3,
			execute,
			fetch: async (url) => {
				const response = await options.respond?.(url);
				if (response) return response;
				if (url.endsWith(".tgz")) return new Response("npm");
				const name = decodeURIComponent(url.split("/")[3] ?? "");
				return Response.json(
					record(name, inventory.find((entry) => entry.name === name)?.version ?? ""),
				);
			},
			delay: async () => {},
			npm,
			timeoutMs: 60_000,
			onInterrupt: (stop) => {
				interrupt = stop;
				return () => {};
			},
			...options.host,
		};
		const docker = (name: string) =>
			calls.filter(({ command, args }) => command === "docker" && args[0] === name);
		return {
			run: (argv = ["--only", "npm"]) => verifyPublished(argv, host),
			scratch,
			calls,
			docker,
			interrupt: () => interrupt(),
		};
	}

	test("passes both consumers, reports what it tested and leaves nothing behind", async () => {
		const { run, scratch, calls, docker } = rehearsal();
		const report = await run();
		expect(report.failures).toEqual([]);
		expect(report).toMatchObject({ exitCode: 0, sourceCommit: commit, npm: "11.17.0" });
		expect(report.packages?.map(({ name, version }) => ({ name, version }))).toEqual(inventory);
		expect(report.phases.every(({ result }) => result === "passed")).toBe(true);
		expect(report).not.toContainAnyKeys(["results", "sdk", "diskUsedBytes"]);
		// The workflow accepts only a complete report, so a changed phase or field must fail here.
		const expected = { mode: "npm", commit, inventory: parseInventory(inventoryText) } as const;
		expect(readReport(JSON.stringify(report), 0, expected)?.evidence).toHaveLength(
			inventory.length,
		);
		expect(docker("run")).toHaveLength(6);
		for (const { args } of docker("run")) expect(args).toContain("--user=1234:1234");
		expect(docker("rm")[0]?.args).toEqual(["rm", "--force", "--volumes", id]);
		expect(readdirSync(scratch)).toEqual([]);
		// Only the first command, which finds the daemon, sees the caller's Docker settings.
		const [first, ...rest] = calls.filter(({ command }) => command === "docker");
		expect(first?.env).toEqual({
			PATH: "/bin",
			HOME: "/home/operator",
			DOCKER_CONFIG: "/home/operator/.docker",
		});
		for (const { env } of rest) {
			expect(Object.keys(env).sort()).toEqual(["DOCKER_CONFIG", "DOCKER_HOST", "HOME", "PATH"]);
			expect(env.DOCKER_CONFIG).toStartWith(scratch);
		}
		const text = JSON.stringify([calls, report]);
		expect(text).not.toContain("secret-token");
		expect(JSON.stringify(report)).not.toContain(scratch);
	});

	test("gives each consumer its own files and never mounts the checkout", async () => {
		const { run, docker } = rehearsal();
		await run();
		const mounts = docker("run").flatMap(({ args }) =>
			args.filter((arg) => arg.startsWith("--mount=")),
		);
		const writable = mounts.filter((mount) => !mount.endsWith(",readonly"));
		expect(writable).toHaveLength(4);
		expect(new Set(writable).size).toBe(4);
		expect(mounts.join("\n")).not.toContain(root);
	});

	test("stops before any work on invalid usage, host, tool, source or disk", async () => {
		const cases: [Reason, Parameters<typeof rehearsal>[0], string[]?][] = [
			["INVALID_USAGE", {}, ["--only", "sdks"]],
			["HOST_UNSUPPORTED", { host: { platform: "darwin" } }],
			["TOOL_VERSION_MISMATCH", { host: { bun: "1.0.0" } }],
			["SOURCE_MODIFIED", { status: " M README.md" }],
			["DISK_LOW", { host: { freeBytes: () => 1 } }],
		];
		for (const [reason, options, argv] of cases) {
			const { run, docker, scratch } = rehearsal(options);
			const report = await run(argv);
			expect(report).toMatchObject({
				exitCode: REASONS[reason],
				failures: [{ consumer: "run", reason }],
				packages: [],
			});
			expect(docker("context")).toHaveLength(0);
			expect(readdirSync(scratch)).toEqual([]);
		}
	});

	test("cannot name the tested commit without a readable checkout", async () => {
		for (const execute of [
			() => Promise.reject(new Error("spawn git")),
			async () => done("", { status: 128 }),
			async () => done("main"),
		])
			expect(await rehearsal({ host: { execute } }).run()).toMatchObject({
				exitCode: 2,
				failures: [{ reason: "SOURCE_UNREADABLE" }],
			});
		const stopped = rehearsal({
			host: {
				execute: async () => {
					stopped.interrupt();
					throw new CheckError("INTERRUPTED");
				},
			},
		});
		expect(await stopped.run()).toMatchObject({ failures: [{ reason: "INTERRUPTED" }] });
	});

	test("chooses an unprivileged container user when the operator is root", async () => {
		const { run } = rehearsal({ host: { uid: 0, gid: 0 } });
		// Stop before changing ownership, so this also tests the root branch on unprivileged CI.
		const open = spyOn(Docker, "open").mockImplementation(async () => {
			throw new CheckError("DOCKER_UNAVAILABLE");
		});
		try {
			const report = await run();
			expect(open).toHaveBeenCalledTimes(1);
			expect(open.mock.calls[0]?.[0].user).toBe("1000:1000");
			expect(report.failures).toEqual([{ consumer: "run", reason: "DOCKER_UNAVAILABLE" }]);
		} finally {
			open.mockRestore();
		}
	});

	test("the command prints its usage and a report on invalid usage", async () => {
		const result = await runChild(
			process.execPath,
			["scripts/release/verify-published.ts", "--only", "sdks"],
			{
				cwd: root,
				env: { PATH: process.env.PATH ?? "" },
				timeoutMs: 20_000,
				maxOutputBytes: 64 * 1024,
			},
		);
		expect(result.status).toBe(1);
		expect(result.stderr).toBe(
			"Usage: bun run verify:published -- --only npm\n" +
				"       bun run verify:published -- --only <sdks|all> --sdk-version <0.x.y>\n",
		);
		expect(JSON.parse(result.stdout).failures).toEqual([
			{ consumer: "run", reason: "INVALID_USAGE" },
		]);
	});

	test("is inconclusive without a local Linux Docker daemon or its image", async () => {
		const missing = Object.assign(new Error("spawn docker"), { code: "ENOENT" });
		const cases: [Reason, (args: readonly string[]) => ChildResult | Error | undefined][] = [
			["DOCKER_UNAVAILABLE", () => missing],
			[
				"DOCKER_UNAVAILABLE",
				([name]) => (name === "version" ? done("", { status: 1 }) : undefined),
			],
			["DOCKER_UNAVAILABLE", ([name]) => (name === "version" ? done("windows") : undefined)],
			[
				"DOCKER_UNAVAILABLE",
				([name]) => (name === "context" ? done("ssh://operator@example.com") : undefined),
			],
			[
				"IMAGE_UNAVAILABLE",
				([name]) => (name === "image" || name === "pull" ? done("", { status: 1 }) : undefined),
			],
		];
		for (const [reason, docker] of cases) {
			const { run, docker: called } = rehearsal({ docker });
			expect(await run()).toMatchObject({ exitCode: 2, failures: [{ reason }] });
			expect(called("run")).toHaveLength(0);
			if (reason === "IMAGE_UNAVAILABLE") expect(called("pull")).toHaveLength(2);
		}
	});

	test("finishes the image pull before cleanup when the npm tool is refused", async () => {
		for (const late of ["pull", "tool"]) {
			let pulls = 0;
			let atCleanup: number | undefined;
			const { run, docker } = rehearsal({
				respond: async (url) => {
					if (!url.endsWith(".tgz")) return undefined;
					if (late === "tool") await Bun.sleep(5);
					return new Response("other bytes");
				},
				docker: async ([name]) => {
					if (name === "ps") atCleanup ??= pulls;
					if (name !== "image" && name !== "pull") return undefined;
					if (late === "pull") await Bun.sleep(5);
					if (name === "pull") pulls++;
					return done("", { status: 1 });
				},
			});
			// The wrong bytes are a definite failure. An unavailable image is not.
			expect(await run()).toMatchObject({
				exitCode: 1,
				failures: [{ reason: "TOOL_INTEGRITY_MISMATCH" }],
			});
			expect(atCleanup).toBe(2);
			expect(docker("run")).toHaveLength(0);
		}
	});

	test("a registry 404 wins over an exhausted rate limit in either order", async () => {
		for (const late of [404, 429]) {
			let attempts = 0;
			let atCleanup: number | undefined;
			const { run, docker } = rehearsal({
				respond: async (url) => {
					const name = decodeURIComponent(new URL(url).pathname.split("/")[1] ?? "");
					if (name !== "@rolebook/core" && name !== "@rolebook/sharing") return undefined;
					const status = name === "@rolebook/core" ? 404 : 429;
					if (status === late) await Bun.sleep(5);
					attempts++;
					return new Response(null, { status });
				},
				docker: ([name]) => {
					if (name === "ps") atCleanup ??= attempts;
					return undefined;
				},
			});
			expect(await run()).toMatchObject({
				exitCode: 1,
				failures: [{ reason: "REGISTRY_NOT_FOUND", subject: "@rolebook/core" }],
			});
			expect(atCleanup).toBe(4);
			expect(docker("run")).toHaveLength(0);
		}
	});

	test("stops on registry drift before it installs anything", async () => {
		const { run, docker } = rehearsal({
			respond: (url) =>
				url.includes("core/latest") ? undefined : Response.json(record("rolebook", "1.0.0")),
		});
		expect(await run()).toMatchObject({
			exitCode: 1,
			failures: [{ consumer: "run", reason: "REGISTRY_RECORD_MISMATCH" }],
		});
		expect(docker("run")).toHaveLength(0);
	});

	test("never runs a consumer whose verification failed, and still finishes the other", async () => {
		const refused = done('{"ok":false,"reason":"PROVENANCE_IDENTITY_MISMATCH","subject":"x"}');
		const { run, docker } = rehearsal({
			stage: (consumer, script) =>
				consumer === "roots" && script === "acquire" ? refused : undefined,
		});
		expect(await run()).toMatchObject({
			exitCode: 1,
			failures: [{ consumer: "roots", reason: "PROVENANCE_IDENTITY_MISMATCH", subject: "x" }],
			packages: [],
		});
		const stages = docker("run").map(({ args }) => args.at(-1));
		expect(stages.filter((script) => script === "/inputs/scripts/execute.ts")).toHaveLength(1);
	});

	test("checks the lock and the proofs again outside the container", async () => {
		const unlocked = rehearsal({
			stage: (_, script) => (script === "acquire" ? done('{"ok":true,"value":null}') : undefined),
		});
		const external = (name: string) => !name.startsWith("@rolebook/");
		for (const [{ run, docker }, reason] of [
			[unlocked, "LOCK_INVALID"],
			[rehearsal({ proofs: [] }), "PROVENANCE_MISSING"],
		] as const) {
			const report = await run();
			expect(report.exitCode).toBe(1);
			expect(report.failures.map((failure) => failure.reason)).toEqual([reason, reason]);
			expect(docker("run")).toHaveLength(2);
		}
		// Only the second consumer has third-party packages. None of its code runs after a mismatch.
		for (const [signed, reason] of [
			[
				(all: Target[]) =>
					all.map((entry) =>
						external(entry.name) ? { ...entry, integrity: integrityOf("other bytes") } : entry,
					),
				"INTEGRITY_MISMATCH",
			],
			[(all: Target[]) => all.filter(({ name }) => !external(name)), "SIGNATURE_MISSING"],
		] as const) {
			const { run, docker } = rehearsal({ signed });
			const report = await run();
			expect(report).toMatchObject({ exitCode: 1, failures: [{ consumer: "roots", reason }] });
			expect(external(report.failures[0]?.subject ?? "@rolebook/")).toBe(true);
			const names = docker("run").map(({ args }) => args.find((arg) => arg.startsWith("--name=")));
			expect(names.filter((name) => name?.includes("-roots-"))).toHaveLength(1);
		}
	});

	test("runs a consumer only after the offline install reproduced the acquired tree", async () => {
		const seen: Partial<Record<Script, string[]>> = {};
		const passed = rehearsal({
			installed: (locations, script) => {
				seen[script] = locations;
				return locations;
			},
		});
		expect((await passed.run()).exitCode).toBe(0);
		// The other platform's package is absent at both stages, and the nested one is present.
		expect(seen.install).toEqual(seen.acquire as string[]);
		expect(seen.install).not.toContain(elsewhere);
		expect(seen.install).toEqual(expect.arrayContaining([nested, native]));

		const drop = (gone: string) => (locations: string[]) =>
			locations.filter((path) => path !== gone);
		const swap = (gone: string, other: string) => (locations: string[]) => [
			...drop(gone)(locations),
			other,
		];
		const cases: [Script, (locations: string[]) => unknown, string?][] = [
			["acquire", () => undefined],
			["acquire", (locations) => locations.length],
			["acquire", drop(nested), "nested"],
			["acquire", (locations) => [...locations, "node_modules/extra"]],
			["acquire", (locations) => [...locations, native]],
			["install", () => undefined],
			["install", (locations) => locations.length],
			["install", drop(native), "native-here"],
			["install", drop(nested), "nested"],
			["install", swap(native, elsewhere), "native-here"],
			["install", (locations) => [...locations, elsewhere]],
			["install", (locations) => [...locations, null]],
		];
		await Promise.all(
			cases.map(async ([stage, change, subject]) => {
				const { run, docker } = rehearsal({
					installed: (locations, script) => (script === stage ? change(locations) : locations),
				});
				expect(await run()).toMatchObject({
					exitCode: 1,
					failures: [
						{ consumer: "roots", reason: "INSTALL_TREE_INVALID", ...(subject && { subject }) },
					],
					packages: [],
				});
				const names = docker("run").flatMap(
					({ args }) =>
						/-roots-(\w+)$/.exec(args.find((arg) => arg.startsWith("--name=")) ?? "")?.[1] ?? [],
				);
				expect(names).toEqual(stage === "acquire" ? ["acquire"] : ["acquire", "install"]);
			}),
		);
	});

	for (const [limit, reason] of [
		["timedOut", "STAGE_TIMEOUT"],
		["truncated", "STAGE_CRASHED"],
	] as const) {
		test(`removes the failed container before its sibling finishes (${reason})`, async () => {
			let name = "";
			let removed: readonly string[] | undefined;
			const { run, docker } = rehearsal({
				docker: async (args) => {
					if (args[0] === "rm" && args[3] !== id && limit === "timedOut")
						throw new Error("The daemon did not answer");
					if (args[0] !== "run") return undefined;
					const container = args.find((arg) => arg.startsWith("--name="))?.slice(7);
					if (container?.endsWith("-core-acquire")) {
						name = container;
						return done("", { status: null, [limit]: true });
					}
					if (container?.endsWith("-roots-acquire")) {
						// Let the failed stage settle before returning the sibling's result.
						await new Promise<void>((resolve) => setImmediate(resolve));
						removed = docker("rm")[0]?.args;
					}
					return undefined;
				},
			});
			const report = await run();
			expect(name).toMatch(/^rolebook-verify-[0-9a-f]{12}-core-acquire$/);
			expect(removed).toEqual(["rm", "--force", "--volumes", name]);
			expect(report.failures).toEqual([{ consumer: "core", reason }]);
			expect(docker("ps").length).toBeGreaterThan(0);
			if (limit === "timedOut")
				expect(docker("rm")[1]?.args).toEqual(["rm", "--force", "--volumes", id]);
		});
	}

	test("reports a deterministic failure over an inconclusive one", async () => {
		const { run } = rehearsal({
			stage: (consumer, script) => {
				if (script !== "execute") return undefined;
				return consumer === "core" ? done("", { timedOut: true }) : done('{"ok":true,"value":{}}');
			},
		});
		const report = await run();
		expect(report.exitCode).toBe(1);
		expect(report.failures.map(({ reason }) => reason).sort()).toEqual([
			"ROOT_IMPORT_FAILED",
			"STAGE_TIMEOUT",
		]);
	});

	test("checks npm and the SDK in one run, and passes only when both did", async () => {
		const all = ["--only", "all", "--sdk-version", VERSION];
		const sdk = (records: Record<string, unknown>) => ({
			docker: (args: readonly string[]) => runSdkStage(args),
			respond: (url: string) => respondFrom(records, url),
		});
		const both = rehearsal(sdk(githubRecords()));
		const passed = await both.run(all);
		expect(passed.failures).toEqual([]);
		expect(passed).toMatchObject({ exitCode: 0, results: { npm: 0, sdks: 0 } });
		expect(passed.packages).toHaveLength(inventory.length);
		// Six stages for npm. For the SDK, one for the assets, two for Python and three each for the rest.
		expect(both.docker("run")).toHaveLength(6 + 9);

		const { "": repository } = githubRecords();
		const unpublished = await rehearsal(sdk({ "": repository })).run(all);
		expect(unpublished).toMatchObject({
			exitCode: 3,
			results: { npm: 0, sdks: 3 },
			failures: [{ consumer: "sdks", reason: "SDK_UNPUBLISHED" }],
		});

		const down = () => new Response(null, { status: 503 });
		for (const [registry, npmExit, exitCode] of [
			[() => new Response(null, { status: 404 }), 1, 1],
			[down, 2, 2],
		] as const) {
			const report = await rehearsal({
				...sdk({}),
				respond: (url) =>
					url.startsWith("https://registry.npmjs.org/")
						? registry()
						: respondFrom({ "": repository }, url),
			}).run(all);
			// A failure of npm neither hides the SDK result nor stops it.
			expect(report).toMatchObject({ exitCode, results: { npm: npmExit, sdks: 3 } });
		}
	});

	for (const mode of ["npm", "all"]) {
		test(`cleans up after interruption and deadline without starting more work (--only ${mode})`, async () => {
			const interrupted = rehearsal({
				docker: ([name]) => {
					if (name === "run") interrupted.interrupt();
					return undefined;
				},
			});
			const late = rehearsal({
				host: {
					timeoutMs: 100,
					fetch: (_, { signal }) =>
						new Promise((_resolve, reject) =>
							signal?.addEventListener("abort", () => reject(signal.reason)),
						),
				},
			});
			for (const [{ run, docker, scratch }, reason] of [
				[interrupted, "INTERRUPTED"],
				[late, "DEADLINE_EXCEEDED"],
			] as const) {
				const report = await run(
					mode === "all" ? ["--only", "all", "--sdk-version", VERSION] : undefined,
				);
				if (mode === "all") {
					expect(report.results).toEqual({ npm: 2 });
					expect(report.diskUsedBytes).toBe(0);
					expect(report.phases.some(({ phase }) => phase.startsWith("sdks:"))).toBe(false);
				}
				expect(report.exitCode).toBe(2);
				expect(report.failures.every((failure) => failure.reason === reason)).toBe(true);
				expect(docker("rm").length).toBeLessThanOrEqual(1);
				expect(readdirSync(scratch)).toEqual([]);
			}
			expect(interrupted.docker("rm")).toHaveLength(1);
		});
	}

	test("cannot pass if interrupted between npm and the SDKs", async () => {
		const check = rehearsal({
			stage: (consumer, script) => {
				if (consumer === "roots" && script === "execute") check.interrupt();
				return undefined;
			},
		});
		const report = await check.run(["--only", "all", "--sdk-version", VERSION]);
		expect(report.results).toEqual({ npm: 0 });
		expect(report.exitCode).toBe(2);
		expect(report.failures).toEqual([{ consumer: "run", reason: "INTERRUPTED" }]);
	});

	test("does not pass when a container of the run cannot be removed", async () => {
		const { run } = rehearsal({
			docker: ([name]) => (name === "ps" ? done(`${id}\n`) : undefined),
		});
		expect(await run()).toMatchObject({
			exitCode: 2,
			failures: [{ consumer: "run", reason: "CLEANUP_FAILED" }],
		});
	});
});
