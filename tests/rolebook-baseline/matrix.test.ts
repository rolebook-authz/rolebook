import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type BaselineRecord,
	beginAttempt,
	prepareAttempt,
	sharingObservation,
	blockedOutcome,
	widerResults,
	widerDiagnostics,
	suiteSpec,
	C_REFERENCE_INITDB,
	type ExpectedCase,
	expectedKeys,
	FORMAT,
	fixtureDigest,
	MANIFEST,
	type Matrix,
	mergeDirectory,
	mergeRows,
	parseJunit,
	parseRecord,
	pinnedRuntime,
	POSTGRES_IMAGES,
	type RecordInput,
	redact,
	renderJson,
	renderMarkdown,
	strictRow,
	SUITES,
} from "../../.github/scripts/rolebook-baseline";

const root = join(import.meta.dir, "../..");
const commit = "a".repeat(40);
const runtime = pinnedRuntime();
/** A GitHub Actions expression, built so that no plain string holds a placeholder. */
const gha = (expression: string) => `$${"{{"} ${expression} }}`;
const expected = expectedKeys();

/** A synthetic record that claims exactly what the manifest expects. */
function passing(e: ExpectedCase, overrides: Partial<BaselineRecord> = {}): BaselineRecord {
	const { suite, configuration, spec } = e;
	const database = configuration.db === "postgresql";
	const pending = spec.pending !== null;
	const gsActual: Record<string, BaselineRecord["actual"]> = {
		"gs.flat.list-accessible": { grants: 10000, pages: 401, emptyPages: 1 },
		"gs.flat.core-parity": { grants: 10000, listingCompared: true },
		"gs.flat.no-prefix": { candidates: 10000, firstPage: 25 },
		"gs.flat.control.throwing-decoder": { outcome: spec.expected, decoderCalls: 3 },
	};
	const value = spec.expected;
	const n =
		value && typeof value === "object" && !Array.isArray(value) && typeof value.tests === "number"
			? value.tests
			: 1;
	return {
		format: FORMAT,
		commit,
		dirty: false,
		suite: suite.suite,
		configuration: configuration.name,
		backend: configuration.backend,
		driver: configuration.driver,
		runtime,
		fixture: spec.fixture,
		seed: spec.seed,
		caseId: spec.caseId,
		package: suite.package,
		feature: suite.feature,
		mode: spec.mode,
		plan: spec.plan,
		db: configuration.db,
		major: configuration.major,
		serverVersion: database ? `${configuration.major}.0` : null,
		encoding: database ? "UTF8" : null,
		locale: database
			? configuration.collation === "C"
				? "c:C/C"
				: "c:en_US.utf8/en_US.utf8"
			: "inapplicable",
		driverVersion: database ? "8.0.0" : null,
		runtimeRevision: "synthetic",
		image: configuration.image,
		fixtureDigest: suite.fixtureDigest,
		expect: spec.expect,
		expectedRefusalCode: spec.expectedRefusalCode,
		refusalCode: spec.expect === "refusal" ? spec.expectedRefusalCode : null,
		expected: spec.expected,
		actual: pending ? null : (gsActual[spec.caseId] ?? spec.expected),
		attempts: pending ? 0 : 1,
		results: pending ? { passed: 0, failed: 0, unrun: 1 } : { passed: n, failed: 0, unrun: 0 },
		status: pending ? "unrun" : "passed",
		reason: pending ? spec.pending : null,
		...overrides,
	};
}

const required = expected.filter((e) => e.configuration.applicability === "required");
const all = required.map((e) => passing(e));
const inputs = (records: readonly BaselineRecord[]): RecordInput[] =>
	records.map((r, i) => ({ origin: `synthetic.jsonl:${i + 1}`, text: JSON.stringify(r) }));
/**
 * The committed manifest has no pending case. This copy makes GF/strict-executed one, so that the
 * tests below still prove what a pending row may not do.
 */
const PENDING_REASON = "unexecuted: synthetic pending case";
const withPending = expectedKeys(
	MANIFEST.map((suite) =>
		suite.suite === "GF"
			? {
					...suite,
					cases: suite.cases.map((c) =>
						c.fixture === "GF/strict-executed" ? { ...c, pending: PENDING_REASON } : c,
					),
				}
			: suite,
	),
);
const mergePending = (changes: Partial<BaselineRecord> = {}) =>
	mergeRows(
		withPending,
		inputs(
			withPending
				.filter((e) => e.configuration.applicability === "required")
				.map((e) => passing(e, e.spec.pending === null ? {} : changes)),
		),
		{ commit },
	);
const merge = (records: readonly BaselineRecord[], extra: readonly RecordInput[] = []) =>
	mergeRows(expected, [...inputs(records), ...extra], { commit });
const row = (m: Matrix, suite: string, configuration: string, fixture: string, seed = 0) => {
	const found = m.rows.find(
		(r) =>
			r.suite === suite &&
			r.configuration === configuration &&
			r.fixture === fixture &&
			r.seed === seed,
	);
	if (!found) throw new Error(`no row ${suite} ${configuration} ${fixture}#${seed}`);
	return found;
};
const group = (m: Matrix, suite: string, configuration: string) => {
	const found = m.groups.find((g) => g.suite === suite && g.configuration === configuration);
	if (!found) throw new Error(`no group ${suite} ${configuration}`);
	return found;
};
const replace = (
	suite: string,
	configuration: string,
	fixture: string,
	overrides: Partial<BaselineRecord>,
	seed = 0,
) =>
	all.map((r) =>
		r.suite === suite &&
		r.configuration === configuration &&
		r.fixture === fixture &&
		r.seed === seed
			? { ...r, ...overrides }
			: r,
	);

