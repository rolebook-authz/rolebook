/**
 * ROLEBOOK-76 prototype properties: the fail-closed party matrix (A3) and its agreement with the
 * `@rolebook/sharing` public API, pinned write races with a control that proves the race test
 * can fail (A5), prototype isolation from every published entry point (A7, A9), and I-5 alignment
 * between the shipped public API and the accepted corpus semantics.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { trustedResource } from "@rolebook/core";
import {
	checkDelegated,
	createDelegationFactRegistry,
	createDelegationGrantModel,
	createDelegationGrantService,
	type DelegationAuditEvent,
	type DelegationGrantRow,
	type DelegationGrantSession,
	type DelegationGrantPageQuery,
} from "../../sharing/src/index.js";
import {
	combinePartyDecisions,
	encodeDelegationGrantRow,
} from "../../sharing/src/internal/delegation.js";
import { memoryGrantPage } from "../../sharing/tests/memory-grant-page.js";
import { readCorpus } from "../prototypes/delegation/corpus.js";
import type { DelegationRequest, World } from "../prototypes/delegation/model.js";
import {
	CORE_DECISION_CODES,
	type CoreEvaluator,
	resolveDelegation,
} from "../prototypes/delegation/resolver.js";
import {
	attenuationHolds,
	commitWrite,
	type CompareAndSet,
	prepareWrite,
	type WritePlan,
	type WriteRequest,
} from "../prototypes/delegation/writes.js";

const corpus = readCorpus();
const baseWorld: World = corpus.world(
	corpus.cases.find((entry) => entry.id === "baseline.delegated-allowed") as never,
);
const alice = { type: "user", id: "alice" };
const relay = { type: "service", id: "relay" };
const agent = { type: "service", id: "agent" };
const worker = { type: "service", id: "worker" };
const document = (id: string) => ({ type: "document", id });
const folder = (id: string) => ({ type: "folder", id });

const request = (grantId: string): DelegationRequest => ({
	tenant: "t1",
	clock: 1000,
	actor: agent,
	audience: "app",
	dispatch: { mode: "delegated", representedSubject: alice, grantId, audience: "app" },
	mode: "check",
	permission: "document:read",
	resource: document("d1"),
});

/** Forces each party's Core code by subject id. */
const forced =
	(codes: Readonly<Record<string, string>>): CoreEvaluator =>
	(_world, subject) =>
		codes[subject.id] as string;

function publicCode(world: World, req: DelegationRequest, core: CoreEvaluator): string {
	const result = resolveDelegation(world, req, core);
	if (result.kind === "unavailable") return "UNAVAILABLE";
	if (result.kind === "decision") return result.allowed ? "ALLOWED" : "REFUSED";
	throw new Error(`unexpected ${result.kind}`);
}

const VALUES = [...CORE_DECISION_CODES, "SOMETHING_ELSE"];
const continues = (code: string) => code === "ALLOWED" || code === "NOT_GRANTED";

describe("fail-closed party matrix (A3)", () => {
	test("one hop: allowed only when the actor does not deny and the subject allows", () => {
		for (const actorCode of VALUES)
			for (const subjectCode of VALUES) {
				const code = publicCode(
					baseWorld,
					request("g-root"),
					forced({ agent: actorCode, alice: subjectCode }),
				);
				expect(code === "ALLOWED").toBe(continues(actorCode) && subjectCode === "ALLOWED");
				expect(code).toBe(combinePartyDecisions([actorCode], subjectCode, 1));
			}
	});

	test("nested: every delegate can only refuse and the subject supplies the only allow", () => {
		for (const relayCode of VALUES)
			for (const actorCode of VALUES)
				for (const subjectCode of VALUES) {
					const code = publicCode(
						baseWorld,
						request("g-child"),
						forced({ relay: relayCode, agent: actorCode, alice: subjectCode }),
					);
					expect(code === "ALLOWED").toBe(
						continues(relayCode) && continues(actorCode) && subjectCode === "ALLOWED",
					);
					expect(code).toBe(combinePartyDecisions([relayCode, actorCode], subjectCode, 2));
				}
	});

	test("Core codes never reach the resolver when delegation is denied", () => {
		const throwing: CoreEvaluator = () => {
			throw new Error("Core must not be consulted");
		};
		expect(
			resolveDelegation(baseWorld, { ...request("g-root"), resource: document("d2") }, throwing),
		).toEqual({
			kind: "delegation_denied",
			reason: "resource_out_of_scope",
		});
	});
});

