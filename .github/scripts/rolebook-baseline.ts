/**
 * Decision baseline evidence.
 *
 *   bun .github/scripts/rolebook-baseline.ts run <suite> <output-dir> [--configuration <name>]
 *   bun .github/scripts/rolebook-baseline.ts merge <input-dir> <output-dir> [--commit <sha>] [--require-complete]
 *
 * `run` executes one suite from the finite manifest below and writes one JSON record per case to
 * `<output-dir>/<suite>-<configuration>.jsonl`. `merge` left-joins every record found under
 * `<input-dir>` onto the manifest's expected cases and writes `matrix.json` and `matrix.md` from that
 * one sorted join.
 *
 * Both commands fail closed. Only an executed case whose observation matches its pinned expectation
 * passes. A case without a record stays unrun. A malformed, stale, dirty, duplicate, conflicting or
 * unknown record is reported and never passes, and records from another revision are never merged.
 * Documented-only and unsupported configurations are listed with their reasons and cannot pass.
 */
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { SQL } from "bun";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export const FORMAT = "rolebook-baseline/1";
const ROOT = resolve(import.meta.dir, "../..");

export type SuiteName = "G0" | "GF" | "GN" | "GR" | "GS" | "wide" | "resume";
export const SUITES: readonly SuiteName[] = ["G0", "GF", "GN", "GR", "GS", "wide", "resume"];
export type Status = "passed" | "failed" | "unrun";
export type Applicability = "required" | "documented-only" | "unsupported";

export interface Configuration {
	readonly name: string;
	readonly backend: "core" | "memory" | "postgresql" | "sqlite";
	readonly driver: string;
	readonly db: "none" | "postgresql" | "sqlite";
	readonly major: number | null;
	/** "C" is the C-order reference; "database" is the server's own non-C order. */
	readonly collation: "inapplicable" | "C" | "database";
	readonly image: string | null;
	readonly initdb: string | null;
	readonly applicability: Applicability;
	readonly reason: string | null;
}

export interface CaseSpec {
	readonly fixture: string;
	readonly seed: number;
	readonly caseId: string;
	readonly mode: string;
	readonly plan: string;
	readonly expect: "success" | "refusal";
	readonly expectedRefusalCode: string | null;
	readonly expected: Json;
	/** When true a passed record's actual value must equal `expected` exactly. */
	readonly exact: boolean;
	/** Why the case cannot execute yet. Its record must be unrun, and it does not count as required. */
	readonly pending: string | null;
}

export interface SuiteSpec {
	readonly suite: SuiteName;
	readonly package: string;
	readonly feature: string;
	readonly database: boolean;
	readonly reader: boolean;
	/** Workspace whose `pg` the suite loads, for the detected driver version. */
	readonly driverWorkspace: string | null;
	readonly fixtureFiles: readonly string[];
	readonly fixtureDigest: string;
	readonly setup: readonly (readonly string[])[];
	readonly commands: readonly (readonly string[])[];
	readonly configurations: readonly Configuration[];
	readonly cases: readonly CaseSpec[];
}

export interface BaselineRecord {
	readonly format: typeof FORMAT;
	readonly commit: string;
	readonly dirty: boolean;
	readonly suite: string;
	readonly configuration: string;
	readonly backend: string;
	readonly driver: string;
	readonly runtime: string;
	readonly fixture: string;
	readonly seed: number;
	readonly caseId: string;
	readonly package: string;
	readonly feature: string;
	readonly mode: string;
	readonly plan: string;
	readonly db: string;
	readonly major: number | null;
	readonly serverVersion: string | null;
	readonly encoding: string | null;
	readonly locale: string;
	readonly driverVersion: string | null;
	readonly runtimeRevision: string | null;
	readonly image: string | null;
	readonly fixtureDigest: string;
	readonly expect: "success" | "refusal";
	readonly expectedRefusalCode: string | null;
	readonly refusalCode: string | null;
	readonly expected: Json;
	readonly actual: Json;
	readonly attempts: number;
	readonly results: { readonly passed: number; readonly failed: number; readonly unrun: number };
	readonly status: Status;
	readonly reason: string | null;
}

// ---------------------------------------------------------------------------------------------
// Manifest
// ---------------------------------------------------------------------------------------------

/** Official multi-architecture postgres:<major>-alpine index digests, fixed for this baseline. */
export const POSTGRES_IMAGES: Readonly<Record<number, string>> = {
	13: "postgres:13-alpine@sha256:fb9065b6e3e213bdc07edd372a5b2a26245840b7fb65d1fd8b6700106d51805c",
	14: "postgres:14-alpine@sha256:e7d9e6aac7fe3232f7661da103aebc0ce38b04105b46af5e9edd5ef6bc343f20",
	15: "postgres:15-alpine@sha256:9b8a3e9df409af98166c2faa940273f65a7a09fe4d5639c12027106aaaf3f8c1",
	16: "postgres:16-alpine@sha256:e7642ac3e515e24afb33f63eb6a21f3326e4c0ae6110129f5ef206ee48502c93",
	17: "postgres:17-alpine@sha256:84962f84a57fd2e6333de040999ad81cb6497e10bbf428579955fec06c5db325",
	18: "postgres:18-alpine@sha256:8b91ad9fee480dd9c050dd82285299bd6922db2a7cf19afb00fdb936ec561ce5",
};
export const C_REFERENCE_INITDB = "--locale=C --encoding=UTF8";

const core: Configuration = {
	name: "default",
	backend: "core",
	driver: "none",
	db: "none",
	major: null,
	collation: "inapplicable",
	image: null,
	initdb: null,
	applicability: "required",
	reason: null,
};

function postgresConfigurations(): Configuration[] {
	const configurations: Configuration[] = [];
	for (const major of [13, 14, 15, 16, 17, 18]) {
		configurations.push({
			name: `pg${major}`,
			backend: "postgresql",
			driver: "pg",
			db: "postgresql",
			major,
			collation: "database",
			image: POSTGRES_IMAGES[major] ?? null,
			initdb: null,
			applicability: "required",
			reason: null,
		});
	}
	configurations.push({
		name: "pg18-c",
		backend: "postgresql",
		driver: "pg",
		db: "postgresql",
		major: 18,
		collation: "C",
		image: POSTGRES_IMAGES[18] ?? null,
		initdb: C_REFERENCE_INITDB,
		applicability: "required",
		reason: null,
	});
	return configurations;
}

function listed(
	name: string,
	backend: Configuration["backend"],
	driver: string,
	applicability: Exclude<Applicability, "required">,
	reason: string,
): Configuration {
	return {
		name,
		backend,
		driver,
		db: backend === "postgresql" || backend === "sqlite" ? backend : "none",
		major: null,
		collation: "inapplicable",
		image: null,
		initdb: null,
		applicability,
		reason,
	};
}

const SQLITE_SHARING =
	"SQLite Sharing (3.37+ with JSON, STRICT tables, foreign keys on every connection and file-backed WAL) is documented";
const NO_SQLITE_QUERY =
	"@rolebook/query-postgres is PostgreSQL-only; there is no SQLite Query backend and this baseline adds none";

function single(
	fixture: string,
	caseId: string,
	mode: string,
	plan: string,
	expected: Json,
	options: Partial<
		Pick<CaseSpec, "seed" | "expect" | "expectedRefusalCode" | "exact" | "pending">
	> = {},
): CaseSpec {
	return {
		fixture,
		seed: options.seed ?? 0,
		caseId,
		mode,
		plan,
		expect: options.expect ?? "success",
		expectedRefusalCode: options.expectedRefusalCode ?? null,
		expected,
		exact: options.exact ?? true,
		pending: options.pending ?? null,
	};
}

const tests = (count: number): Json => ({ tests: count, failures: 0, skipped: 0 });

/** bun test case names that individual cases are read from. */
const GR_TESTS: Readonly<Record<string, string>> = {
	"GR/watchers/forward": "independent qualified watchers oracle, reverse=false",
	"GR/watchers/reverse": "independent qualified watchers oracle, reverse=true",
	"GR/contacts/forward": "independent qualified contacts oracle, reverse=false",
	"GR/contacts/reverse": "independent qualified contacts oracle, reverse=true",
};
const GS_TESTS: Readonly<Record<string, string>> = {
	"gs.flat.environment":
		"environment: UTF-8, the actual collation recorded, one search path on every connection",
	"gs.flat.candidate-stream":
		"legacy candidate stream: all 13,000 IDs in order, the expired prefix included",
	"gs.flat.list-accessible":
		"listAccessible at limit 25: empty first page, then 3001-3025, 3026-3050, 10,000 grants in order",
	"gs.flat.core-parity":
		"real Core on each row's effective assignments agrees with the interval and the listing",
	"gs.flat.no-prefix": "candidates and the first page start at proj_03001",
	"gs.flat.control.missing-owner":
		"an expired-only resource without its owner row: explicit legacy failure",
	"gs.flat.control.throwing-decoder":
		"a throwing decoder on an expired-only row: explicit legacy failure",
};
const GS_EXPECTED: Readonly<Record<string, Json>> = {
	"gs.flat.environment": "UTF8",
	"gs.flat.candidate-stream": { count: 13000, first: "proj_00001", last: "proj_13000" },
	"gs.flat.list-accessible": {
		grants: 10000,
		firstPage: "empty+continuation",
		second: "3001-3025",
		third: "3026-3050",
	},
	"gs.flat.core-parity": { grants: 10000, ignoringExpiry: 13000 },
	"gs.flat.no-prefix": { candidates: 10000, firstPage: "3001-3025" },
	"gs.flat.control.missing-owner": "AccessListingUnavailableError:snapshot_unavailable",
	"gs.flat.control.throwing-decoder": "AccessListingUnavailableError:snapshot_unavailable",
};
const GS_REFUSALS = new Set(["gs.flat.control.missing-owner", "gs.flat.control.throwing-decoder"]);
const WIDE_PLANS = ["checked", "domain", "occurring"] as const;
const WIDE_HAND = ["hand", "deniedOnly", "oneMatch"] as const;
const WIDE_HAND_TEST =
	"wider parity: hand, deniedOnly and one-match on checked, domain and occurring";