describe("manifest", () => {
	test("lists the seven suites with stable case and configuration counts", () => {
		expect(MANIFEST.map((s) => s.suite)).toEqual([...SUITES]);
		const counts = Object.fromEntries(
			MANIFEST.map((s) => [
				s.suite,
				{
					cases: s.cases.length,
					required: s.configurations
						.filter((c) => c.applicability === "required")
						.map((c) => c.name),
					listed: s.configurations.filter((c) => c.applicability !== "required").map((c) => c.name),
				},
			]),
		);
		const pg = ["pg13", "pg14", "pg15", "pg16", "pg17", "pg18", "pg18-c"];
		expect(counts).toEqual({
			G0: { cases: 4, required: ["default"], listed: [] },
			GF: { cases: 2, required: ["default"], listed: [] },
			GN: { cases: 2, required: ["default"], listed: [] },
			GR: { cases: 5, required: pg, listed: ["sqlite"] },
			GS: { cases: 8, required: pg, listed: ["sqlite-bun", "sqlite-libsql"] },
			wide: { cases: 35, required: pg, listed: ["sqlite"] },
			resume: {
				cases: 3,
				required: ["memory"],
				listed: ["postgresql", "sqlite-bun", "sqlite-libsql"],
			},
		});
		expect(expected).toHaveLength(412);
		expect(required).toHaveLength(347);
		expect(new Set(expected.map((e) => e.key)).size).toBe(expected.length);
		expect(
			new Set(required.map((e) => `${e.suite.suite} ${e.configuration.name} ${e.spec.caseId}`))
				.size,
		).toBe(required.length);
		const wide = MANIFEST.find((s) => s.suite === "wide");
		expect(wide?.cases.filter((c) => c.seed > 0).map((c) => `${c.plan}:${c.seed}`)).toEqual(
			["checked", "domain", "occurring"].flatMap((p) =>
				[1, 2, 3, 4, 5, 6, 7, 8].map((s) => `${p}:${s}`),
			),
		);
	});

	test("pins the current fixture bytes and the fixed PostgreSQL images", () => {
		for (const suite of MANIFEST)
			expect(`${suite.suite} ${fixtureDigest(suite.fixtureFiles)}`).toBe(
				`${suite.suite} ${suite.fixtureDigest}`,
			);
		for (const major of [13, 14, 15, 16, 17, 18]) {
			const pin = JSON.stringify(POSTGRES_IMAGES[major]);
			expect(pin).toMatch(new RegExp(`^"postgres:${major}-alpine@sha256:[0-9a-f]{64}"$`));
		}
		expect(MANIFEST.flatMap((s) => s.cases).filter((c) => c.pending !== null)).toEqual([]);
		for (const suite of MANIFEST)
			for (const c of suite.configurations)
				if (c.applicability !== "required") expect(c.reason ?? "").not.toBe("");
	});

	test("the full CI path runs every suite and configuration the manifest requires", () => {
		const text = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
		const workflow = Bun.YAML.parse(text) as {
			jobs: Record<
				string,
				{
					if?: string;
					needs?: string[];
					"runs-on"?: string;
					strategy?: {
						matrix?: {
							suite?: string[];
							target?: { configuration: string; image: string; initdb: string }[];
						};
					};
					services?: Record<string, { image?: string; env?: Record<string, string> }>;
					steps: {
						name?: string;
						if?: string;
						run?: string;
						uses?: string;
						with?: Record<string, unknown>;
					}[];
				}
			>;
		};
		const full = gha("inputs.full == true && github.event_name != 'pull_request'");
		const core = workflow.jobs["baseline-core"];
		const postgres = workflow.jobs["baseline-postgres"];
		const summary = workflow.jobs["baseline-matrix"];
		expect(core?.if).toBe(full);
		expect(postgres?.if).toBe(full);
		expect(summary?.if).toBe(
			gha("always() && inputs.full == true && github.event_name != 'pull_request'"),
		);
		expect(summary?.needs).toEqual(["baseline-core", "baseline-postgres"]);
		// The baselines are evidence, not an entry gate: the CI Gate does not wait for them.
		for (const name of ["baseline-core", "baseline-postgres", "baseline-matrix"])
			expect(workflow.jobs["ci-ok"]?.needs ?? []).not.toContain(name);

		const database = MANIFEST.filter((s) => s.database).map((s) => s.suite);
		expect(core?.strategy?.matrix?.suite).toEqual(
			MANIFEST.filter((s) => !s.database).map((s) => s.suite),
		);
		expect(postgres?.strategy?.matrix?.suite).toEqual(database);
		const targets = postgres?.strategy?.matrix?.target ?? [];
		for (const suite of MANIFEST.filter((s) => s.database))
			expect(
				suite.configurations
					.filter((c) => c.applicability === "required")
					.map((c) => ({ configuration: c.name, image: c.image, initdb: c.initdb ?? "" })),
			).toEqual(targets);
		expect(targets.find((t) => t.configuration === "pg18-c")?.initdb).toBe(C_REFERENCE_INITDB);
		expect(postgres?.services?.postgres?.image).toBe(gha("matrix.target.image"));
		expect(postgres?.services?.postgres?.env?.POSTGRES_INITDB_ARGS).toBe(
			gha("matrix.target.initdb"),
		);

		const runs = (job: typeof core) => (job?.steps ?? []).map((s) => s.run ?? "").join("\n");
		const temp = `$${"{"}RUNNER_TEMP}`;
		expect(runs(core)).toContain(
			`bun .github/scripts/rolebook-baseline.ts run "$SUITE" "${temp}/baseline-raw"`,
		);
		expect(runs(postgres)).toContain('--configuration "$CONFIGURATION"');
		expect(runs(postgres)).toContain('sh .github/scripts/provision-postgres.sh "$POSTGRES_PORT"');
		expect(runs(summary)).toContain("bun test tests/rolebook-baseline/matrix.test.ts");
		expect(runs(summary)).toContain(
			`bun .github/scripts/rolebook-baseline.ts merge "$input" "${temp}/baseline-report" --require-complete`,
		);
		for (const job of [core, postgres, summary]) {
			expect(job?.["runs-on"]).toBe(gha(`fromJSON(vars.CI_RUNNER || '"ubuntu-24.04"')`));
			for (const step of job?.steps ?? []) {
				if (step.uses) expect(step.uses).toMatch(/^[\w-]+\/[\w-]+@[0-9a-f]{40}$/);
				if (step.uses?.startsWith("actions/upload-artifact@"))
					expect(step.if).toBe(gha("always()"));
			}
		}
	});
});