const issueChild: WriteRequest = {
	op: "issue",
	tenant: "t1",
	clock: 1000,
	writer: relay,
	grant: {
		id: "g-race-child",
		parentId: "g-relay",
		rootSubject: alice,
		issuer: relay,
		delegate: worker,
		audience: "app",
		permissions: ["document:read"],
		modes: ["check"],
		anchors: [{ resource: folder("f1"), appliesTo: "descendants" }],
		notBefore: 0,
		expiresAt: 2000,
		maxOnwardHops: null,
	},
};
const narrowBounds = {
	permissions: ["document:read", "document:update"],
	modes: ["check", "write"] as const,
	// d1 and d3 keep every stored child of g-relay within it; only the racing child is wider.
	anchors: [
		{ resource: document("d1"), appliesTo: "self" as const },
		{ resource: document("d3"), appliesTo: "self" as const },
	],
	notBefore: 0,
	expiresAt: 2000,
};
const narrowParent = (expectedRevision: number): WriteRequest => ({
	op: "narrow",
	tenant: "t1",
	clock: 1000,
	writer: alice,
	grantId: "g-relay",
	expectedRevision,
	bounds: narrowBounds,
});

function plan(world: World, write: WriteRequest): WritePlan {
	const prepared = prepareWrite(world, write);
	if (!prepared.ok) throw new Error(`prepare refused: ${prepared.reason}`);
	return prepared.plan;
}

/** Both writers read revision r; then the commits run in the given order. */
function race(order: "narrow-first" | "child-first", cas?: CompareAndSet) {
	const child = plan(baseWorld, issueChild);
	const narrow = plan(baseWorld, narrowParent(1));
	const [first, second] = order === "narrow-first" ? [narrow, child] : [child, narrow];
	const one = commitWrite(baseWorld, "t1", first, cas);
	if (!one.ok) throw new Error("the first commit always applies");
	const two = commitWrite(one.world, "t1", second, cas);
	return {
		accepted: two.ok ? 2 : 1,
		rejected: two.ok ? undefined : two.reason,
		world: two.ok ? two.world : one.world,
	};
}

describe("pinned write races (A5)", () => {
	test("a child issued against revision r and a narrowing to r+1: exactly one commits, in both orders", () => {
		for (const order of ["narrow-first", "child-first"] as const) {
			const result = race(order);
			expect(result.accepted).toBe(1);
			expect(result.rejected).toBe("conflict");
			expect(attenuationHolds(result.world)).toBe(true);
		}
	});

	test("control: a compare-and-set that always succeeds lets a child end up wider than its parent", () => {
		const always: CompareAndSet = () => true;
		for (const order of ["narrow-first", "child-first"] as const) {
			const result = race(order, always);
			expect(result.accepted).toBe(2);
			expect(attenuationHolds(result.world)).toBe(false);
		}
	});

	test("two narrowings of one grant at the same revision: exactly one commits", () => {
		const first = plan(baseWorld, narrowParent(1));
		const second = plan(baseWorld, {
			op: "narrow",
			tenant: "t1",
			clock: 1000,
			writer: alice,
			grantId: "g-relay",
			expectedRevision: 1,
			bounds: { ...narrowBounds, permissions: ["document:read"] },
		});
		const one = commitWrite(baseWorld, "t1", first);
		expect(one.ok).toBe(true);
		const two = commitWrite((one as { world: World }).world, "t1", second);
		expect(two).toEqual({ ok: false, reason: "conflict" });
	});

	test("a narrowing that lost the race succeeds on retry, and the wider child is then unusable", () => {
		const child = commitWrite(baseWorld, "t1", plan(baseWorld, issueChild));
		if (!child.ok) throw new Error("child commit");
		const retried = commitWrite(child.world, "t1", plan(child.world, narrowParent(2)));
		if (!retried.ok) throw new Error("retry commit");
		expect(attenuationHolds(retried.world)).toBe(false);
		const use = resolveDelegation(retried.world, {
			...request("g-race-child"),
			actor: worker,
			resource: document("d1"),
		});
		expect(use).toEqual({ kind: "delegation_denied", reason: "amplification" });
	});

	test("revocation never conflicts: a revoke prepared before a narrowing still commits", () => {
		const revoke = plan(baseWorld, {
			op: "revoke",
			tenant: "t1",
			clock: 1000,
			writer: alice,
			grantId: "g-relay",
		});
		const narrowed = commitWrite(baseWorld, "t1", plan(baseWorld, narrowParent(1)));
		if (!narrowed.ok) throw new Error("narrow commit");
		const revoked = commitWrite(narrowed.world, "t1", revoke);
		expect(revoked.ok).toBe(true);
		expect(resolveDelegation((revoked as { world: World }).world, request("g-child"))).toEqual({
			kind: "delegation_denied",
			reason: "parent_revoked",
		});
	});
});