const WIDE_SEED_TEST = "wider parity: seeds 1 through 8 on checked, domain and occurring";
const WIDE_SEEDS = [1, 2, 3, 4, 5, 6, 7, 8];
const wideMode = (plan: string) =>
	plan === "checked" ? "point+list+projection" : "point+list+select+aggregate";
const RESUME_TESTS: Readonly<Record<string, string>> = {
	"resume/staged-change":
		"memory adapter: a staged access change keeps every stage's walk equal to its point checks",
	"resume/identity-control":
		"memory adapter: an identity that ignores the team removal fails the staged change",
};
const G0_TEST_FILES = [
	"packages/sharing-testkit/tests/decision-contract-conformance.test.ts",
	"packages/sharing-testkit/tests/decision-contract-decoder.test.ts",
	"packages/sharing-testkit/tests/decision-contract-recursive-boundary.test.ts",
	"tests/v4-canonical-snapshots.test.ts",
	"tests/v4-decision-event.test.ts",
	"tests/v4-explain-path.test.ts",
	"tests/v4-field-overlap.test.ts",
	"tests/v4-field-projection.test.ts",
	"tests/v4-recursive-ancestry-v1.test.ts",
];
const BUILD = ["bun", "run", "build"];
const BUILD_PACKAGES = ["bun", "run", "build:packages"];
const STRICT_PENDING =
	"unexecuted: the private strict compiler is not built, so the 75 strict checks have not run (strictExecuted 0)";

export const MANIFEST: readonly SuiteSpec[] = [
	{
		suite: "G0",
		package: "core",
		feature: "decision contract and precedence",
		database: false,
		reader: false,
		driverWorkspace: null,
		fixtureFiles: [
			"tests/rolebook-baseline/precedence.json",
			"tests/rolebook-baseline/precedence.mjs",
		],
		fixtureDigest: "sha256:0a7febd2d833f84670ff7f7979f7770106affe940f8329da4b41e1299cfab75a",
		setup: [BUILD, BUILD_PACKAGES],
		commands: [
			[
				"bun",
				"packages/sharing-testkit/prototypes/decision-contract/cli/generate-fixtures.ts",
				"--check",
			],
			["bun", "test", ...G0_TEST_FILES],
			["bun", "tests/rolebook-baseline/precedence.mjs"],
		],
		configurations: [core],
		cases: [
			single("G0/fixtures", "g0.fixtures", "corpus", "core", { files: 1712 }),
			single("G0/conformance", "g0.conformance", "point", "core", {
				tests: 128,
				failures: 0,
				skipped: 0,
				vectors: 1710,
				probes: 644,
			}),
			single("G0/precedence", "g0.precedence", "point", "core", {
				decisions: 20,
				projections: 2,
				getterCalls: 0,
				traceLimit: 64,
			}),
			single("G0/precedence-sensitivity", "g0.precedence.sensitivity", "point", "core", {
				exit: "nonzero",
				completed: false,
				originalsUnchanged: true,
				copiesRemoved: true,
			}),
		],
	},
	{
		suite: "GF",
		package: "core",
		feature: "strict fact points",
		database: false,
		reader: false,
		driverWorkspace: null,
		fixtureFiles: [
			"tests/rolebook-baseline/strict-cases.json",
			"tests/rolebook-baseline/strict-cases.mjs",
		],
		fixtureDigest: "sha256:33b99155e15f52803883c0020f6888aef0999a3ef85e0c2a14f0fc67570f8512",
		setup: [BUILD],
		commands: [["bun", "tests/rolebook-baseline/strict-cases.mjs"]],
		configurations: [core],
		cases: [
			single("GF/strict-cases", "gf.strict-cases", "point", "core", {
				baseline: 75,
				expectedCore: 45,
				expectedRefusal: 30,
				strictExecuted: 0,
			}),
			single(
				"GF/strict-executed",
				"gf.strict-executed",
				"point",
				"strict",
				{ strictExecuted: 75 },
				{
					pending: STRICT_PENDING,
				},
			),
		],
	},
	{
		suite: "GN",
		package: "core",
		feature: "int4 comparisons",
		database: false,
		reader: false,
		driverWorkspace: null,
		fixtureFiles: ["tests/rolebook-baseline/int4.json", "tests/rolebook-baseline/int4.test.ts"],
		fixtureDigest: "sha256:45358d522fd7263750d44d8871fc9bae9716ebeacde6549697b3f59c14ead54f",
		setup: [BUILD],
		commands: [["bun", "test", "tests/rolebook-baseline/int4.test.ts"]],
		configurations: [core],
		cases: [
			single("GN/numeric", "gn.numeric", "point", "core", tests(32)),
			single("GN/ordered-swap", "gn.ordered-swap", "list", "core", "passed"),
		],
	},
	{
		suite: "GR",
		package: "query-postgres",
		feature: "relationship parity",
		database: true,
		reader: true,
		driverWorkspace: "packages/query-postgres",
		fixtureFiles: ["packages/query-postgres/tests/relationship-oracle.test.ts"],
		fixtureDigest: "sha256:69b4278387755ed8f3a80ca8d015a0b5503fa225e31cba81b10d80a4b67cfd88",
		setup: [BUILD],
		commands: [["bun", "test", "packages/query-postgres/tests/relationship-oracle.test.ts"]],
		configurations: [
			...postgresConfigurations(),
			listed("sqlite", "sqlite", "none", "unsupported", NO_SQLITE_QUERY),
		],
		cases: [
			...Object.keys(GR_TESTS).map((fixture) =>
				single(
					fixture,
					fixture.toLowerCase().replaceAll("/", "."),
					"point+list",
					"checked+domain+occurring",
					"passed",
				),
			),
			single("GR/tests", "gr.tests", "point+list", "checked+domain+occurring", tests(4)),
		],
	},
	{
		suite: "GS",
		package: "sharing-postgres",
		feature: "legacy strict Sharing listing",
		database: true,
		reader: false,
		driverWorkspace: "packages/sharing-postgres",
		fixtureFiles: [
			"packages/sharing-postgres/tests/baseline/flat.ts",
			"packages/sharing-postgres/tests/baseline/flat.integration.test.ts",
		],
		fixtureDigest: "sha256:2e7fb1a1ef836ddf849c226eccc6d10c19072253e30be0796808f855c064a244",
		setup: [
			BUILD,
			["bun", "run", "--cwd", "packages/guardrails", "build"],
			["bun", "run", "--cwd", "packages/sharing", "build"],
		],
		commands: [
			[
				"bun",
				"test",
				"--timeout",
				"180000",
				"packages/sharing-postgres/tests/baseline/flat.integration.test.ts",
			],
		],
		configurations: [
			...postgresConfigurations(),
			listed(
				"sqlite-bun",
				"sqlite",
				"bun:sqlite",
				"documented-only",
				`${SQLITE_SHARING}, but the flat legacy baseline exists only for PostgreSQL`,
			),
			listed(
				"sqlite-libsql",
				"sqlite",
				"@libsql/client",
				"documented-only",
				`${SQLITE_SHARING} for local libSQL, but the flat legacy baseline exists only for PostgreSQL`,
			),
		],
		cases: [
			...Object.keys(GS_TESTS).map((caseId) =>
				single(
					`GS/${caseId.slice("gs.flat.".length)}`,
					caseId,
					caseId === "gs.flat.candidate-stream" ? "candidates" : "list",
					"legacy",
					GS_EXPECTED[caseId] ?? null,
					GS_REFUSALS.has(caseId)
						? { expect: "refusal", expectedRefusalCode: "snapshot_unavailable", exact: false }
						: { exact: false },
				),
			),
			single("GS/tests", "gs.tests", "list", "legacy", tests(8)),
		],
	},
	{
		suite: "wide",
		package: "query-postgres",
		feature: "wider seeded parity",
		database: true,
		reader: true,
		driverWorkspace: "packages/query-postgres",
		fixtureFiles: [
			"packages/query-postgres/tests/wider-compare.ts",
			"packages/query-postgres/tests/wider-parity.test.ts",
		],
		fixtureDigest: "sha256:d7d0cdf48bff8b25b1f95ff91134ded257c6e747c510af306258415840cf221b",
		setup: [BUILD, ["bun", "run", "--cwd", "packages/query-testkit", "build"]],
		commands: [
			["bun", "test", "packages/query-postgres/tests/wider-parity.test.ts", "--timeout", "30000"],
		],
		configurations: [
			...postgresConfigurations(),
			listed("sqlite", "sqlite", "none", "unsupported", NO_SQLITE_QUERY),
		],
		cases: [
			...WIDE_HAND.flatMap((name) =>
				WIDE_PLANS.map((plan) =>
					single(`wide/${name}/${plan}`, `wide.${name}.${plan}`, wideMode(plan), plan, {
						findings: [],
						refusals: [],
					}),
				),
			),
			single(
				"wide/budget/checked",
				"wide.budget.checked",
				"list+count",
				"checked",
				{ pages: 2, count: "BUDGET_EXCEEDED", pageWithTotal: "BUDGET_EXCEEDED" },
				{ expect: "refusal", expectedRefusalCode: "BUDGET_EXCEEDED" },
			),
			...WIDE_PLANS.flatMap((plan) =>
				WIDE_SEEDS.map((seed) =>
					single(
						`wide/seed/${plan}`,
						`wide.seed.${plan}.${seed}`,
						wideMode(plan),
						plan,
						{ findings: [], refusals: [] },
						{ seed },
					),
				),
			),
			single("wide/tests", "wide.tests", "point+list", "checked+domain+occurring", tests(11)),
		],
	},
	{
		suite: "resume",
		package: "sharing",
		feature: "staged access change across a resumed listing",
		database: false,
		reader: false,
		driverWorkspace: null,
		fixtureFiles: ["packages/sharing-testkit/tests/baseline-resume.test.ts"],
		fixtureDigest: "sha256:3c96ddc38bef00405a3d3cafee6afac86a8b25580e853582300819cc5a5e29e7",
		setup: [BUILD, ["bun", "run", "--cwd", "packages/sharing", "build"]],
		commands: [["bun", "test", "packages/sharing-testkit/tests/baseline-resume.test.ts"]],
		configurations: [
			{ ...core, name: "memory", backend: "memory" },
			listed(
				"postgresql",
				"postgresql",
				"pg",
				"documented-only",
				"Sharing on PostgreSQL is documented, but the staged resume test runs only on the memory adapter; no SQL resume is claimed",
			),
			listed(
				"sqlite-bun",
				"sqlite",
				"bun:sqlite",
				"documented-only",
				`${SQLITE_SHARING} (named authorized queries need a Bun worker), but the staged resume test runs only on the memory adapter; no SQL resume is claimed`,
			),
			listed(
				"sqlite-libsql",
				"sqlite",
				"@libsql/client",
				"documented-only",
				`${SQLITE_SHARING} for local libSQL, but the staged resume test runs only on the memory adapter; no SQL resume is claimed`,
			),
		],
		cases: [
			...Object.keys(RESUME_TESTS).map((fixture) =>
				single(fixture, fixture.replace("/", "."), "list+resume", "memory", "passed"),
			),
			single("resume/tests", "resume.tests", "list+resume", "memory", tests(2)),
		],
	},
];