describe("merge", () => {
	test("a complete synthetic set merges complete with no problems", () => {
		const m = merge(all);
		expect(m.problems).toEqual([]);
		expect(m.complete).toBe(true);
		expect(m.counts).toEqual({
			passed: 347,
			failed: 0,
			unrun: 0,
			"documented-only": 25,
			unsupported: 40,
		});
		expect(row(m, "GF", "default", "GF/strict-executed")).toMatchObject({
			applicability: "required",
			status: "passed",
		});
		expect(row(m, "resume", "postgresql", "resume/staged-change")).toMatchObject({
			status: "documented-only",
		});
		expect(row(m, "resume", "postgresql", "resume/staged-change").reason).toContain(
			"no SQL resume is claimed",
		);
		expect(row(m, "wide", "sqlite", "wide/tests").status).toBe("unsupported");
		expect(group(m, "GS", "pg18-c").detected).toEqual([
			"PostgreSQL 18.0, UTF8, c:C/C, pg 8.0.0, " + `${runtime} (synthetic)`,
		]);
	});

	test("deleting one GS result leaves its configuration incomplete while G0 stays usable", () => {
		const m = merge(
			all.filter(
				(r) => !(r.suite === "GS" && r.configuration === "pg16" && r.fixture === "GS/no-prefix"),
			),
		);
		expect(m.problems).toEqual([]);
		expect(m.complete).toBe(false);
		expect(group(m, "GS", "pg16")).toMatchObject({ state: "incomplete", unrun: 1, passed: 7 });
		expect(row(m, "GS", "pg16", "GS/no-prefix")).toMatchObject({
			status: "unrun",
			reason: "no record: the job or its artifact is missing",
		});
		expect(group(m, "G0", "default")).toMatchObject({ state: "complete", passed: 4 });
		expect(group(m, "GS", "pg15").state).toBe("complete");
	});

	test("only G0 records leave every other required case unrun, never passed", () => {
		const m = merge(all.filter((r) => r.suite === "G0"));
		expect(m.problems).toEqual([]);
		expect(group(m, "G0", "default").state).toBe("complete");
		for (const g of m.groups)
			if (g.suite !== "G0" && g.applicability === "required") {
				expect(g.state).toBe("incomplete");
				expect(g.passed).toBe(0);
			}
		expect(m.counts.passed).toBe(4);
	});

	test("a bad count fails the case", () => {
		const m = merge(
			replace("G0", "default", "G0/precedence", {
				actual: { decisions: 19, projections: 2, getterCalls: 0, traceLimit: 64 },
			}),
		);
		expect(row(m, "G0", "default", "G0/precedence").status).toBe("failed");
		expect(m.problems.join("\n")).toContain(
			"G0 default G0/precedence#0: contradictory passed record",
		);
		expect(group(m, "G0", "default").state).toBe("failed");
	});

	test("an unexpected refusal or a different refusal code fails the case", () => {
		const m = merge(
			replace("GR", "pg14", "GR/watchers/forward", { refusalCode: "PLAN_UNSUPPORTED" }).map((r) =>
				r.suite === "GS" && r.configuration === "pg14" && r.fixture === "GS/control.missing-owner"
					? { ...r, refusalCode: "deadline_exceeded" }
					: r,
			),
		);
		expect(row(m, "GR", "pg14", "GR/watchers/forward").reason).toContain(
			"unexpected refusal PLAN_UNSUPPORTED",
		);
		expect(row(m, "GS", "pg14", "GS/control.missing-owner").reason).toContain(
			"refusal deadline_exceeded instead of snapshot_unavailable",
		);
	});

	test("duplicate and conflicting rows fail their case", () => {
		const target = all.find(
			(r) => r.suite === "wide" && r.configuration === "pg17" && r.seed === 3,
		) as BaselineRecord;
		const conflicting = merge([
			...all,
			{ ...target, status: "failed", reason: "synthetic finding" },
		]);
		expect(row(conflicting, "wide", "pg17", target.fixture, 3)).toMatchObject({
			status: "failed",
			reason: "2 conflicting records (failed, passed)",
		});
		const duplicate = merge([...all, target]);
		expect(row(duplicate, "wide", "pg17", target.fixture, 3).reason).toBe(
			"2 duplicate records (passed)",
		);
		expect(duplicate.complete).toBe(false);
	});

	test("an unrecognized fixture is reported and cannot pass anything", () => {
		const [first] = all;
		const m = merge([...all, { ...(first as BaselineRecord), fixture: "G0/invented" }]);
		expect(m.problems).toEqual([
			`unknown record G0 default G0/invented#0 (core, none, ${runtime})`,
		]);
		expect(m.complete).toBe(false);
		expect(m.rows.some((r) => r.fixture === "G0/invented")).toBe(false);
	});

	test("a record for a documented-only or unsupported configuration is a problem", () => {
		const listed = expected.find(
			(e) => e.configuration.applicability === "documented-only",
		) as ExpectedCase;
		const m = merge([...all, passing(listed)]);
		expect(m.problems).toEqual([
			`${listed.suite.suite} ${listed.configuration.name} ${listed.spec.fixture}#0: record for a documented-only configuration`,
		]);
		expect(m.rows.filter((r) => r.status === "passed")).toHaveLength(347);
	});

	test("a wrong revision, a dirty tree or a stale digest is rejected and stays unrun", () => {
		const m = merge(
			all.map((r) => {
				if (r.suite === "GN" && r.fixture === "GN/numeric") return { ...r, commit: "b".repeat(40) };
				if (r.suite === "GN" && r.fixture === "GN/ordered-swap") return { ...r, dirty: true };
				if (r.suite === "G0" && r.fixture === "G0/fixtures")
					return { ...r, fixtureDigest: `sha256:${"0".repeat(64)}` };
				if (r.suite === "GR" && r.configuration === "pg13" && r.fixture === "GR/tests")
					return { ...r, expected: { tests: 3, failures: 0, skipped: 0 } };
				return r;
			}),
		);
		expect(row(m, "GN", "default", "GN/numeric")).toMatchObject({ status: "unrun" });
		expect(row(m, "GN", "default", "GN/numeric").reason).toContain(
			`record from revision ${"b".repeat(40)}`,
		);
		expect(row(m, "GN", "default", "GN/ordered-swap").reason).toContain(
			"uncommitted tracked changes",
		);
		expect(row(m, "G0", "default", "G0/fixtures").reason).toContain("stale fixture digest");
		expect(row(m, "GR", "pg13", "GR/tests").reason).toContain("rejected: expected");
		expect(m.problems).toHaveLength(4);
		expect(m.counts.passed).toBe(343);
	});

	test("malformed lines are reported by origin and never become rows", () => {
		const extra: RecordInput[] = [
			{ origin: "bad.jsonl:1", text: "{not json" },
			{ origin: "bad.jsonl:2", text: JSON.stringify({ ...all[0], extra: true }) },
			{ origin: "bad.jsonl:3", text: JSON.stringify({ ...all[0], status: "skipped" }) },
			{ origin: "bad.jsonl:4", text: "[]" },
		];
		const m = merge(
			all.filter((r) => r.suite !== "G0" || r.fixture !== "G0/fixtures"),
			extra,
		);
		expect(m.problems).toEqual([
			"malformed record at bad.jsonl:1: not JSON",
			"malformed record at bad.jsonl:2: unknown field [redacted]",
			"malformed record at bad.jsonl:3: invalid field status",
			"malformed record at bad.jsonl:4: not a JSON object",
		]);
		expect(row(m, "G0", "default", "G0/fixtures").status).toBe("unrun");
	});

	test("a skipped required suite stays unrun", () => {
		const m = merge(
			replace("GR", "pg15", "GR/contacts/reverse", {
				status: "unrun",
				reason: "required test skipped",
				attempts: 0,
				results: { passed: 0, failed: 0, unrun: 1 },
				actual: "skipped",
			}),
		);
		expect(row(m, "GR", "pg15", "GR/contacts/reverse")).toMatchObject({
			status: "unrun",
			reason: "required test skipped",
		});
		expect(group(m, "GR", "pg15").state).toBe("incomplete");
	});

	test("a pending case stays unrun beside a complete set, and cannot pass", () => {
		const complete = mergePending();
		expect(complete.problems).toEqual([]);
		expect(complete.complete).toBe(true);
		expect(complete.counts).toMatchObject({ passed: 346, failed: 0, unrun: 1 });
		expect(row(complete, "GF", "default", "GF/strict-executed")).toMatchObject({
			applicability: "pending",
			status: "unrun",
			reason: PENDING_REASON,
		});
		const claimed = mergePending({
			status: "passed",
			reason: null,
			attempts: 1,
			results: { passed: 1, failed: 0, unrun: 0 },
		});
		expect(row(claimed, "GF", "default", "GF/strict-executed").status).toBe("failed");
	});

	test("a missing, partial or falsely successful strict execution fails its row", () => {
		const counts = { baseline: 75, expectedCore: 45, expectedRefusal: 30, strictExecuted: 75 };
		const missing = merge(all.filter((r) => r.fixture !== "GF/strict-executed"));
		expect(missing.complete).toBe(false);
		expect(group(missing, "GF", "default")).toMatchObject({ state: "incomplete", passed: 1 });
		expect(row(missing, "GF", "default", "GF/strict-executed")).toMatchObject({
			applicability: "required",
			status: "unrun",
			reason: "no record: the job or its artifact is missing",
		});
		for (const claim of [
			{ actual: null },
			{ actual: { ...counts, strictExecuted: 0 } },
			{ actual: { ...counts, strictExecuted: 74 } },
			{ actual: { ...counts, expectedCore: 46, expectedRefusal: 29 } },
			{ actual: { strictExecuted: 75 } },
			{ attempts: 0 },
			{ results: { passed: 0, failed: 0, unrun: 1 } },
		]) {
			const m = merge(replace("GF", "default", "GF/strict-executed", claim));
			expect(m.complete).toBe(false);
			expect(m.problems).toHaveLength(1);
			expect(row(m, "GF", "default", "GF/strict-executed").status).toBe("failed");
			expect(row(m, "GF", "default", "GF/strict-cases").status).toBe("passed");
		}
	});

	test("each database run must keep its collation distinct from the C reference", () => {
		const m = merge(
			replace("GS", "pg18-c", "GS/environment", { locale: "c:en_US.utf8/en_US.utf8" }).map((r) =>
				r.suite === "GS" && r.configuration === "pg18" && r.fixture === "GS/environment"
					? { ...r, locale: "c:C/C" }
					: r,
			),
		);
		expect(row(m, "GS", "pg18-c", "GS/environment").reason).toContain(
			"C-order reference ran on c:en_US.utf8",
		);
		expect(row(m, "GS", "pg18", "GS/environment").reason).toContain(
			"database-order run observed the C reference collation c:C/C",
		);
	});

	test("a pass cannot claim a different database, driver or observed count", () => {
		for (const bad of [
			{ locale: "i:en-US/C" },
			{ serverVersion: "17.0" },
			{ encoding: "LATIN1" },
			{ driverVersion: null },
			{ image: "other" },
			{ actual: { grants: 9999, pages: 401, emptyPages: 1 } },
			{ results: { passed: 999, failed: 0, unrun: 0 } },
		]) {
			const m = merge(replace("GS", "pg18-c", "GS/list-accessible", bad));
			expect(row(m, "GS", "pg18-c", "GS/list-accessible").status).toBe("failed");
		}
	});
	test("a passed record must carry consistent counts", () => {
		const m = merge(
			replace("resume", "memory", "resume/tests", { results: { passed: 1, failed: 1, unrun: 0 } }),
		);
		expect(row(m, "resume", "memory", "resume/tests").reason).toContain(
			"passed with failed, unrun or no results",
		);
	});

	test("arrival order never changes the output bytes", () => {
		const records = [
			...all.filter(
				(r) => !(r.suite === "GS" && r.fixture === "GS/tests" && r.configuration === "pg13"),
			),
			{ ...(all[10] as BaselineRecord), status: "failed" as const, reason: "x" },
			{ ...(all[0] as BaselineRecord), commit: "c".repeat(40) },
		];
		const forward = merge(records);
		const backward = merge([...records].reverse());
		expect(renderJson(backward)).toBe(renderJson(forward));
		expect(renderMarkdown(backward)).toBe(renderMarkdown(forward));
		expect(forward.problems.length).toBeGreaterThan(0);
	});

	test("the directory merge reads nested artifacts and treats a missing directory as no records", () => {
		const dir = mkdtempSync(join(tmpdir(), "rolebook-baseline-test-"));
		try {
			const write = (base: string, reverse: boolean) => {
				const bySuite = new Map<string, BaselineRecord[]>();
				for (const r of all) bySuite.set(r.suite, [...(bySuite.get(r.suite) ?? []), r]);
				const entries = [...bySuite];
				if (reverse) entries.reverse();
				for (const [suite, list] of entries) {
					mkdirSync(join(base, `baseline-${suite}`), { recursive: true });
					const lines = (reverse ? [...list].reverse() : list).map((r) => JSON.stringify(r));
					writeFileSync(join(base, `baseline-${suite}`, `${suite}.jsonl`), `${lines.join("\n")}\n`);
				}
			};
			write(join(dir, "a"), false);
			write(join(dir, "b"), true);
			const a = mergeDirectory(join(dir, "a"), join(dir, "out-a"), { commit });
			mergeDirectory(join(dir, "b"), join(dir, "out-b"), { commit });
			expect(a.complete).toBe(true);
			for (const file of ["matrix.json", "matrix.md"])
				expect(readFileSync(join(dir, "out-b", file), "utf8")).toBe(
					readFileSync(join(dir, "out-a", file), "utf8"),
				);
			const empty = mergeDirectory(join(dir, "missing"), join(dir, "out-empty"), { commit });
			expect(empty.counts.passed).toBe(0);
			expect(empty.counts.unrun).toBe(347);
			expect(empty.problems).toEqual([]);
			expect(readFileSync(join(dir, "out-empty", "matrix.md"), "utf8")).toContain("Complete: no.");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("run helpers", () => {
	test("JUnit parsing keeps names and outcomes only", () => {
		const xml = `<testsuites><testsuite name="x" hostname="host">
<testcase name="a &apos;quoted&apos; &amp; done" classname="" time="0.1" file="f/a.ts" line="1" assertions="2" />
<testcase name="b" file="f/b.ts"><skipped /></testcase>
<testcase name="c" file="f/c.ts"><failure message="boom" type="AssertionError" /></testcase>
</testsuite></testsuites>`;
		expect(parseJunit(xml)).toEqual([
			{ name: "a 'quoted' & done", status: "passed" },
			{ name: "b", status: "skipped" },
			{ name: "c", status: "failed" },
		]);
	});

	test("records never carry connection strings", () => {
		expect(redact("connect postgresql://user:secret@127.0.0.1:5432/rolebook failed")).toBe(
			"[redacted]",
		);
		const parsed = parseRecord(JSON.stringify(all[0]));
		expect("record" in parsed).toBe(true);
	});
});

describe("incomplete evidence", () => {
	test("a failed download cannot qualify even a complete directory left by extraction", () => {
		const dir = mkdtempSync(join(tmpdir(), "rolebook-download-"));
		try {
			const { jobs } = Bun.YAML.parse(
				readFileSync(join(root, ".github/workflows/ci.yml"), "utf8"),
			) as { jobs: { "baseline-matrix": { steps: unknown[] } } };
			const steps = jobs["baseline-matrix"].steps as {
				name: string;
				id?: string;
				env?: Record<string, string>;
				run?: string;
			}[];
			expect(steps.find((step) => step.name === "Download baseline evidence")?.id).toBe("evidence");
			const step = steps.find((s) => s.name === "Merge baseline evidence");
			expect(step?.env?.DOWNLOAD_OUTCOME).toBe(gha("steps.evidence.outcome"));
			if (!step?.run) throw Error("missing merge command");
			const raw = join(dir, "baseline-raw");
			mkdirSync(raw);
			writeFileSync(
				join(raw, "all.jsonl"),
				inputs(all)
					.map((r) => r.text)
					.join("\n"),
			);
			for (const outcome of ["success", "failure", "skipped"]) {
				const result = Bun.spawnSync(
					["bash", "-e", "-c", `${step.run.trim()} --commit ${commit}`],
					{
						cwd: root,
						env: { ...process.env, RUNNER_TEMP: dir, DOWNLOAD_OUTCOME: outcome },
					},
				);
				expect(result.exitCode).toBe(outcome === "success" ? 0 : 1);
				const matrix = JSON.parse(
					readFileSync(join(dir, "baseline-report", "matrix.json"), "utf8"),
				);
				expect(matrix.counts.passed).toBe(outcome === "success" ? 347 : 0);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a failed observation and a malformed field stay out of public reports", () => {
		const dir = mkdtempSync(join(tmpdir(), "rolebook-output-"));
		try {
			const marker = "postgresql://test:private-marker'quoted-sentinel@localhost/example";
			const credential = "host=db password\t=\tescaped-sentinel";
			const records = replace("G0", "default", "G0/precedence", {
				status: "failed",
				reason: `${marker}\r\n<img> | [link](path)`,
				actual: { unexpected: marker },
			});
			writeFileSync(
				join(dir, "bad.jsonl"),
				[
					...inputs(records).map((r) => r.text),
					JSON.stringify({ ...all[0], [marker]: 1 }),
					JSON.stringify({ ...all[0], [credential]: 1 }),
				].join("\n"),
			);
			const result = Bun.spawnSync(
				[
					process.execPath,
					".github/scripts/rolebook-baseline.ts",
					"merge",
					dir,
					dir,
					"--commit",
					commit,
				],
				{ cwd: root },
			);
			expect(result.exitCode).toBe(1);
			const md = readFileSync(join(dir, "matrix.md"), "utf8");
			const json = readFileSync(join(dir, "matrix.json"), "utf8");
			for (const text of [md, json, result.stdout.toString()]) {
				expect(text).not.toContain("private-marker");
				expect(text).not.toContain("quoted-sentinel");
				expect(text).not.toContain("escaped-sentinel");
				expect(text).toContain("redacted");
			}
			const escaped = renderMarkdown(
				merge(
					replace("G0", "default", "G0/precedence", {
						status: "failed",
						reason: "<img> | [link](path)",
					}),
				),
			);
			expect(escaped).toContain("&#60;img&#62;");
			expect(escaped).not.toContain("[link](path)");
			expect(md).not.toContain("<img>");
			expect(md).not.toContain("[link](path)");
			expect(row(JSON.parse(json), "G0", "default", "G0/precedence").actual).toBeNull();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("database evidence must describe one plausible environment", () => {
		for (const bad of [
			{ serverVersion: "18.invalid" },
			{ driverVersion: "invalid" },
			{ serverVersion: "18.1" },
			{ driverVersion: "8.23.1" },
			{ image: null },
			{ locale: "c:C/POSIX" },
		]) {
			const matrix = merge(replace("wide", "pg18-c", "wide/tests", bad));
			expect(matrix.complete).toBe(false);
			expect(group(matrix, "wide", "pg18-c").state).toBe("failed");
		}
		const local = merge(
			all.map((r) =>
				r.suite === "wide" && r.configuration === "pg18-c"
					? { ...r, image: null, serverVersion: "18.7 (Debian 18.7-1.pgdg13+1)" }
					: r,
			),
		);
		expect(local.problems).toEqual([]);
		expect(local.complete).toBe(true);
	});

	test("the strict runner must exit 0 and report all 75 executions", () => {
		const spec = suiteSpec("GF").cases.find((c) => c.fixture === "GF/strict-executed");
		if (!spec) throw Error("missing strict case");
		const judged = (exitCode: number, counts: unknown) =>
			strictRow(spec, "strict-executed", { exitCode, output: JSON.stringify(counts) })[1];
		const counts = { baseline: 75, expectedCore: 45, expectedRefusal: 30, strictExecuted: 75 };
		expect(judged(0, counts)).toMatchObject({ status: "passed", attempts: 1, actual: counts });
		for (const partial of [{ ...counts, strictExecuted: 74 }, { ...counts, strictExecuted: 0 }, ""])
			expect(judged(0, partial)).toMatchObject({
				status: "failed",
				reason: "observation differs from the expected values",
			});
		expect(judged(1, counts)).toMatchObject({
			status: "failed",
			reason: "strict-executed runner exited 1",
		});
	});

	test("no setup failure counts as an attempt, including a pending case", () => {
		const cases = withPending.filter((e) => e.suite.suite === "GF").map((e) => e.spec);
		expect(cases.map((c) => c.pending)).toEqual([null, PENDING_REASON]);
		for (const c of cases) {
			expect(blockedOutcome(c, "build failed")).toEqual({
				status: "unrun",
				actual: null,
				reason: c.pending ?? "build failed",
				refusalCode: null,
				attempts: 0,
				results: { passed: 0, failed: 0, unrun: 1 },
			});
		}
	});

	test("an aborted plan fails alone and a skip does not hide an assertion failure", () => {
		const started = { fixture: "seed", plan: "checked", seed: 1, started: true };
		const output = [
			started,
			{ ...started, plan: "domain", started: undefined, findings: [], refusals: [] },
			{ ...started, fixture: "hand", seed: 0 },
			{ ...started, fixture: "budget", seed: 0 },
		]
			.map((r) => `WIDE_RECORD ${JSON.stringify(r)}`)
			.join("\n");
		const execution = { output, exitCode: 1, timedOut: true };
		const cases = [
			{ name: "one", status: "failed" as const },
			{ name: "two", status: "skipped" as const },
		];
		const spec = suiteSpec("wide");
		const outcomes = widerResults({ execution, cases }, spec);
		const get = (fixture: string, seed = 0) =>
			[...outcomes].find(([c]) => c.fixture === fixture && c.seed === seed)?.[1];
		for (const name of ["hand", "budget", "seed"])
			expect(get(`wide/${name}/checked`, name === "seed" ? 1 : 0)).toMatchObject({
				status: "failed",
				attempts: 1,
			});
		expect(get("wide/seed/domain", 1)?.status).toBe("failed");
		expect(get("wide/seed/occurring", 8)).toMatchObject({ status: "unrun", attempts: 0 });
		expect(get("wide/hand/domain")).toMatchObject({ status: "unrun", attempts: 0 });
		expect(get("wide/tests")).toMatchObject({ status: "failed", results: { failed: 1, unrun: 1 } });
		const skipped = widerResults(
			{
				execution: { ...execution, output: "", exitCode: 0, timedOut: false },
				cases: cases.slice(1),
			},
			spec,
		);
		expect([...skipped.values()].every((o) => o.status === "unrun" && o.attempts === 0)).toBe(true);
	});

	test("shrunk diagnostics retain only bounded synthetic fields", () => {
		const item = {
			seed: 2,
			plan: "domain",
			scenario: "point",
			code: "POINT",
			bounded: true,
			rows: [{ doc: 1, status: "open", amount: null }],
		};
		const line = (value: unknown) => `WIDE_SHRINK ${JSON.stringify(value)}`;
		const output = [
			line({ ...item, rows: [{ ...item.rows[0], tenant: "omitted" }], sql: "omitted" }),
			line({ ...item, rows: Array(14).fill(item.rows[0]) }),
			line({ ...item, scenario: "unknown" }),
			line({ ...item, code: "https://omitted" }),
		].join("\n");
		expect(widerDiagnostics(output)).toEqual([item]);
	});
});

describe("evidence consistency", () => {
	test("a fresh attempt invalidates previous results and diagnostics only for that target", () => {
		const dir = mkdtempSync(join(tmpdir(), "rolebook-retry-"));
		try {
			const target = suiteSpec("wide").configurations.find((c) => c.name === "pg18-c");
			if (!target) throw Error("missing reference profile");
			const raw = join(dir, "wide-pg18-c.jsonl");
			const failures = join(dir, "wide-pg18-c-failures.json");
			const other = join(dir, "wide-pg18-failures.json");
			for (const file of [raw, failures, other]) writeFileSync(file, "old");
			expect(beginAttempt(dir, "wide", target)).toBe(raw);
			expect(existsSync(raw)).toBe(false);
			expect(existsSync(failures)).toBe(false);
			expect(readFileSync(other, "utf8")).toBe("old");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	test("connection details are suppressed as a whole even with quoted fields", () => {
		for (const value of [
			"postgresql://test:test'quoted-sentinel@localhost/db",
			"PGPASSWORD='one two'",
			"host=db password=quoted-sentinel",
			"postgres://user:two words@localhost/db",
			"postgresql://test:test%27quoted-sentinel@localhost/db",
		])
			expect(redact(value)).toBe("[redacted]");
	});

	test("late completed plans retain validated findings and refusals", () => {
		const run = (observation: Record<string, unknown>) => {
			const plan = { fixture: "seed", plan: "domain", seed: 1 };
			const output = [
				{ ...plan, started: true },
				{ ...plan, timedOut: true, ...observation },
			]
				.map((event) => `WIDE_RECORD ${JSON.stringify(event)}`)
				.join("\n");
			return [
				...widerResults({ execution: { exitCode: 1, output, timedOut: false }, cases: [] }),
			].find(([c]) => c.caseId === "wide.seed.domain.1")?.[1];
		};
		const actual = { findings: ["list:TOTAL"], refusals: ["point:PLAN_UNSUPPORTED"] };
		expect(run(actual)).toMatchObject({
			status: "failed",
			attempts: 1,
			actual,
			refusalCode: "PLAN_UNSUPPORTED",
			reason: "plan exceeded the 15000 ms budget",
		});
		expect(run({})).toMatchObject({
			status: "failed",
			attempts: 1,
			actual: null,
			refusalCode: null,
		});
		expect(run({ findings: [], refusals: ["point:not-a-code"] })).toMatchObject({
			status: "failed",
			actual: null,
			refusalCode: null,
		});
	});

	test("a pending record cannot claim an execution, a result or a refusal", () => {
		for (const changes of [
			{ attempts: 1 },
			{ results: { passed: 75, failed: 0, unrun: 0 } },
			{ results: { passed: 0, failed: 1, unrun: 0 } },
			{ actual: { strictExecuted: 75 } },
			{ actual: { strictExecuted: 0 } },
			{ refusalCode: "UNAVAILABLE" },
		]) {
			const matrix = mergePending(changes);
			expect(matrix.complete).toBe(false);
			expect(matrix.problems).toHaveLength(1);
			expect(group(matrix, "GF", "default").state).toBe("failed");
			expect(row(matrix, "GF", "default", "GF/strict-executed")).toMatchObject({
				status: "failed",
				actual: null,
			});
		}
		expect(mergePending({ actual: null }).complete).toBe(true);
	});
});

describe("evidence boundaries", () => {
	test("a named retry invalidates old evidence before an interrupted database probe", async () => {
		const dir = mkdtempSync(join(tmpdir(), "rolebook-probe-"));
		try {
			const raw = join(dir, "wide-pg18-c.jsonl");
			const failures = join(dir, "wide-pg18-c-failures.json");
			const other = join(dir, "wide-pg18.jsonl");
			for (const file of [raw, failures, other]) writeFileSync(file, "old");
			const env = { ROLEBOOK_POSTGRES_TEST_URL: "fixture", ROLEBOOK_QUERY_READER_URL: "fixture" };
			let probing = false;
			let interrupt: () => void = () => {
				throw Error("probe did not start");
			};
			const probe = () =>
				new Promise<never>((_, reject) => {
					probing = true;
					interrupt = () => reject(Error("probe stopped"));
				});
			const attempt = prepareAttempt(suiteSpec("wide"), dir, "pg18-c", env, probe);
			expect(probing).toBe(true);
			expect(existsSync(raw)).toBe(false);
			expect(existsSync(failures)).toBe(false);
			expect(readFileSync(other, "utf8")).toBe("old");
			interrupt();
			expect((await attempt)?.blocked?.status).toBe("unrun");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("GS diagnostics never interpolate child-supplied values or field names", () => {
		const target = required.find(
			(e) => e.spec.caseId === "gs.flat.environment" && e.configuration.name === "pg18-c",
		);
		if (!target) throw Error("missing GS reference case");
		const input = {
			status: "passed",
			configuration: "C-order reference",
			expected: target.spec.expected,
			actual: target.spec.expected,
		};
		const child = { status: "passed" as const, reason: null };
		const value = "host=localhost password\t=\t'escaped-sentinel'";
		for (const injected of [value, JSON.stringify(value), JSON.stringify(JSON.stringify(value))]) {
			expect(redact(injected)).toBe("[redacted]");
			for (const field of ["configuration", "status", "expected", "actual"]) {
				const result = sharingObservation(
					target.spec,
					target.configuration,
					{ ...input, [field]: injected },
					child,
				);
				expect(result.status).toBe("failed");
				expect(JSON.stringify(result)).not.toContain("escaped-sentinel");
			}
		}
		expect(sharingObservation(target.spec, target.configuration, input, child).status).toBe(
			"passed",
		);
	});

	test("image evidence retains its manifest pin through redaction", () => {
		for (const image of Object.values(POSTGRES_IMAGES)) expect(redact(image)).toBe(image);
	});
});