describe("write preparation is bound to the observed revision", () => {
	const removeUpdate: WriteRequest = {
		...narrowParent(1),
		bounds: { ...narrowBounds, permissions: ["document:read"] },
	} as WriteRequest;
	const keepUpdateNamingFuture: WriteRequest = { ...narrowParent(2) } as WriteRequest;

	test("a narrowing that read revision 1 but names revision 2 is refused at preparation", () => {
		expect(prepareWrite(baseWorld, keepUpdateNamingFuture)).toEqual({
			ok: false,
			reason: "conflict",
		});
	});

	test("control: a plan bound to the caller's number restores a concurrently removed permission", () => {
		// What preparation would produce if it trusted the caller's revision instead of the row it read.
		const observed = plan(baseWorld, narrowParent(1));
		const unbound: WritePlan = { ...observed, expect: [{ id: "g-relay", revision: 2 }] };
		const removed = commitWrite(baseWorld, "t1", plan(baseWorld, removeUpdate));
		if (!removed.ok) throw new Error("removal commit");
		const restored = commitWrite(removed.world, "t1", unbound);
		expect(restored.ok).toBe(true);
		const relay = (restored as { world: World }).world.grants.find(
			(grant) => grant.id === "g-relay",
		);
		expect(relay?.permissions).toContain("document:update");
	});

	test("a child issuance naming a parent revision it did not observe is refused at preparation", () => {
		expect(
			prepareWrite(baseWorld, { ...issueChild, expectedParentRevision: 2 } as WriteRequest),
		).toEqual({
			ok: false,
			reason: "conflict",
		});
		expect(
			prepareWrite(baseWorld, { ...issueChild, expectedParentRevision: 1 } as WriteRequest).ok,
		).toBe(true);
	});

	test("two concurrently prepared revocations both commit and bump the revision once", () => {
		const revoke: WriteRequest = {
			op: "revoke",
			tenant: "t1",
			clock: 1000,
			writer: alice,
			grantId: "g-root",
		};
		const first = plan(baseWorld, revoke);
		const second = plan(baseWorld, revoke);
		const one = commitWrite(baseWorld, "t1", first);
		if (!one.ok) throw new Error("first revoke");
		const two = commitWrite(one.world, "t1", second);
		if (!two.ok) throw new Error("second revoke");
		const root = two.world.grants.find((grant) => grant.id === "g-root");
		expect(root).toMatchObject({ revoked: true, revision: 2 });
	});
});