export function suiteSpec(suite: string, manifest: readonly SuiteSpec[] = MANIFEST): SuiteSpec {
	const spec = manifest.find((s) => s.suite === suite);
	if (!spec) throw new Error(`Unknown suite. Use one of ${SUITES.join(", ")}.`);
	return spec;
}

/** The pinned runtime, from package.json packageManager. */
export function pinnedRuntime(root = ROOT): string {
	const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
		packageManager?: string;
	};
	const version = /^bun@(\d+\.\d+\.\d+)$/.exec(manifest.packageManager ?? "")?.[1];
	if (!version) throw new Error("package.json packageManager must pin an exact bun@x.y.z version");
	return `bun ${version}`;
}

/** sha256 over each fixture file's repository path and bytes, in manifest order. */
export function fixtureDigest(files: readonly string[], root = ROOT): string {
	const hash = createHash("sha256");
	for (const file of files) {
		hash.update(file);
		hash.update("\0");
		hash.update(readFileSync(join(root, file)));
		hash.update("\0");
	}
	return `sha256:${hash.digest("hex")}`;
}

// ---------------------------------------------------------------------------------------------
// Pure helpers shared by run and merge
// ---------------------------------------------------------------------------------------------

function canonical(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (value !== null && typeof value === "object") {
		const entries = Object.entries(value as Record<string, unknown>)
			.filter(([, v]) => v !== undefined)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
		return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
	}
	return JSON.stringify(value);
}

export function sameJson(a: unknown, b: unknown): boolean {
	return canonical(a) === canonical(b);
}

function compare(a: string | number, b: string | number): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

// Do not try to parse a credential boundary inside a diagnostic. In particular,
// whitespace and separators may already have been escaped by an upstream tool.
export function redact(text: string): string {
	if (/(?:postgres(?:ql)?|mysql|libsql|https?):[\\/]|password|passwd|pwd|token|secret/i.test(text))
		return "[redacted]";
	const host = hostname();
	return host.length > 3 ? text.split(host).join("[host]") : text;
}

function safeField(_key: string, value: unknown): unknown {
	return typeof value === "string" ? redact(value) : value;
}

export interface ExpectedCase {
	readonly key: string;
	readonly suite: SuiteSpec;
	readonly configuration: Configuration;
	readonly spec: CaseSpec;
	readonly runtime: string;
}

export function recordKey(r: {
	readonly suite: string;
	readonly configuration: string;
	readonly backend: string;
	readonly driver: string;
	readonly runtime: string;
	readonly fixture: string;
	readonly seed: number;
}): string {
	return JSON.stringify([
		r.suite,
		r.configuration,
		r.backend,
		r.driver,
		r.runtime,
		r.fixture,
		r.seed,
	]);
}

/** Every case the manifest expects, for every listed configuration. */
export function expectedKeys(
	manifest: readonly SuiteSpec[] = MANIFEST,
	runtime = pinnedRuntime(),
): ExpectedCase[] {
	const out: ExpectedCase[] = [];
	for (const suite of manifest)
		for (const configuration of suite.configurations)
			for (const spec of suite.cases)
				out.push({
					key: recordKey({
						suite: suite.suite,
						configuration: configuration.name,
						backend: configuration.backend,
						driver: configuration.driver,
						runtime,
						fixture: spec.fixture,
						seed: spec.seed,
					}),
					suite,
					configuration,
					spec,
					runtime,
				});
	return out;
}

const RECORD_FIELDS: Readonly<Record<keyof BaselineRecord, (v: unknown) => boolean>> = {
	format: (v) => v === FORMAT,
	commit: (v) => typeof v === "string" && /^[0-9a-f]{40}$/.test(v),
	dirty: (v) => typeof v === "boolean",
	suite: (v) => typeof v === "string" && v !== "",
	configuration: (v) => typeof v === "string" && v !== "",
	backend: (v) => typeof v === "string" && v !== "",
	driver: (v) => typeof v === "string" && v !== "",
	runtime: (v) => typeof v === "string" && v !== "",
	fixture: (v) => typeof v === "string" && v !== "",
	seed: (v) => Number.isSafeInteger(v) && (v as number) >= 0,
	caseId: (v) => typeof v === "string" && v !== "",
	package: (v) => typeof v === "string",
	feature: (v) => typeof v === "string",
	mode: (v) => typeof v === "string",
	plan: (v) => typeof v === "string",
	db: (v) => typeof v === "string",
	major: (v) => v === null || Number.isSafeInteger(v),
	serverVersion: (v) => v === null || typeof v === "string",
	encoding: (v) => v === null || typeof v === "string",
	locale: (v) => typeof v === "string" && v !== "",
	driverVersion: (v) => v === null || typeof v === "string",
	runtimeRevision: (v) => v === null || typeof v === "string",
	image: (v) => v === null || typeof v === "string",
	fixtureDigest: (v) => typeof v === "string" && /^sha256:[0-9a-f]{64}$/.test(v),
	expect: (v) => v === "success" || v === "refusal",
	expectedRefusalCode: (v) => v === null || typeof v === "string",
	refusalCode: (v) => v === null || typeof v === "string",
	expected: () => true,
	actual: () => true,
	attempts: (v) => Number.isSafeInteger(v) && (v as number) >= 0,
	results: (v) => {
		if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
		const keys = Object.keys(v).sort();
		return (
			sameJson(keys, ["failed", "passed", "unrun"]) &&
			Object.values(v).every((n) => Number.isSafeInteger(n) && (n as number) >= 0)
		);
	},
	status: (v) => v === "passed" || v === "failed" || v === "unrun",
	reason: (v) => v === null || (typeof v === "string" && v !== ""),
};

/** Parses one JSONL line into a record, or explains why it is malformed. */
export function parseRecord(text: string): { record: BaselineRecord } | { error: string } {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return { error: "not JSON" };
	}
	if (value === null || typeof value !== "object" || Array.isArray(value))
		return { error: "not a JSON object" };
	const fields = Object.keys(RECORD_FIELDS);
	for (const key of Object.keys(value))
		if (!fields.includes(key)) return { error: "unknown field [redacted]" };
	for (const [key, valid] of Object.entries(RECORD_FIELDS)) {
		if (!(key in value)) return { error: `missing field ${key}` };
		if (!valid((value as Record<string, unknown>)[key])) return { error: `invalid field ${key}` };
	}
	return { record: value as BaselineRecord };
}

// ---------------------------------------------------------------------------------------------
// Merge
// ---------------------------------------------------------------------------------------------

export interface RecordInput {
	/** Repository-independent origin such as "G0-default.jsonl:3", used only for malformed lines. */
	readonly origin: string;
	readonly text: string;
}

export type RowStatus = Status | "documented-only" | "unsupported";

export interface MatrixRow {
	readonly configuration: string;
	readonly suite: string;
	readonly fixture: string;
	readonly seed: number;
	readonly caseId: string;
	readonly backend: string;
	readonly driver: string;
	readonly runtime: string;
	readonly plan: string;
	readonly mode: string;
	readonly applicability: Applicability | "pending";
	readonly expect: string;
	readonly expectedRefusalCode: string | null;
	readonly refusalCode: string | null;
	readonly status: RowStatus;
	readonly reason: string | null;
	readonly expected: Json;
	readonly actual: Json;
	readonly serverVersion: string | null;
	readonly encoding: string | null;
	readonly locale: string | null;
	readonly driverVersion: string | null;
	readonly runtimeRevision: string | null;
	readonly image: string | null;
	readonly fixtureDigest: string;
}

export interface GroupSummary {
	readonly suite: string;
	readonly configuration: string;
	readonly backend: string;
	readonly driver: string;
	readonly applicability: Applicability;
	readonly state: "complete" | "failed" | "incomplete" | "documented-only" | "unsupported";
	readonly reason: string | null;
	readonly required: number;
	readonly passed: number;
	readonly failed: number;
	readonly unrun: number;
	readonly pending: number;
	readonly detected: readonly string[];
}

export interface Matrix {
	readonly format: "rolebook-baseline-matrix/1";
	readonly commit: string;
	readonly complete: boolean;
	readonly counts: Readonly<Record<RowStatus, number>>;
	readonly problems: readonly string[];
	readonly groups: readonly GroupSummary[];
	readonly rows: readonly MatrixRow[];
}

function describeKey(e: { suite: string; configuration: string; fixture: string; seed: number }) {
	return `${e.suite} ${e.configuration} ${e.fixture}#${e.seed}`;
}