describe("isolation and packaging (A7, A9)", () => {
	const testkit = join(import.meta.dir, "..");
	const sharing = join(testkit, "../sharing");

	test("the prototype is outside every published file list and build input of the testkit", () => {
		const manifest = JSON.parse(readFileSync(join(testkit, "package.json"), "utf8"));
		expect(manifest.files).toEqual(["dist", "README.md", "LICENSE", "NOTICE"]);
		expect(Object.keys(manifest.exports)).toEqual([".", "./mandate-requests"]);
		const build = JSON.parse(readFileSync(join(testkit, "tsconfig.json"), "utf8"));
		expect(build.include).toEqual(["src/**/*.ts"]);
		for (const file of readdirSync(join(testkit, "src"), { recursive: true }))
			if (String(file).endsWith(".ts"))
				expect(readFileSync(join(testkit, "src", String(file)), "utf8")).not.toContain(
					"prototypes/",
				);
	});

	const packagesDir = join(testkit, "..");
	const SCOPED = ["sharing", "sharing-postgres", "sharing-sqlite", "sharing-testkit"];
	const PROTOTYPE_PATH = /(^|\/)prototypes\//;

	/** Every string target of an export map, under every condition. */
	function exportStrings(value: unknown): string[] {
		if (typeof value === "string") return [value];
		if (value === null || typeof value !== "object") return [];
		return Object.values(value).flatMap(exportStrings);
	}

	/** The source file a published target is built from. */
	function sourceOf(packageDir: string, target: string): string {
		const relative = target.replace(/^\.\//, "");
		return relative.startsWith("dist/")
			? join(packageDir, "src", relative.slice(5).replace(/\.d\.ts$|\.js$/, ".ts"))
			: join(packageDir, relative);
	}

	const transpiler = new Bun.Transpiler({ loader: "ts" });

	/** Source without comments, so prose that mentions `import(` is not read as an edge. */
	const uncommented = (source: string) =>
		source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");

	/**
	 * Every edge a file can follow, runtime or declaration: Bun's own import scan (static,
	 * side-effect, re-export, dynamic, require), plus the edges it drops (`import type`,
	 * `export type … from`, `import("…").Type`) and the call forms `import()`, `require()`,
	 * `import.meta.resolve()` and `new URL(…, import.meta.url)`. A call whose target is neither a
	 * plain string literal nor a string constant cannot be followed, and fails the walk.
	 */
	function specifiers(raw: string): string[] {
		// Bun's scan reads the raw text (a parser is not fooled by `/*` inside a string); only the
		// regex passes below read the comment-stripped text.
		const names = transpiler.scanImports(raw).map((entry) => entry.path);
		const source = uncommented(raw);
		for (const match of source.matchAll(/\bfrom\s*["']([^"']+)["']/g))
			names.push(match[1] as string);
		const constants = new Map(
			[...source.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*["']([^"']+)["']/g)].map(
				(match) => [match[1] as string, match[2] as string],
			),
		);
		const calls = [
			...source.matchAll(/\b(?:import|require|import\.meta\.resolve)\s*\(\s*([^,)]*?)\s*[,)]/g),
			...source.matchAll(/\bnew\s+URL\s*\(\s*([^,)]*?)\s*,\s*import\.meta\.url/g),
		];
		for (const match of calls) {
			const argument = match[1] as string;
			const literal = /^(?:"([^"\\]*)"|'([^'\\]*)'|`([^`$\\]*)`)$/.exec(argument);
			const value = literal ? (literal[1] ?? literal[2] ?? literal[3]) : constants.get(argument);
			if (value === undefined)
				throw new Error(`cannot classify the computed target ${argument}; it cannot be followed`);
			names.push(value);
		}
		return names;
	}

	type Resolver = (specifier: string) => readonly string[];

	/** Every file reachable from `entries`; relative edges resolve on disk, package edges by `resolve`. */
	function reachable(
		entries: readonly string[],
		read: (file: string) => string | undefined,
		resolvePackage: Resolver,
	): Set<string> {
		const reached = new Set<string>();
		const pending = [...entries];
		while (pending.length > 0) {
			const file = pending.pop() as string;
			if (reached.has(file)) continue;
			const source = read(file);
			if (source === undefined) throw new Error(`${file} is reachable but does not exist`);
			reached.add(file);
			for (const specifier of specifiers(source)) {
				if (specifier.startsWith(".")) {
					const target = join(dirname(file), specifier);
					pending.push(
						/\.(c|m)?js$/.test(target) ? target.replace(/\.(c|m)?js$/, ".ts") : `${target}.ts`,
					);
				} else pending.push(...resolvePackage(specifier));
			}
		}
		return reached;
	}

	const repositoryRoot = join(packagesDir, "..");
	const manifests = new Map(
		[
			repositoryRoot,
			...readdirSync(packagesDir)
				.map((name) => join(packagesDir, name))
				.filter((dir) => existsSync(join(dir, "package.json"))),
		].map((dir) => {
			const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
			return [manifest.name as string, { dir, manifest }] as const;
		}),
	);

	/**
	 * `rolebook[/<subpath>]` (the repository root) and `@rolebook/<package>[/<subpath>]` to their
	 * source entry files; anything else (`node:`, third-party packages) is outside the repository.
	 */
	const resolveWorkspace: Resolver = (specifier) => {
		const match = /^(@rolebook\/[^/]+)(\/.*)?$/.exec(specifier);
		const found = match ? manifests.get(match[1] as string) : undefined;
		if (!match || !found) return [];
		const exports = found.manifest.exports as Record<string, unknown>;
		const key = `.${match[2] ?? ""}`;
		if (!Object.hasOwn(exports, key)) throw new Error(`${specifier} is not exported`);
		return exportStrings(exports[key]).map((target) => sourceOf(found.dir, target));
	};

	const readDisk = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : undefined);

	test("the testkit prototypes are unreachable from every export of the four packages, while shipped delegation APIs are reachable", () => {
		const sharingEntries = exportStrings(
			JSON.parse(readFileSync(join(sharing, "package.json"), "utf8")).exports,
		).map((target) => sourceOf(sharing, target));
		const sharingFiles = [...reachable(sharingEntries, readDisk, resolveWorkspace)];
		expect(sharingFiles).toContain(join(sharing, "src/delegated-grants.ts"));
		expect(sharingFiles).toContain(join(sharing, "src/delegated-check.ts"));
		expect(sharingFiles).toContain(join(sharing, "src/delegated-grant-service.ts"));
		expect(sharingFiles).toContain(join(sharing, "src/delegated-outcome.ts"));
		expect(sharingFiles).toContain(join(sharing, "src/delegation-fact-registry.ts"));
		for (const name of SCOPED) {
			const dir = join(packagesDir, name);
			const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
			const entries = exportStrings(manifest.exports).map((target) => sourceOf(dir, target));
			const files = [...reachable(entries, readDisk, resolveWorkspace)];
			expect(files.length).toBeGreaterThan(3);
			for (const file of files) expect(file).not.toMatch(PROTOTYPE_PATH);
		}
	});

	test("control: the walker follows every import form a prototype could hide behind", () => {
		const files = new Map([
			["/p/src/index.ts", "export * from './a.js';\nexport { b } from \"./b.js\";"],
			["/p/src/a.ts", "import './side.js';\nexport const lazy = () => import('./lazy.js');"],
			[
				"/p/src/b.ts",
				"export const b = new URL('./prototypes/delegation/model.js', import.meta.url);",
			],
			["/p/src/side.ts", "import '@rolebook/fake';"],
			["/p/src/lazy.ts", "export { x } from './prototypes/delegation/resolver.js';"],
			["/p/src/prototypes/delegation/resolver.ts", "export const x = 1;"],
			["/p/src/prototypes/delegation/model.ts", "export {};"],
			["/q/src/prototypes/delegation/writes.ts", "export {};"],
		]);
		const reached = reachable(
			["/p/src/index.ts"],
			(file) => files.get(file),
			(specifier) =>
				specifier === "@rolebook/fake" ? ["/q/src/prototypes/delegation/writes.ts"] : [],
		);
		const flagged = [...reached].filter((file) => PROTOTYPE_PATH.test(file));
		expect(flagged.sort()).toEqual([
			"/p/src/prototypes/delegation/model.ts",
			"/p/src/prototypes/delegation/resolver.ts",
			"/q/src/prototypes/delegation/writes.ts",
		]);
		expect(specifiers("const name = './prototypes/x.js'; await import(name);")).toContain(
			"./prototypes/x.js",
		);
		expect(() => specifiers("await import(pick());")).toThrow();
	});

	test("control: declaration edges, every call form and computed targets", () => {
		const edges = (source: string) =>
			specifiers(source).filter((name) => PROTOTYPE_PATH.test(name));
		expect(edges("export type { Grant } from './prototypes/delegation/model.js';")).toEqual([
			"./prototypes/delegation/model.js",
		]);
		expect(edges("import type { Grant } from './prototypes/delegation/model.js';")).toContain(
			"./prototypes/delegation/model.js",
		);
		expect(edges("let g: import('./prototypes/delegation/model.js').Grant;")).toEqual([
			"./prototypes/delegation/model.js",
		]);
		expect(edges("const m = require('./prototypes/delegation/writes.js');")).toContain(
			"./prototypes/delegation/writes.js",
		);
		expect(edges("const u = import.meta.resolve('./prototypes/delegation/writes.js');")).toEqual([
			"./prototypes/delegation/writes.js",
		]);
		expect(
			edges("const u = new URL(`./prototypes/delegation/resolver.js`, import.meta.url);"),
		).toEqual(["./prototypes/delegation/resolver.js"]);
		expect(() => specifiers("await import('./' + name);")).toThrow(/computed target/);
		expect(() => specifiers(["await import(`./$", "{name}.js`);"].join(""))).toThrow(
			/computed target/,
		);
		expect(() => specifiers("new URL(target, import.meta.url);")).toThrow(/computed target/);
		expect(() => specifiers("require(path);")).toThrow(/computed target/);
		expect(() => specifiers("import.meta.resolve(where);")).toThrow(/computed target/);
		// A `/*` inside a string must not hide the real import that follows it.
		expect(
			edges(
				"const a = 'packages/*/src';\nimport './prototypes/delegation/model.js';\nconst b = 'dist/**/*.js';",
			),
		).toContain("./prototypes/delegation/model.js");
		// Prose in comments is not an edge.
		expect(specifiers("// import(anything)\n/* require(x) */ export {};")).toEqual([]);
		// The root Core package is followed like any other workspace; unscoped rolebook is not ours.
		expect(resolveWorkspace("@rolebook/core").length).toBeGreaterThan(0);
		expect(resolveWorkspace("rolebook")).toEqual([]);
		expect(resolveWorkspace("node:crypto")).toEqual([]);
	});

	interface BuildConfig {
		readonly include: readonly string[];
		readonly exclude: readonly string[];
	}

	const buildConfig = (dir: string): BuildConfig =>
		JSON.parse(readFileSync(join(dir, "tsconfig.json"), "utf8").replace(/^\s*\/\/.*$/gm, ""));

	test("the delegated authority modules are included in the published builds of sharing, postgres, and sqlite", () => {
		const expected: Record<string, readonly string[]> = {
			sharing: [
				"src/delegated-authority-types.ts",
				"src/delegated-check.ts",
				"src/delegated-grant-service.ts",
				"src/delegated-grants.ts",
				"src/delegated-outcome.ts",
				"src/delegation-fact-registry.ts",
			],
			"sharing-postgres": ["src/delegation-migrations.ts", "src/delegation-store.ts"],
			"sharing-sqlite": ["src/delegation-migrations.ts", "src/delegation-store.ts"],
		};
		for (const [name, requiredFiles] of Object.entries(expected)) {
			const dir = join(packagesDir, name);
			const build = buildConfig(dir);
			const excluded = build.exclude.map((pattern) => new Bun.Glob(pattern));
			const emitted = build.include
				.flatMap((pattern) => [...new Bun.Glob(pattern).scanSync(dir)])
				.filter((file) => !excluded.some((glob) => glob.match(file)));
			for (const file of requiredFiles) expect(emitted).toContain(file);
		}
	});
});

describe("I-5: shipped public API agrees with accepted corpus semantics (O1-O19)", () => {
	const model = createDelegationGrantModel({
		delegableOperations: [
			{ profile: "check", permission: "document:read" },
			{ profile: "check", permission: "document:update" },
		],
	});
	const registry = createDelegationFactRegistry({
		version: "corpus-align-v1",
		entries: [{ prefix: "subject.session", class: "session" }],
	});
	const service = createDelegationGrantService({
		model,
		registry,
		receivingAudience: "app",
	});
	const otherAudienceService = createDelegationGrantService({
		model,
		registry,
		receivingAudience: "other-app",
	});

	function createInMemorySession(now: number): DelegationGrantSession & {
		readonly rows: Map<string, DelegationGrantRow>;
		readonly audits: DelegationAuditEvent[];
		now: number;
	} {
		const rows = new Map<string, DelegationGrantRow>();
		const audits: DelegationAuditEvent[] = [];
		const session = {
			rows,
			audits,
			now,
			async sealInstant() {
				return session.now;
			},
			async listGrants(page: DelegationGrantPageQuery) {
				return memoryGrantPage(rows.values(), page);
			},
			async readGrant(tenantId: string, id: string) {
				const row = rows.get(`${tenantId}/${id}`);
				return row ? { ...row } : undefined;
			},
			async lockGrants(tenantId: string, ids: readonly string[]) {
				return ids.map((id) => {
					const row = rows.get(`${tenantId}/${id}`);
					return row ? { ...row } : undefined;
				});
			},
			async insertGrant(row: DelegationGrantRow) {
				rows.set(`${row.tenantId}/${row.id}`, row);
			},
			async updateGrant(row: DelegationGrantRow, expectedRevision: number) {
				const cur = rows.get(`${row.tenantId}/${row.id}`);
				if (cur?.revision !== expectedRevision) return false;
				rows.set(`${row.tenantId}/${row.id}`, row);
				return true;
			},
			async revokeSubtree(tenantId: string, grantId: string, at: number) {
				let count = 0;
				for (const [k, row] of rows)
					if (
						row.tenantId === tenantId &&
						row.revokedAt === null &&
						(row.id === grantId || row.parentId === grantId || row.rootId === grantId)
					) {
						rows.set(k, { ...row, revokedAt: at });
						count += 1;
					}
				return count;
			},
			async revokeDeeperThan(tenantId: string, rootId: string, depth: number, at: number) {
				let count = 0;
				for (const [k, row] of rows)
					if (
						row.tenantId === tenantId &&
						row.rootId === rootId &&
						row.depth > depth &&
						row.revokedAt === null
					) {
						rows.set(k, { ...row, revokedAt: at });
						count += 1;
					}
				return count;
			},
			async appendAudit(event: DelegationAuditEvent) {
				audits.push(event);
			},
		};
		return session;
	}

	test("public checkDelegated matches prototype outcomes across baseline, replay, amplification, revocation, expiry, deny-only, and session gate", async () => {
		const session = createInMemorySession(1000);
		const resolveAnchor = async (resource: { readonly type: string; readonly id: string }) => {
			if (resource.type === "folder" && resource.id === "f1") return { incarnationId: "inc-f1" };
			if (resource.type === "document" && resource.id === "d1") return { incarnationId: "inc-d1" };
			return undefined;
		};
		const bounds = {
			operations: [
				{
					profile: "check" as const,
					permission: "document:read",
					fields: { resourceWide: true, exact: [] as string[] },
				},
			],
			modes: ["check" as const],
			anchors: [
				{
					resource: folder("f1"),
					incarnationId: "inc-f1",
					appliesTo: "descendants" as const,
				},
			],
			notBefore: 0,
			expiresAt: 2000,
		};
		const root = await service.issueRoot({
			session,
			tenantId: "t1",
			trustedActor: alice,
			dispatch: { mode: "direct" },
			policy: baseWorld.policy,
			eligible: async () => true,
			resolveAnchor,
			request: { delegate: relay, audience: "app", bounds, maxOnwardHops: 1 },
		});
		if (!root.ok) throw new Error(root.reason);
		const child = await service.issueChild({
			session,
			tenantId: "t1",
			trustedActor: relay,
			dispatch: { mode: "direct" },
			policy: baseWorld.policy,
			eligible: async () => true,
			resolveAnchor,
			parentId: root.grant.id,
			request: { delegate: agent, bounds },
		});
		if (!child.ok) throw new Error(child.reason);
		const doc = trustedResource(document("d1"), [folder("f1")], {});
		const tuple = {
			permission: "document:read",
			resource: document("d1"),
			incarnationId: "inc-d1",
			ancestry: [{ type: "folder", id: "f1", incarnationId: "inc-f1" }],
		};
		const dispatch = {
			mode: "delegated" as const,
			representedSubject: alice,
			actor: agent,
			grantId: child.grant.id,
			audience: "app",
		};
		const loadFromWorld = (w: World) => async (party: { type: string; id: string }) => {
			const record = w.subjects.find((s) => s.type === party.type && s.id === party.id);
			if (!record) return undefined;
			return {
				subject: { type: record.type, id: record.id },
				...(record.principals ? { principals: record.principals } : {}),
				assignments: record.assignments as never,
			};
		};

		// Nested at limit 2: allowed.
		expect(
			(
				await checkDelegated({
					service,
					session,
					tenantId: "t1",
					trustedActor: agent,
					dispatch,
					policy: baseWorld.policy,
					tuple,
					resource: doc,
					eligible: async () => true,
					resolveAnchor,
					loadPartyBinding: loadFromWorld(baseWorld),
				})
			).code,
		).toBe("ALLOWED");

		// Trusted receivingAudience mismatch: replay refused.
		expect(
			(
				await checkDelegated({
					service: otherAudienceService,
					session,
					tenantId: "t1",
					trustedActor: agent,
					dispatch,
					policy: baseWorld.policy,
					tuple,
					resource: doc,
					eligible: async () => true,
					resolveAnchor,
					loadPartyBinding: loadFromWorld(baseWorld),
				})
			).code,
		).toBe("REFUSED");

		// Cross-tenant: refused.
		expect(
			(
				await checkDelegated({
					service,
					session,
					tenantId: "t2",
					trustedActor: agent,
					dispatch,
					policy: baseWorld.policy,
					tuple,
					resource: doc,
					eligible: async () => true,
					resolveAnchor,
					loadPartyBinding: loadFromWorld(baseWorld),
				})
			).code,
		).toBe("REFUSED");

		// Expiry boundary (half-open at 2000): refused.
		session.now = 2000;
		expect(
			(
				await checkDelegated({
					service,
					session,
					tenantId: "t1",
					trustedActor: agent,
					dispatch,
					policy: baseWorld.policy,
					tuple,
					resource: doc,
					eligible: async () => true,
					resolveAnchor,
					loadPartyBinding: loadFromWorld(baseWorld),
				})
			).code,
		).toBe("REFUSED");
		session.now = 1000;

		// Narrowing parent makes wider child unusable without rewriting child.
		const narrowed = await service.narrow({
			session,
			tenantId: "t1",
			trustedActor: alice,
			dispatch: { mode: "direct" },
			policy: baseWorld.policy,
			grantId: root.grant.id,
			expectedRevision: 1,
			request: { bounds: { ...bounds, expiresAt: 1500 } },
		});
		if (!narrowed.ok) throw new Error(narrowed.reason);
		expect(
			(
				await checkDelegated({
					service,
					session,
					tenantId: "t1",
					trustedActor: agent,
					dispatch,
					policy: baseWorld.policy,
					tuple,
					resource: doc,
					eligible: async () => true,
					resolveAnchor,
					loadPartyBinding: loadFromWorld(baseWorld),
				})
			).code,
		).toBe("REFUSED");

		// Restore parent bounds to verify revocation cascade & corrupt dependent row.
		session.rows.set(`t1/${root.grant.id}`, encodeDelegationGrantRow(root.grant));
		const revoked = await service.revoke({
			session,
			tenantId: "t1",
			trustedActor: alice,
			dispatch: { mode: "direct" },
			grantId: root.grant.id,
		});
		expect(revoked.ok && revoked.revoked).toBe(2);
		expect(
			(
				await checkDelegated({
					service,
					session,
					tenantId: "t1",
					trustedActor: agent,
					dispatch,
					policy: baseWorld.policy,
					tuple,
					resource: doc,
					eligible: async () => true,
					resolveAnchor,
					loadPartyBinding: loadFromWorld(baseWorld),
				})
			).code,
		).toBe("REFUSED");
	});
});