/** The flat suite reports measured totals separately from its hand-written interval. */
function matchesObservation(spec: CaseSpec, actual: Json): boolean {
	if (spec.exact) return sameJson(actual, spec.expected);
	switch (spec.caseId) {
		case "gs.flat.list-accessible":
			return sameJson(actual, { grants: 10000, pages: 401, emptyPages: 1 });
		case "gs.flat.core-parity":
			return sameJson(actual, { grants: 10000, listingCompared: true });
		case "gs.flat.no-prefix":
			return sameJson(actual, { candidates: 10000, firstPage: 25 });
		case "gs.flat.control.throwing-decoder":
			return (
				!!actual &&
				typeof actual === "object" &&
				!Array.isArray(actual) &&
				Object.keys(actual).length === 2 &&
				actual.outcome === spec.expected &&
				typeof actual.decoderCalls === "number" &&
				Number.isSafeInteger(actual.decoderCalls) &&
				actual.decoderCalls > 0
			);
		default:
			return sameJson(actual, spec.expected);
	}
}

function refusal(value: unknown): string | null {
	if (value === null) return null;
	return typeof value === "string" && /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(value)
		? value
		: "[redacted]";
}

function validCodes(value: unknown): value is string[] {
	return (
		Array.isArray(value) &&
		value.length <= 64 &&
		value.every(
			(code) =>
				typeof code === "string" &&
				/^(?:point|list|projection|select|aggregate):[A-Z_]{1,64}$/.test(code),
		)
	);
}

// Keep useful failing counts and codes, without copying arbitrary artifact fields.
function reportedObservation(spec: CaseSpec, actual: Json): Json {
	if (matchesObservation(spec, actual)) return actual;
	if (typeof actual === "string" && ["missing", "duplicate", "failed", "skipped"].includes(actual))
		return actual;
	if (!isObject(actual) || !isObject(spec.expected)) return null;
	const shape = spec.expected;
	if (!sameJson(Object.keys(shape).sort(), Object.keys(actual).sort())) return null;
	for (const [name, value] of Object.entries(actual)) {
		const expected = shape[name];
		if (value === null || value === expected) continue;
		if (typeof expected === "number" && Number.isSafeInteger(value)) continue;
		if (typeof expected === "boolean" && typeof value === "boolean") continue;
		if (Array.isArray(expected) && validCodes(value)) continue;
		return null;
	}
	return actual;
}

/** Problems with a passed record's own claims, or null when it is self-consistent. */
function contradiction(record: BaselineRecord, expected: ExpectedCase): string | null {
	const { spec, configuration } = expected;
	if (record.reason !== null) return "a passed record carries a reason";
	if (record.attempts < 1) return "passed without an executed attempt";
	if (record.results.failed !== 0 || record.results.unrun !== 0 || record.results.passed < 1)
		return "passed with failed, unrun or no results";
	const wanted = spec.expected;
	const tests =
		wanted &&
		typeof wanted === "object" &&
		!Array.isArray(wanted) &&
		typeof wanted.tests === "number"
			? wanted.tests
			: 1;
	if (record.results.passed !== tests || record.attempts !== 1)
		return "passed with inconsistent attempt or result counts";
	if (spec.expect === "success" && record.refusalCode !== null)
		return `unexpected refusal ${refusal(record.refusalCode)}`;
	if (spec.expect === "refusal" && record.refusalCode !== spec.expectedRefusalCode)
		return `refusal ${String(refusal(record.refusalCode))} instead of ${String(spec.expectedRefusalCode)}`;
	if (!matchesObservation(spec, record.actual))
		return "observation differs from the expected values";
	if (configuration.db === "postgresql") {
		if (record.serverVersion === null) return "no detected server version";
		if (
			!record.serverVersion.startsWith(`${configuration.major}.`) ||
			!/^\d+\.\d+(?: \([a-zA-Z0-9 .+:_~/,-]+\))?$/.test(record.serverVersion)
		)
			return "wrong PostgreSQL server version";
		if (
			record.encoding !== "UTF8" ||
			!record.driverVersion ||
			!/^\d+\.\d+\.\d+$/.test(record.driverVersion) ||
			!/^([cib]):[a-zA-Z0-9_.@-]+\/[a-zA-Z0-9_.@-]+$/.test(record.locale)
		)
			return "missing or incompatible database metadata";
		if (record.image !== null && record.image !== configuration.image)
			return "unexpected database image";
		const isC = /^[cb]:(C|POSIX)\//.test(record.locale);
		if (configuration.collation === "C" && !isC) return `C-order reference ran on ${record.locale}`;
		if (configuration.collation === "database" && isC)
			return `database-order run observed the C reference collation ${record.locale}`;
	}
	return null;
}

/** Fields a record must share with the manifest; a difference means the record is stale. */
function staleField(record: BaselineRecord, expected: ExpectedCase): string | null {
	const { suite, configuration, spec } = expected;
	const pairs: [string, unknown, unknown][] = [
		["caseId", record.caseId, spec.caseId],
		["package", record.package, suite.package],
		["feature", record.feature, suite.feature],
		["mode", record.mode, spec.mode],
		["plan", record.plan, spec.plan],
		["db", record.db, configuration.db],
		["major", record.major, configuration.major],
		["expect", record.expect, spec.expect],
		["expectedRefusalCode", record.expectedRefusalCode, spec.expectedRefusalCode],
		["expected", record.expected, spec.expected],
	];
	for (const [name, actual, wanted] of pairs)
		if (!sameJson(actual, wanted)) return `${name} differs from the manifest`;
	return null;
}

/**
 * Left-joins records onto the expected cases. The result depends only on the multiset of inputs,
 * never on their arrival order.
 */
export function mergeRows(
	expected: readonly ExpectedCase[],
	inputs: readonly RecordInput[],
	options: { readonly commit: string },
): Matrix {
	const problems: string[] = [];
	const byKey = new Map<string, BaselineRecord[]>();
	for (const input of inputs) {
		const parsed = parseRecord(input.text);
		if ("error" in parsed) {
			problems.push(`malformed record at ${input.origin}: ${parsed.error}`);
			continue;
		}
		const key = recordKey(parsed.record);
		const list = byKey.get(key) ?? [];
		list.push(parsed.record);
		byKey.set(key, list);
	}
	const known = new Set(expected.map((e) => e.key));
	for (const [key, records] of byKey)
		if (!known.has(key))
			for (const record of records)
				problems.push(
					`unknown record ${describeKey(record)} (${record.backend}, ${record.driver}, ${record.runtime})`,
				);

	const rows: MatrixRow[] = [];
	for (const e of expected) {
		const records = byKey.get(e.key) ?? [];
		const { suite, configuration, spec } = e;
		const pending = spec.pending !== null;
		const label = describeKey({ suite: suite.suite, configuration: configuration.name, ...spec });
		let status: RowStatus;
		let reason: string | null;
		let record: BaselineRecord | null = null;
		if (configuration.applicability !== "required") {
			status = configuration.applicability;
			reason = configuration.reason;
			if (records.length)
				problems.push(`${label}: record for a ${configuration.applicability} configuration`);
		} else if (records.length === 0) {
			status = "unrun";
			reason = pending ? spec.pending : "no record: the job or its artifact is missing";
		} else if (records.length > 1) {
			const statuses = [...new Set(records.map((r) => r.status))].sort();
			const conflicting = new Set(records.map(canonical)).size > 1;
			status = "failed";
			reason = `${records.length} ${conflicting ? "conflicting" : "duplicate"} records (${statuses.join(", ")})`;
			problems.push(`${label}: ${reason}`);
		} else {
			const only = records[0] as BaselineRecord;
			const stale = staleField(only, e);
			if (only.commit !== options.commit) {
				status = "unrun";
				reason = `rejected: record from revision ${only.commit}, not ${options.commit}`;
				problems.push(`${label}: wrong revision ${only.commit}`);
			} else if (only.dirty) {
				status = "unrun";
				reason = "rejected: the tested tree had uncommitted tracked changes";
				problems.push(`${label}: dirty tree`);
			} else if (only.fixtureDigest !== suite.fixtureDigest) {
				status = "unrun";
				reason = `rejected: stale fixture digest ${only.fixtureDigest}`;
				problems.push(`${label}: stale fixture digest`);
			} else if (stale !== null) {
				status = "unrun";
				reason = `rejected: ${stale}`;
				problems.push(`${label}: record contradicts the manifest: ${stale}`);
			} else if (pending) {
				if (
					only.status !== "unrun" ||
					only.attempts !== 0 ||
					!sameJson(only.results, { passed: 0, failed: 0, unrun: 1 }) ||
					only.refusalCode !== null ||
					(only.actual !== null && !sameJson(only.actual, { strictExecuted: 0 }))
				) {
					status = "failed";
					reason = "the record claims execution of a pending case";
					problems.push(`${label}: ${reason}`);
				} else {
					record = only;
					status = "unrun";
					reason = spec.pending;
				}
			} else if (only.status === "passed") {
				record = only;
				const broken = contradiction(only, e);
				status = broken === null ? "passed" : "failed";
				reason = broken === null ? null : `contradictory passed record: ${broken}`;
				if (broken !== null) problems.push(`${label}: ${reason}`);
			} else {
				record = only;
				status = only.status;
				reason = redact(only.reason ?? `${only.status} without a reason`);
			}
		}
		rows.push({
			configuration: configuration.name,
			suite: suite.suite,
			fixture: spec.fixture,
			seed: spec.seed,
			caseId: spec.caseId,
			backend: configuration.backend,
			driver: configuration.driver,
			runtime: e.runtime,
			plan: spec.plan,
			mode: spec.mode,
			applicability:
				configuration.applicability === "required" && pending
					? "pending"
					: configuration.applicability,
			expect: spec.expect,
			expectedRefusalCode: spec.expectedRefusalCode,
			refusalCode: refusal(record?.refusalCode ?? null),
			status,
			reason,
			expected: spec.expected,
			// Do not forward arbitrary observations from a rejected artifact.
			actual: record ? reportedObservation(spec, record.actual) : null,
			serverVersion: record?.serverVersion ?? null,
			encoding: record?.encoding ?? null,
			locale: record?.locale ?? null,
			driverVersion: record?.driverVersion ?? null,
			runtimeRevision: record?.runtimeRevision ?? null,
			image: record?.image ?? null,
			fixtureDigest: suite.fixtureDigest,
		});
	}
	rows.sort(
		(a, b) =>
			compare(a.configuration, b.configuration) ||
			compare(a.suite, b.suite) ||
			compare(a.fixture, b.fixture) ||
			compare(a.seed, b.seed),
	);

	const configurations = new Map<string, Configuration>();
	for (const e of expected)
		configurations.set(JSON.stringify([e.suite.suite, e.configuration.name]), e.configuration);
	const groups = new Map<string, MatrixRow[]>();
	for (const row of rows) {
		const key = JSON.stringify([row.suite, row.configuration]);
		groups.set(key, [...(groups.get(key) ?? []), row]);
	}
	const summaries: GroupSummary[] = [];
	for (const [key, group] of groups) {
		const [suiteName, configurationName] = JSON.parse(key) as [string, string];
		const configuration = configurations.get(key) as Configuration;
		const required = group.filter((r) => r.applicability === "required");
		const count = (status: RowStatus) => required.filter((r) => r.status === status).length;
		const detected = [
			...new Set(
				required
					.filter((r) => r.status === "passed" || r.status === "failed")
					.map((r) =>
						[
							r.serverVersion === null ? null : `PostgreSQL ${r.serverVersion}`,
							r.encoding,
							r.locale === "inapplicable" ? null : r.locale,
							r.driverVersion === null ? null : `${r.driver} ${r.driverVersion}`,
							r.runtimeRevision === null ? r.runtime : `${r.runtime} (${r.runtimeRevision})`,
						]
							.filter((v) => v !== null)
							.join(", "),
					),
			),
		].sort();
		let state: GroupSummary["state"];
		if (configuration.applicability !== "required") state = configuration.applicability;
		else if (
			detected.length > 1 ||
			new Set(required.filter((r) => r.status === "passed").map((r) => r.image)).size > 1
		) {
			problems.push(`${suiteName} ${configurationName}: inconsistent execution environments`);
			state = "failed";
		} else if (group.some((r) => r.status === "failed")) state = "failed";
		else if (count("passed") === required.length) state = "complete";
		else state = "incomplete";
		summaries.push({
			suite: suiteName,
			configuration: configurationName,
			backend: configuration.backend,
			driver: configuration.driver,
			applicability: configuration.applicability,
			state,
			reason: configuration.reason,
			required: required.length,
			passed: count("passed"),
			failed: count("failed"),
			unrun: count("unrun"),
			pending: group.filter((r) => r.applicability === "pending").length,
			detected,
		});
	}
	summaries.sort((a, b) => compare(a.configuration, b.configuration) || compare(a.suite, b.suite));
	problems.sort(compare);
	const counts: Record<RowStatus, number> = {
		passed: 0,
		failed: 0,
		unrun: 0,
		"documented-only": 0,
		unsupported: 0,
	};
	for (const row of rows) counts[row.status]++;
	const complete =
		problems.length === 0 &&
		summaries.every((s) => s.applicability !== "required" || s.state === "complete");
	return {
		format: "rolebook-baseline-matrix/1",
		commit: options.commit,
		complete,
		counts,
		problems,
		groups: summaries,
		rows,
	};
}

function cell(value: unknown): string {
	const text =
		value === null || value === undefined
			? ""
			: typeof value === "string"
				? value
				: canonical(value);
	return redact(text)
		.replace(/[\r\n\t]/g, " ")
		.replace(/[\\`*_{}[\]()<>|!~&#]/g, (c) => `&#${c.charCodeAt(0)};`);
}

export function renderMarkdown(matrix: Matrix): string {
	const lines: string[] = [];
	lines.push("# Rolebook decision baseline matrix", "");
	lines.push(
		`Commit \`${cell(matrix.commit)}\`. Complete: ${matrix.complete ? "yes" : "no"}. ` +
			`Cases: ${matrix.counts.passed} passed, ${matrix.counts.failed} failed, ${matrix.counts.unrun} unrun, ` +
			`${matrix.counts["documented-only"]} documented-only, ${matrix.counts.unsupported} unsupported.`,
		"",
		"Only executed cases pass. Unrun means no valid record arrived. Documented-only and unsupported " +
			"configurations are listed with their reasons and are never evidence.",
		"",
	);
	lines.push("## Configurations", "");
	lines.push(
		"| Configuration | Suite | Backend | Driver | State | Required | Passed | Failed | Unrun | Pending | Detected or reason |",
	);
	lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
	for (const g of matrix.groups)
		lines.push(
			`| ${cell(g.configuration)} | ${cell(g.suite)} | ${cell(g.backend)} | ${cell(g.driver)} | ${g.state} | ${g.required} | ${g.passed} | ${g.failed} | ${g.unrun} | ${g.pending} | ${cell(g.applicability === "required" ? g.detected.join("; ") : g.reason)} |`,
		);
	lines.push("", "## Problems", "");
	if (matrix.problems.length === 0) lines.push("None.");
	for (const problem of matrix.problems) lines.push(`- ${cell(problem)}`);
	lines.push("", "## Seeds", "");
	const seeded = new Map<string, MatrixRow[]>();
	for (const row of matrix.rows)
		if (row.seed > 0 && row.applicability === "required") {
			const key = `${row.suite} ${row.configuration}`;
			seeded.set(key, [...(seeded.get(key) ?? []), row]);
		}
	if (seeded.size === 0) lines.push("No seeded cases.");
	for (const [key, group] of seeded) {
		const list = (status: Status) =>
			group
				.filter((r) => r.status === status)
				.map((r) => `${r.plan} ${r.seed}`)
				.join(", ");
		const failed = list("failed");
		const unrun = list("unrun");
		lines.push(
			`- ${key}: ${group.filter((r) => r.status === "passed").length} of ${group.length} seed cases passed.${
				failed ? ` Failed seeds: ${failed}.` : ""
			}${unrun ? ` Unrun seeds: ${unrun}.` : ""}`,
		);
	}
	lines.push("", "## Cases", "");
	lines.push(
		"| Configuration | Suite | Fixture | Seed | Plan | Expect | Refusal | Status | Reason |",
	);
	lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- |");
	for (const r of matrix.rows)
		lines.push(
			`| ${cell(r.configuration)} | ${cell(r.suite)} | ${cell(r.fixture)} | ${r.seed} | ${cell(r.plan)} | ${cell(r.expect === "refusal" ? `refusal ${r.expectedRefusalCode}` : r.expect)} | ${cell(r.refusalCode)} | ${r.status} | ${cell(r.reason)} |`,
		);
	return `${lines.join("\n")}\n`;
}

export function renderJson(matrix: Matrix): string {
	return `${JSON.stringify(matrix, safeField, 2)}\n`;
}

/** Every `*.jsonl` line under a directory, in path order. A missing directory holds no records. */
export function readRecordInputs(dir: string): RecordInput[] {
	if (!existsSync(dir)) return [];
	const files: string[] = [];
	const walk = (current: string) => {
		for (const entry of readdirSync(current).sort()) {
			const path = join(current, entry);
			if (statSync(path).isDirectory()) walk(path);
			else if (entry.endsWith(".jsonl")) files.push(path);
		}
	};
	walk(dir);
	const inputs: RecordInput[] = [];
	for (const file of files.sort()) {
		const name = relative(dir, file);
		readFileSync(file, "utf8")
			.split("\n")
			.forEach((text, index) => {
				if (text.trim() !== "") inputs.push({ origin: `${name}:${index + 1}`, text });
			});
	}
	return inputs;
}

// ---------------------------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------------------------

interface Execution {
	readonly exitCode: number;
	readonly timedOut: boolean;
	readonly output: string;
}

function execute(argv: readonly string[], env: Record<string, string | undefined>): Execution {
	const [command, ...args] = argv;
	const binary = command === "bun" ? process.execPath : (command as string);
	const result = Bun.spawnSync([binary, ...args], {
		cwd: ROOT,
		env: { ...env, NO_COLOR: "1", FORCE_COLOR: "0" },
		stdout: "pipe",
		stderr: "pipe",
		timeout: 45 * 60_000,
	});
	const output = `${result.stdout?.toString() ?? ""}${result.stderr?.toString() ?? ""}`;
	console.log(`$ ${argv.join(" ")}`);
	// Do not forward assertion dumps, connection details or synthetic row values to CI logs.
	if (result.exitCode !== 0) console.log(`command exited ${result.exitCode}`);
	return {
		exitCode: result.exitCode,
		timedOut: result.exitedDueToTimeout === true,
		output,
	};
}

export interface JunitCase {
	readonly name: string;
	readonly status: "passed" | "failed" | "skipped";
}

function unescapeXml(text: string): string {
	return text.replace(/&(#x[0-9a-f]+|#\d+|apos|quot|amp|lt|gt);/gi, (_, entity: string) => {
		const named: Record<string, string> = { apos: "'", quot: '"', amp: "&", lt: "<", gt: ">" };
		if (entity.startsWith("#x") || entity.startsWith("#X"))
			return String.fromCodePoint(Number.parseInt(entity.slice(2), 16));
		if (entity.startsWith("#")) return String.fromCodePoint(Number.parseInt(entity.slice(1), 10));
		return named[entity.toLowerCase()] ?? "";
	});
}

/** Test cases from a bun JUnit report. Hostnames and timings are discarded. */
export function parseJunit(xml: string): JunitCase[] {
	const cases: JunitCase[] = [];
	for (const match of xml.matchAll(/<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g)) {
		const name = /\bname="([^"]*)"/.exec(match[1] ?? "")?.[1];
		if (name === undefined) continue;
		const body = match[3] ?? "";
		const status = /<(failure|error)\b/.test(body)
			? "failed"
			: /<skipped\b/.test(body)
				? "skipped"
				: "passed";
		cases.push({ name: unescapeXml(name), status });
	}
	return cases;
}

interface BunTest {
	readonly execution: Execution;
	readonly cases: readonly JunitCase[] | null;
}

function bunTest(
	argv: readonly string[],
	env: Record<string, string | undefined>,
	scratch: string,
): BunTest {
	const report = join(scratch, `junit-${Math.random().toString(16).slice(2)}.xml`);
	const [, , ...rest] = argv;
	const execution = execute(
		["bun", "test", "--reporter=junit", `--reporter-outfile=${report}`, ...rest],
		env,
	);
	const cases = existsSync(report) ? parseJunit(readFileSync(report, "utf8")) : null;
	return { execution, cases };
}

interface Outcome {
	readonly status: Status;
	readonly actual: Json;
	readonly refusalCode: string | null;
	readonly reason: string | null;
	readonly attempts: number;
	readonly results: { readonly passed: number; readonly failed: number; readonly unrun: number };
}

function outcome(
	status: Status,
	actual: Json,
	reason: string | null,
	options: { refusalCode?: string | null; attempts?: number; results?: Outcome["results"] } = {},
): Outcome {
	return {
		status,
		actual,
		refusalCode: options.refusalCode ?? null,
		reason: status === "passed" ? null : (reason ?? status),
		attempts: options.attempts ?? (status === "unrun" ? 0 : 1),
		results: options.results ?? {
			passed: status === "passed" ? 1 : 0,
			failed: status === "failed" ? 1 : 0,
			unrun: status === "unrun" ? 1 : 0,
		},
	};
}

/** Exact comparison of an observation against the case's pinned expectation. */
function judge(
	spec: CaseSpec,
	actual: Json,
	failure: string | null,
	refusalCode: string | null = null,
): Outcome {
	if (failure !== null) return outcome("failed", actual, failure, { refusalCode });
	if (spec.expect === "success" && refusalCode !== null)
		return outcome("failed", actual, "unexpected refusal", { refusalCode });
	if (spec.expect === "refusal" && refusalCode !== spec.expectedRefusalCode)
		return outcome("failed", actual, "refusal differs from the expected code", {
			refusalCode,
		});
	if (!matchesObservation(spec, actual))
		return outcome("failed", actual, "observation differs from the expected values", {
			refusalCode,
		});
	return outcome("passed", actual, null, { refusalCode });
}

function testCounts(cases: readonly JunitCase[]): {
	tests: number;
	failures: number;
	skipped: number;
} {
	return {
		tests: cases.length,
		failures: cases.filter((c) => c.status === "failed").length,
		skipped: cases.filter((c) => c.status === "skipped").length,
	};
}

/** A failure takes precedence over skips. A skipped suite cannot pass. */
function aggregate(spec: CaseSpec, run: BunTest, extra: Record<string, Json> = {}): Outcome {
	if (run.cases === null)
		return outcome("failed", null, `bun test wrote no report (exit ${run.execution.exitCode})`);
	const counts = testCounts(run.cases);
	const actual = { ...counts, ...extra };
	const results = {
		passed: counts.tests - counts.failures - counts.skipped,
		failed: counts.failures,
		unrun: counts.skipped,
	};
	if (counts.failures > 0)
		return outcome("failed", actual, `${counts.failures} tests failed`, { results });
	if (counts.skipped > 0)
		return outcome("unrun", actual, `${counts.skipped} required tests skipped`, {
			attempts: results.passed > 0 ? 1 : 0,
			results,
		});
	const judged = judge(
		spec,
		actual,
		run.execution.exitCode === 0 ? null : `bun test exited ${run.execution.exitCode}`,
	);
	return { ...judged, results };
}

/** One named bun test. Its expected value is the string "passed". */
function namedTest(spec: CaseSpec, run: BunTest, name: string): Outcome {
	if (run.cases === null)
		return outcome("failed", null, `bun test wrote no report (exit ${run.execution.exitCode})`);
	const matches = run.cases.filter((c) => c.name === name);
	if (matches.length !== 1)
		return outcome(
			"failed",
			matches.length ? "duplicate" : "missing",
			`test ${JSON.stringify(name)} ran ${matches.length} times`,
		);
	const status = (matches[0] as JunitCase).status;
	if (status === "skipped") return outcome("unrun", status, "required test skipped");
	return judge(spec, status, status === "passed" ? null : "test failed");
}

function lines(output: string, prefix: string): unknown[] {
	const out: unknown[] = [];
	for (const line of output.split("\n")) {
		const at = line.indexOf(`${prefix} `);
		if (at === -1) continue;
		try {
			out.push(JSON.parse(line.slice(at + prefix.length + 1)));
		} catch {
			out.push({ malformed: true });
		}
	}
	return out;
}

function parseJsonOutput(output: string): Json {
	const start = output.indexOf("{");
	const end = output.lastIndexOf("}");
	if (start === -1 || end < start) return null;
	try {
		return JSON.parse(output.slice(start, end + 1)) as Json;
	} catch {
		return null;
	}
}

interface RunContext {
	readonly spec: SuiteSpec;
	readonly configuration: Configuration;
	readonly env: Record<string, string | undefined>;
	readonly scratch: string;
	readonly outputDir: string;
}

type Executor = (context: RunContext) => Map<CaseSpec, Outcome>;

const caseOf = (spec: SuiteSpec, fixture: string, seed = 0): CaseSpec => {
	const found = spec.cases.find((c) => c.fixture === fixture && c.seed === seed);
	if (!found) throw new Error(`manifest has no case ${fixture}#${seed}`);
	return found;
};

function sensitivity(spec: CaseSpec, env: RunContext["env"]): Outcome {
	const dir = join(ROOT, "tests/rolebook-baseline");
	const originals = ["precedence.json", "precedence.mjs"].map((f) => join(dir, f));
	const before = fixtureDigest(originals.map((f) => relative(ROOT, f)));
	const tag = `sensitivity-${process.pid}`;
	const json = join(dir, `precedence.${tag}.json`);
	const runner = join(dir, `precedence.${tag}.mjs`);
	let exit = "zero";
	let completed = true;
	let failure: string | null = null;
	try {
		const fixture = JSON.parse(readFileSync(originals[0] as string, "utf8")) as {
			cases: { name: string; decision: string }[];
		};
		const target = fixture.cases[0];
		if (!target || target.decision !== "EXPLICIT_DENY")
			throw new Error("first precedence case is not a deny");
		target.decision = "ALLOWED";
		const source = readFileSync(originals[1] as string, "utf8");
		const reference = '"./precedence.json"';
		if (source.split(reference).length !== 2)
			throw new Error("runner does not name its fixture once");
		writeFileSync(json, `${JSON.stringify(fixture, null, "\t")}\n`);
		writeFileSync(runner, source.replace(reference, JSON.stringify(`./precedence.${tag}.json`)));
		const result = execute(["bun", relative(ROOT, runner)], env);
		if (
			result.timedOut ||
			!result.output.includes("AuthorizationError:") ||
			!result.output.includes("EXPLICIT_DENY")
		)
			failure = "sensitivity check did not reach the expected deny";
		exit = result.exitCode === 0 ? "zero" : "nonzero";
		completed = parseJsonOutput(result.output) !== null && /"decisions"/.test(result.output);
	} catch {
		failure = "sensitivity control could not run";
	} finally {
		rmSync(json, { force: true });
		rmSync(runner, { force: true });
	}
	const actual = {
		exit,
		completed,
		originalsUnchanged: fixtureDigest(originals.map((f) => relative(ROOT, f))) === before,
		copiesRemoved: !existsSync(json) && !existsSync(runner),
	};
	return judge(spec, actual, failure);
}

function isObject(value: unknown): value is Record<string, Json> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

// The raw job artifact may carry a bounded synthetic reproducer. The merge reads JSONL only.
export function widerDiagnostics(output: string) {
	const diagnostics = [];
	for (const item of lines(output, "WIDE_SHRINK")) {
		if (!isObject(item)) continue;
		const { seed, plan, scenario, code, bounded, rows } = item;
		if (
			typeof seed !== "number" ||
			!WIDE_SEEDS.includes(seed) ||
			!WIDE_PLANS.some((p) => p === plan) ||
			typeof scenario !== "string" ||
			!["list", "point", "projection", "select", "aggregate"].includes(scenario) ||
			typeof code !== "string" ||
			!/^[A-Z_]{1,64}$/.test(code) ||
			typeof bounded !== "boolean" ||
			!Array.isArray(rows) ||
			rows.length === 0 ||
			rows.length > 13
		)
			continue;
		const safe = rows
			.filter(isObject)
			.filter(
				({ doc, status, amount }) =>
					Number.isSafeInteger(doc) &&
					(status === "open" || status === "shut") &&
					(amount === null || Number.isSafeInteger(amount)),
			)
			.map(({ doc, status, amount }) => ({ doc, status, amount }));
		if (safe.length === rows.length)
			diagnostics.push({ seed, plan, scenario, code, bounded, rows: safe });
		if (diagnostics.length === WIDE_SEEDS.length * WIDE_PLANS.length) break;
	}
	return diagnostics;
}

export function widerResults(run: BunTest, spec = suiteSpec("wide")) {
	const records = lines(run.execution.output, "WIDE_RECORD").filter(isObject);
	const out = new Map<CaseSpec, Outcome>();
	const testStatus = (name: string) => run.cases?.find((c) => c.name === name)?.status ?? "missing";
	for (const c of spec.cases) {
		if (c.fixture === "wide/tests") continue;
		const [, name, plan] = c.fixture.split("/") as [string, string, string];
		const testName = name === "seed" ? WIDE_SEED_TEST : WIDE_HAND_TEST;
		const events = records.filter(
			(r) => r.fixture === name && r.plan === plan && r.seed === c.seed,
		);
		const status = testStatus(testName);
		if (events.length === 0 || (events.length === 1 && events[0]?.unrun === true)) {
			out.set(
				c,
				outcome(
					"unrun",
					null,
					events.length
						? "plan not started within the 15000 ms budget"
						: `plan never started (test ${status})`,
				),
			);
			continue;
		}
		const record = events[1];
		if (
			events.length !== 2 ||
			events[0]?.started !== true ||
			!record ||
			record.started !== undefined ||
			record.unrun !== undefined
		) {
			out.set(
				c,
				outcome("failed", null, `incomplete or conflicting plan evidence (test ${status})`),
			);
			continue;
		}
		const deadlineFailure = record.timedOut === true ? "plan exceeded the 15000 ms budget" : null;
		if (name === "budget") {
			const actual = {
				pages: record.pages ?? null,
				count: record.count ?? null,
				pageWithTotal: record.pageWithTotal ?? null,
			};
			const codes = [...new Set([record.count, record.pageWithTotal])];
			out.set(
				c,
				judge(
					c,
					actual,
					deadlineFailure,
					codes.length === 1 ? refusal(codes[0]) : "INCONSISTENT_REFUSALS",
				),
			);
			continue;
		}
		const { findings, refusals } = record;
		if (!validCodes(findings) || !validCodes(refusals)) {
			out.set(c, outcome("failed", null, deadlineFailure ?? "malformed evidence line"));
			continue;
		}
		// A late completion is still evidence of what the plan observed.
		out.set(
			c,
			judge(c, { findings, refusals }, deadlineFailure, refusals[0]?.split(":")[1] ?? null),
		);
	}
	out.set(caseOf(spec, "wide/tests"), aggregate(caseOf(spec, "wide/tests"), run));
	return out;
}

// Child output is untrusted. Compare original fields but never interpolate them
// into the diagnostic, including after JSON encoding.
export function sharingObservation(
	c: CaseSpec,
	configuration: Configuration,
	record: Record<string, Json>,
	test: Pick<Outcome, "status" | "reason">,
): Outcome {
	const label = typeof record.configuration === "string" ? record.configuration : "";
	const raw = record.actual;
	const observed =
		typeof raw === "string"
			? raw
			: isObject(raw) && typeof raw.outcome === "string"
				? raw.outcome
				: null;
	const refusalCode =
		observed !== null && observed.startsWith("AccessListingUnavailableError:")
			? refusal(observed.slice("AccessListingUnavailableError:".length))
			: null;
	let failure: string | null = null;
	if (test.status !== "passed") failure = test.reason ?? "test did not pass";
	else if (record.status !== "passed") failure = "GS record did not pass";
	else if (!sameJson(record.expected, c.expected))
		failure = "GS expectation differs from the manifest";
	else if (configuration.collation === "C" && label !== "C-order reference")
		failure = "GS record lacks the C-order reference label";
	else if (configuration.collation === "database" && !label.startsWith("database order ("))
		failure = "GS record lacks the database order label";
	return judge(c, reportedObservation(c, raw ?? null), failure, refusalCode);
}

const EXECUTORS: Readonly<Record<SuiteName, Executor>> = {
	G0({ spec, env, scratch }) {
		const out = new Map<CaseSpec, Outcome>();
		const [generator, testCommand, precedence] = spec.commands as [string[], string[], string[]];
		const generated = execute(generator, env);
		const files = /up to date \((\d+) files\)/.exec(generated.output)?.[1];
		out.set(
			caseOf(spec, "G0/fixtures"),
			judge(
				caseOf(spec, "G0/fixtures"),
				{ files: files === undefined ? null : Number(files) },
				generated.exitCode === 0 ? null : `generator check exited ${generated.exitCode}`,
			),
		);
		const conformance = bunTest(testCommand, env, scratch);
		const corpus = /(\d+) vectors \(.*?\), (\d+) probes/.exec(conformance.execution.output);
		out.set(
			caseOf(spec, "G0/conformance"),
			aggregate(caseOf(spec, "G0/conformance"), conformance, {
				vectors: corpus ? Number(corpus[1]) : null,
				probes: corpus ? Number(corpus[2]) : null,
			}),
		);
		const counts = execute(precedence, env);
		out.set(
			caseOf(spec, "G0/precedence"),
			judge(
				caseOf(spec, "G0/precedence"),
				parseJsonOutput(counts.output),
				counts.exitCode === 0 ? null : `precedence runner exited ${counts.exitCode}`,
			),
		);
		out.set(
			caseOf(spec, "G0/precedence-sensitivity"),
			sensitivity(caseOf(spec, "G0/precedence-sensitivity"), env),
		);
		return out;
	},
	GF({ spec, env }) {
		const out = new Map<CaseSpec, Outcome>();
		const result = execute(spec.commands[0] as string[], env);
		const counts = parseJsonOutput(result.output);
		const failure = result.exitCode === 0 ? null : `strict-cases runner exited ${result.exitCode}`;
		out.set(
			caseOf(spec, "GF/strict-cases"),
			judge(caseOf(spec, "GF/strict-cases"), counts, failure),
		);
		const executed =
			counts !== null && typeof counts === "object" && !Array.isArray(counts)
				? (counts.strictExecuted ?? null)
				: null;
		const pending = caseOf(spec, "GF/strict-executed");
		out.set(
			pending,
			failure === null && executed === 0
				? outcome("unrun", { strictExecuted: 0 }, pending.pending)
				: failure === null
					? outcome(
							"failed",
							{ strictExecuted: executed },
							"strict checks executed; update the manifest",
						)
					: outcome("unrun", null, failure),
		);
		return out;
	},
	GN({ spec, env, scratch }) {
		const run = bunTest(spec.commands[0] as string[], env, scratch);
		const swap = "ordered inclusions and a count-preserving error";
		const numeric = {
			execution: run.execution,
			cases: run.cases === null ? null : run.cases.filter((c) => c.name !== swap),
		};
		return new Map([
			[caseOf(spec, "GN/numeric"), aggregate(caseOf(spec, "GN/numeric"), numeric)],
			[caseOf(spec, "GN/ordered-swap"), namedTest(caseOf(spec, "GN/ordered-swap"), run, swap)],
		]);
	},
	GR({ spec, env, scratch }) {
		const run = bunTest(spec.commands[0] as string[], env, scratch);
		const out = new Map<CaseSpec, Outcome>();
		for (const [fixture, name] of Object.entries(GR_TESTS))
			out.set(caseOf(spec, fixture), namedTest(caseOf(spec, fixture), run, name));
		out.set(caseOf(spec, "GR/tests"), aggregate(caseOf(spec, "GR/tests"), run));
		return out;
	},
	GS({ spec, configuration, env, scratch }) {
		const run = bunTest(spec.commands[0] as string[], env, scratch);
		const records = lines(run.execution.output, "GS_RECORD").filter(isObject);
		const out = new Map<CaseSpec, Outcome>();
		for (const [caseId, testName] of Object.entries(GS_TESTS)) {
			const c = spec.cases.find((s) => s.caseId === caseId) as CaseSpec;
			const test = namedTest(
				{ ...c, expect: "success", exact: true, expected: "passed" },
				run,
				testName,
			);
			const found = records.filter((r) => r.caseId === caseId);
			if (found.length !== 1) {
				out.set(
					c,
					test.status === "unrun"
						? test
						: outcome(
								"failed",
								null,
								found.length
									? "duplicate GS records"
									: `no GS record (${test.reason ?? "test passed"})`,
							),
				);
				continue;
			}
			out.set(c, sharingObservation(c, configuration, found[0] as Record<string, Json>, test));
		}
		out.set(caseOf(spec, "GS/tests"), aggregate(caseOf(spec, "GS/tests"), run));
		return out;
	},
	wide({ spec, env, scratch, outputDir, configuration }) {
		const run = bunTest(spec.commands[0] as string[], env, scratch);
		const failures = widerDiagnostics(run.execution.output);
		if (failures.length) {
			mkdirSync(outputDir, { recursive: true });
			writeFileSync(
				join(outputDir, `wide-${configuration.name}-failures.json`),
				`${JSON.stringify(failures, null, 2)}\n`,
			);
		}
		return widerResults(run, spec);
	},
	resume({ spec, env, scratch }) {
		const run = bunTest(spec.commands[0] as string[], env, scratch);
		const out = new Map<CaseSpec, Outcome>();
		for (const [fixture, name] of Object.entries(RESUME_TESTS))
			out.set(caseOf(spec, fixture), namedTest(caseOf(spec, fixture), run, name));
		out.set(caseOf(spec, "resume/tests"), aggregate(caseOf(spec, "resume/tests"), run));
		return out;
	},
};

function git(args: readonly string[]): string {
	const result = Bun.spawnSync(["git", ...args], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
	if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed`);
	return result.stdout.toString().trim();
}

function dirtyTree(): boolean {
	return git(["status", "--porcelain", "--untracked-files=no"]) !== "";
}

interface Detected {
	readonly serverVersion: string;
	readonly major: number;
	readonly encoding: string;
	readonly locale: string;
	readonly isC: boolean;
}

async function detectDatabase(url: string): Promise<Detected> {
	const sql = new SQL({ url, max: 1, connectionTimeout: 15 });
	try {
		const rows = (await sql`select current_setting('server_version') as version,
			current_setting('server_version_num')::int as num,
			current_setting('server_encoding') as encoding,
			datcollate::text as collate, datctype::text as ctype,
            coalesce(to_jsonb(d)->>'datlocprovider','c') as provider,
            coalesce(to_jsonb(d)->>'datlocale',to_jsonb(d)->>'daticulocale') as locale
            from pg_catalog.pg_database d where datname = current_database()`) as {
			version: string;
			num: number;
			encoding: string;
			collate: string;
			ctype: string;
			provider: string;
			locale: string | null;
		}[];
		const row = rows[0];
		if (!row) throw new Error("no pg_database row for the current database");
		const locale = row.provider === "c" ? row.collate : row.locale;
		if (!locale) throw new Error("missing provider locale");
		return {
			serverVersion: row.version,
			major: Math.floor(Number(row.num) / 10000),
			encoding: row.encoding,
			locale: `${row.provider}:${locale}/${row.ctype}`,
			isC: (row.provider === "c" || row.provider === "b") && /^(C|POSIX)$/.test(locale),
		};
	} finally {
		await sql.close({ timeout: 0 });
	}
}

function driverVersion(workspace: string | null): string | null {
	if (workspace === null) return null;
	try {
		const path = Bun.resolveSync("pg/package.json", join(ROOT, workspace));
		return (JSON.parse(readFileSync(path, "utf8")) as { version?: string }).version ?? null;
	} catch {
		return null;
	}
}

// A retry replaces a single suite/configuration. Invalidate the previous
// evidence before setup, even when the new run will be blocked.
export function beginAttempt(
	outputDir: string,
	suite: SuiteName,
	configuration: Configuration,
): string {
	const stem = join(outputDir, `${suite}-${configuration.name}`);
	const file = `${stem}.jsonl`;
	rmSync(file, { force: true });
	if (suite === "wide") rmSync(`${stem}-failures.json`, { force: true });
	return file;
}

export function blockedOutcome(spec: CaseSpec, reason: string): Outcome {
	return outcome("unrun", null, spec.pending ?? reason);
}

export async function prepareAttempt(
	spec: SuiteSpec,
	outputDir: string,
	configurationName: string | undefined,
	env: RunContext["env"],
	probe = detectDatabase,
) {
	// Resolve only manifest names. A named profile must lose its old evidence
	// synchronously, even if the database probe never settles.
	const named = spec.configurations.find((c) => c.name === configurationName);
	const namedFile =
		named?.applicability === "required" ? beginAttempt(outputDir, spec.suite, named) : null;
	const url = env.ROLEBOOK_POSTGRES_TEST_URL;
	let detected: Detected | null = null;
	let blocked: { status: Status; reason: string } | null = null;
	if (spec.database && (configurationName === undefined || namedFile !== null)) {
		env.ROLEBOOK_REQUIRE_POSTGRES = "1";
		if (!url) blocked = { status: "unrun", reason: "ROLEBOOK_POSTGRES_TEST_URL is not set" };
		else if (spec.reader && !env.ROLEBOOK_QUERY_READER_URL)
			blocked = { status: "unrun", reason: "ROLEBOOK_QUERY_READER_URL is not set" };
		else
			try {
				detected = await probe(url);
			} catch {
				blocked = {
					status: "unrun",
					reason: "database unreachable",
				};
			}
	}

	if (configurationName === undefined) {
		if (!spec.database) configurationName = spec.configurations[0]?.name;
		else if (detected)
			configurationName =
				detected.isC && spec.configurations.some((c) => c.name === `pg${detected?.major}-c`)
					? `pg${detected.major}-c`
					: `pg${detected.major}`;
	}
	const configuration = spec.configurations.find((c) => c.name === configurationName);
	if (!configuration) {
		console.error(
			`No matching configuration for ${spec.suite}; pass --configuration with one of ${spec.configurations
				.filter((c) => c.applicability === "required")
				.map((c) => c.name)
				.join(", ")}. ${blocked?.reason ?? ""}`.trim(),
		);
		return null;
	}
	if (configuration.applicability !== "required") {
		console.error(
			`${spec.suite} ${configuration.name} is ${configuration.applicability}: ${configuration.reason}`,
		);
		return null;
	}

	return {
		configuration,
		detected,
		blocked,
		file: namedFile ?? beginAttempt(outputDir, spec.suite, configuration),
	};
}

export async function runSuite(
	suiteName: string,
	outputDir: string,
	options: { readonly configuration?: string } = {},
): Promise<{
	readonly records: BaselineRecord[];
	readonly ok: boolean;
	readonly file: string | null;
}> {
	const spec = suiteSpec(suiteName);
	const env: Record<string, string | undefined> = { ...process.env };
	const attempt = await prepareAttempt(spec, outputDir, options.configuration, env);
	if (!attempt) return { records: [], ok: false, file: null };
	const { configuration, detected, file } = attempt;
	let { blocked } = attempt;
	const runtime = `bun ${Bun.version}`;
	const pinned = pinnedRuntime();
	const commit = git(["rev-parse", "HEAD"]);
	let dirty = dirtyTree();
	const digest = fixtureDigest(spec.fixtureFiles);
	const image = env.ROLEBOOK_BASELINE_IMAGE?.trim() || null;
	if (!blocked && runtime !== pinned)
		blocked = { status: "failed", reason: `runtime ${runtime} is not the pinned ${pinned}` };
	if (!blocked && digest !== spec.fixtureDigest)
		blocked = {
			status: "failed",
			reason: `fixture bytes changed: ${digest} is not the pinned ${spec.fixtureDigest}`,
		};
	if (!blocked && detected && configuration.db === "postgresql") {
		if (detected.major !== configuration.major)
			blocked = {
				status: "failed",
				reason: `detected PostgreSQL ${detected.serverVersion}, not ${configuration.major}`,
			};
		else if (configuration.collation === "C" && !detected.isC)
			blocked = {
				status: "failed",
				reason: `the C-order reference database uses ${detected.locale}`,
			};
		else if (configuration.collation === "database" && detected.isC)
			blocked = {
				status: "failed",
				reason: `the database-order run uses the C reference collation ${detected.locale}`,
			};
		else if (detected.encoding !== "UTF8")
			blocked = { status: "failed", reason: `server encoding ${detected.encoding}, not UTF8` };
		else if (image !== null && image !== configuration.image)
			blocked = {
				status: "failed",
				reason: `image ${image} is not the pinned ${configuration.image}`,
			};
	}

	const scratch = mkdtempSync(join(tmpdir(), "rolebook-baseline-"));
	let outcomes = new Map<CaseSpec, Outcome>();
	try {
		if (!blocked)
			for (const step of spec.setup) {
				const result = execute(step, env);
				if (result.exitCode !== 0) {
					blocked = {
						status: "failed",
						reason: `setup ${step.join(" ")} exited ${result.exitCode}`,
					};
					break;
				}
			}
		if (!blocked)
			outcomes = EXECUTORS[spec.suite]({ spec, configuration, env, scratch, outputDir });
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
	dirty = dirty || dirtyTree();

	if (blocked) console.error(`Suite setup ${blocked.status}: ${redact(blocked.reason)}`);
	const records: BaselineRecord[] = spec.cases.map((c) => {
		const o =
			outcomes.get(c) ??
			(blocked
				? blockedOutcome(c, blocked.reason)
				: outcome("failed", null, "the executor produced no outcome"));
		return {
			format: FORMAT,
			commit,
			dirty,
			suite: spec.suite,
			configuration: configuration.name,
			backend: configuration.backend,
			driver: configuration.driver,
			runtime,
			fixture: c.fixture,
			seed: c.seed,
			caseId: c.caseId,
			package: spec.package,
			feature: spec.feature,
			mode: c.mode,
			plan: c.plan,
			db: configuration.db,
			major: configuration.major,
			serverVersion: detected?.serverVersion ?? null,
			encoding: detected?.encoding ?? null,
			locale: detected?.locale ?? "inapplicable",
			driverVersion: configuration.driver === "pg" ? driverVersion(spec.driverWorkspace) : null,
			runtimeRevision: Bun.revision.slice(0, 9),
			image,
			fixtureDigest: digest,
			expect: c.expect,
			expectedRefusalCode: c.expectedRefusalCode,
			refusalCode: refusal(o.refusalCode),
			expected: c.expected,
			actual: reportedObservation(c, o.actual),
			attempts: o.attempts,
			results: o.results,
			status: o.status,
			reason: o.reason === null ? null : redact(o.reason),
		};
	});
	mkdirSync(outputDir, { recursive: true });

	writeFileSync(file, `${records.map((r) => JSON.stringify(r, safeField)).join("\n")}\n`);
	for (const r of records)
		console.log(`${r.status.padEnd(6)} ${r.fixture}#${r.seed}${r.reason ? ` (${r.reason})` : ""}`);
	const ok =
		!blocked &&
		records.every((r, index) =>
			spec.cases[index]?.pending === null ? r.status === "passed" : r.status === "unrun",
		);
	console.log(
		JSON.stringify({
			suite: spec.suite,
			configuration: configuration.name,
			commit,
			dirty,
			passed: records.filter((r) => r.status === "passed").length,
			failed: records.filter((r) => r.status === "failed").length,
			unrun: records.filter((r) => r.status === "unrun").length,
			file: redact(file),
		}),
	);
	if (dirty)
		console.error(
			"The tested tree has uncommitted tracked changes, so merge will reject these records. Commit first.",
		);
	return { records, ok: ok && !dirty, file };
}

export function mergeDirectory(
	inputDir: string,
	outputDir: string,
	options: { readonly commit: string },
): Matrix {
	const matrix = mergeRows(expectedKeys(), readRecordInputs(inputDir), options);
	mkdirSync(outputDir, { recursive: true });
	writeFileSync(join(outputDir, "matrix.json"), renderJson(matrix));
	writeFileSync(join(outputDir, "matrix.md"), renderMarkdown(matrix));
	return matrix;
}

function usage(): never {
	console.error(
		"Usage: rolebook-baseline.ts run <suite> <output-dir> [--configuration <name>]\n" +
			"       rolebook-baseline.ts merge <input-dir> <output-dir> [--commit <sha>] [--require-complete]",
	);
	process.exit(2);
}

function option(args: string[], name: string): string | undefined {
	const at = args.indexOf(name);
	if (at === -1) return undefined;
	const value = args[at + 1];
	if (value === undefined || value.startsWith("--")) usage();
	args.splice(at, 2);
	return value;
}

if (import.meta.main) {
	const args = process.argv.slice(2);
	const command = args.shift();
	if (command === "run") {
		const configuration = option(args, "--configuration");
		const [suite, output] = args;
		if (!suite || !output || args.length !== 2) usage();
		const result = await runSuite(suite, resolve(output), configuration ? { configuration } : {});
		process.exit(result.ok ? 0 : 1);
	} else if (command === "merge") {
		const requireComplete = args.includes("--require-complete");
		if (requireComplete) args.splice(args.indexOf("--require-complete"), 1);
		const commit = option(args, "--commit") ?? git(["rev-parse", "HEAD"]);
		const [input, output] = args;
		if (!input || !output || args.length !== 2) usage();
		const matrix = mergeDirectory(resolve(input), resolve(output), { commit });
		console.log(renderMarkdown(matrix).split("\n## Cases")[0]);
		const failed = matrix.problems.length > 0 || matrix.counts.failed > 0;
		process.exit(failed || (requireComplete && !matrix.complete) ? 1 : 0);
	} else usage();
}
